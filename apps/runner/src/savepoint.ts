import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_SESSION_BYTES, mediaTypeOf, scrubText, scrubValue, sha256Digest } from "@brain/contracts";
import type { AttemptEventBody, AttemptUsage, BlobRef, Digest, JsonValue, Resume, SavedOutputs } from "@brain/contracts";
import { isJsonObject } from "./engines/json-reply";
import type { EngineCapabilities } from "./engines/port";
import { type GovernorClient, isDamaged, isStorageFull } from "./governor-client";
import { listOutputs, openedInside, outputStamp, readOutput, type WorkingCopy } from "./working-copy";

/**
 * Save points (docs/architecture.md section 8): what lets a `work` attempt go on after its runner is lost. A save point is the state commit
 * of the working copy, the files in `/out` and the engine's own session, uploaded and then reported as one `savepoint` event.
 *
 * Order matters. The engine may be working while one is taken, so the session is read first, to its last complete line, and the working
 * copy and `/out` after it: what is restored may be ahead of the session, never behind it. Every git command of the attempt goes through
 * the same line, as they share one index.
 *
 * The state folder and `/out` are the agent's to write: nothing is read from them but plain files that really lie inside.
 */

export type Used = AttemptUsage & { readonly turns: number };
const NOTHING: Used = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 };
const EVERY_MS = 60_000;
const SESSION_MEDIA = "application/x-ndjson";
const PATCH_MEDIA = "text/x-diff";
const MARK = "[redacted]";

export interface SavePointDeps {
  readonly attemptId: string;
  readonly fence: number;
  readonly client: Pick<GovernorClient, "uploadArtifact">;
  readonly copy: Pick<WorkingCopy, "baseCommits" | "diff" | "push" | "trees" | "touched"> | undefined;
  /** The attempt's state and output folders, on this host. */
  readonly stateDir: string;
  readonly outDir: string;
  readonly engine: string;
  readonly engineVersion?: string | undefined;
  /** What the attempt had used before this run, when it goes on with its own save point. */
  readonly used?: Used | undefined;
  /** The values that must not be in a saved session: the model token and every leased secret. */
  readonly secrets: () => readonly string[];
  readonly emit: (event: AttemptEventBody) => void;
  /** Delivers the events reported so far. */
  readonly flush: () => Promise<void>;
  readonly signal: AbortSignal;
  /** The least time between two save points taken at turn boundaries. */
  readonly everyMs?: number | undefined;
  readonly nowMs?: () => number;
}

interface Taken extends BlobRef { readonly content?: Uint8Array }

const emptyList = (): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify({ files: [] } satisfies SavedOutputs)));
const keyOf = (states: Readonly<Record<string, string>>, session: Digest | undefined, outputs: Digest): string => JSON.stringify([states, session ?? null, outputs]);
const refOf = (content: Uint8Array): Taken => ({ digest: sha256Digest(content), bytes: content.length, content });

export class SavePoints {
  /** The commit of each project pushed to the git store last. */
  states: Readonly<Record<string, string>> = {};
  private line: Promise<unknown> = Promise.resolve();
  private sessionFile: string | undefined;
  private used: Used;
  private turnTakenAt: number | undefined;
  private last = keyOf({}, undefined, sha256Digest(emptyList()));
  /** The digests the last save point named: those are held by the Governor and not sent again. */
  private held = new Set<Digest>();
  private readonly outputs = new Map<string, { readonly stamp: string; readonly ref: BlobRef }>();
  private patch: BlobRef | undefined;
  private toldTooLarge = false;
  /** The goal had no storage left for the session: it is not offered again. */
  private noRoom = false;
  private read: Taken | undefined;
  private sealed = false;

  constructor(private readonly deps: SavePointDeps) { this.used = deps.used ?? NOTHING; }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.line.then(work, work);
    this.line = turn.catch(() => undefined);
    return turn;
  }

  /** The engine said where its session is; after a compaction the conversation as compacted is saved at once. */
  session(file: string, compacted: boolean): void {
    this.sessionFile = file;
    if (compacted) void this.keep();
  }

  /** A turn ended: a save point is taken when the last one taken at a turn is old enough. No timer: an engine that reports nothing has not moved on. */
  turn(used: Used): void {
    this.used = used;
    const now = (this.deps.nowMs ?? Date.now)();
    if (this.turnTakenAt !== undefined && now - this.turnTakenAt < (this.deps.everyMs ?? EVERY_MS)) return;
    this.turnTakenAt = now;
    void this.keep();
  }

  /** What the attempt has used, before the save point of a session that ended. */
  total(used: Used): void { this.used = used; }

  /** The working copy's diff as an artifact of the attempt, for people to read; uploaded again only when it changed. */
  diff(): Promise<BlobRef | undefined> {
    return this.serial(async () => {
      const { copy, client, attemptId, fence, signal } = this.deps;
      if (!copy) return undefined;
      const bytes = await copy.diff(signal);
      if (this.patch?.digest !== sha256Digest(bytes)) {
        const { digest, bytes: size } = await client.uploadArtifact(attemptId, { fence, name: "working-copy.patch", kind: "patch", mediaType: PATCH_MEDIA }, bytes);
        this.patch = { digest, bytes: size };
      }
      return this.patch;
    });
  }

  /** The state commits of the working copy as it is now, pushed to the git store. */
  push(): Promise<Readonly<Record<string, string>>> {
    return this.serial(async () => (this.states = this.deps.copy ? await this.deps.copy.push(this.deps.signal) : {}));
  }

  /** Before a call with an effect: the diff a person will be shown, and a save point. Fails when the working copy cannot be pushed. */
  async sync(): Promise<void> {
    await this.diff();
    await this.take();
  }

  /** One save point, skipped when nothing changed since the last. */
  take(): Promise<void> { return this.serial(() => this.save()); }

  /** A save point whose failure is said and does not end the attempt. */
  keep(): Promise<void> {
    return this.take().catch((error: unknown) => {
      if (!this.deps.signal.aborted) this.deps.emit({ kind: "text", channel: "diagnostic", text: `Progress could not be saved: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}` });
    });
  }

  /**
   * A last save point of a session that is about to be ended where it is. The session is not read again: what ending it writes there (a result
   * nobody gave, for a call that waits) is not part of the work.
   */
  async seal(): Promise<void> {
    await this.keep();
    this.sealed = true;
  }

  /** What the working copy and `/out` hold, as one digest: two equal ones, nothing was changed between them. */
  fingerprint(): Promise<string> {
    return this.serial(async () => {
      const trees = (await this.deps.copy?.trees(this.deps.signal)) ?? "";
      return sha256Digest(new Uint8Array(Buffer.from(JSON.stringify([trees, this.readOutputs().map(({ name, digest }) => [name, digest])]))));
    });
  }

  /** Resolves once nothing is being saved. */
  async settled(): Promise<void> { await this.line; }

  private async save(): Promise<void> {
    const { deps } = this;
    if (deps.signal.aborted) return;
    // The session first: whatever the engine does from here on, the tree taken below holds it.
    const session = this.sealed ? this.read : (this.read = this.readSession());
    this.states = deps.copy ? await deps.copy.push(deps.signal) : {};
    const files = this.readOutputs();
    const list = refOf(new Uint8Array(Buffer.from(JSON.stringify({ files: files.map(({ name, digest, bytes }) => ({ name, digest, bytes })) } satisfies SavedOutputs))));
    const key = keyOf(this.states, session?.digest, list.digest);
    if (key === this.last) return;
    // Files of `/out` that find no room fail the save point: work never goes on without them. A session that finds none is left out, and
    // a later run goes on from the record.
    for (const file of files) await this.upload(`out/${file.name}`, mediaTypeOf(file.name), file);
    await this.upload("outputs.json", "application/json", list);
    if (session && !this.noRoom) {
      await this.upload("session.jsonl", SESSION_MEDIA, session).catch((error: unknown) => {
        if (!isStorageFull(error)) throw error;
        this.noRoom = true;
        deps.emit({ kind: "text", channel: "diagnostic", text: `The engine's session was not kept, so a later run goes on from the record: ${error.message.slice(0, 600)}` });
      });
    }
    const saved = session && !this.noRoom ? session : undefined;
    const ref = ({ digest, bytes }: Taken): BlobRef => ({ digest, bytes });
    deps.emit({
      kind: "savepoint", engine: deps.engine, ...(deps.engineVersion ? { engineVersion: deps.engineVersion } : {}), ...(saved ? { session: ref(saved) } : {}), outputs: ref(list),
      stateCommits: this.states, baseCommits: deps.copy?.baseCommits ?? {}, changed: deps.copy?.touched() ?? [], usage: this.used,
    });
    this.held = new Set([list.digest, ...files.map((file) => file.digest), ...(saved ? [saved.digest] : [])]);
    this.last = key;
    // The event that cannot be delivered now stays first in line and goes with the next ones.
    await deps.flush().catch(() => undefined);
  }

  private async upload(name: string, mediaType: string, taken: Taken): Promise<void> {
    if (this.held.has(taken.digest) || !taken.content) return;
    const { client, attemptId, fence } = this.deps;
    await client.uploadArtifact(attemptId, { fence, name: name.slice(0, 300), kind: "session", mediaType }, taken.content);
  }

  /** The files in `/out`; one that has not changed and is already held is not read again. */
  private readOutputs(): Array<Taken & { readonly name: string }> {
    const { outDir } = this.deps;
    const files: Array<Taken & { readonly name: string }> = [];
    for (const name of listOutputs(outDir).names) {
      const known = this.outputs.get(name);
      if (known && this.held.has(known.ref.digest) && outputStamp(outDir, name) === known.stamp) { files.push({ name, ...known.ref }); continue; }
      const read = readOutput(outDir, name);
      if (!read) continue;
      const taken = refOf(read.bytes);
      this.outputs.set(name, { stamp: read.stamp, ref: { digest: taken.digest, bytes: taken.bytes } });
      files.push({ name, ...taken });
    }
    return files;
  }

  /** The engine's session up to its last complete line, without secrets; undefined when there is none to save. */
  private readSession(): Taken | undefined {
    const file = this.sessionFile;
    // The path comes from the engine, which shares its sandbox with the agent: a session file only, inside the state folder.
    if (!file || !file.endsWith(".jsonl") || file.startsWith("/") || file.split("/").includes("..")) return undefined;
    const read = openedInside(this.deps.stateDir, file, (descriptor, stat) => {
      if (stat.nlink > 1n) return undefined;
      return stat.size > BigInt(MAX_SESSION_BYTES) ? ("large" as const) : readFileSync(descriptor);
    });
    if (read === undefined) return undefined;
    if (read !== "large") {
      const whole = read.subarray(0, read.lastIndexOf(0x0a) + 1);
      if (whole.length === 0) return undefined;
      const scrubbed = Buffer.from(scrubbedLines(whole.toString("utf8"), this.deps.secrets()));
      if (scrubbed.length <= MAX_SESSION_BYTES) return refOf(new Uint8Array(scrubbed));
    }
    if (!this.toldTooLarge) this.deps.emit({ kind: "status", phase: "engine", detail: "the session is larger than 16 MiB and is not saved: after a lost runner the work would go on from the record" });
    this.toldTooLarge = true;
    return undefined;
  }
}

/** A session's lines with every secret value removed from what they hold. */
function scrubbedLines(text: string, secrets: readonly string[]): string {
  return text.split("\n").map((line) => {
    if (line === "") return line;
    try { return JSON.stringify(scrubValue(JSON.parse(line) as JsonValue, secrets, MARK)); } catch { return scrubText(line, secrets, MARK); }
  }).join("\n");
}

// --- going on from a save point ---

type Blobs = Pick<GovernorClient, "blob">;

/**
 * Puts the saved files back in `/out`. A file whose stored bytes are gone or damaged is left out and named, so the agent is told to make
 * it again; a Governor that cannot be reached fails the attempt, which is tried again.
 */
export async function restoreOutputs(client: Blobs, saved: BlobRef, outDir: string): Promise<{ restored: number; missing: string[] }> {
  let list: SavedOutputs;
  try { list = JSON.parse(new TextDecoder().decode(await client.blob(saved))) as SavedOutputs; }
  catch (error) { if (!isDamaged(error)) throw error; return { restored: 0, missing: ["every file that was saved in /out (the list of them is damaged)"] }; }
  const missing: string[] = [];
  let restored = 0;
  for (const file of list.files) {
    const name = file.name.split("/").filter((part) => part !== "" && part !== "." && part !== "..").join("/");
    if (name === "") continue;
    let bytes: Uint8Array;
    try { bytes = await client.blob(file); } catch (error) { if (!isDamaged(error)) throw error; missing.push(name); continue; }
    mkdirSync(dirname(join(outDir, name)), { recursive: true });
    writeFileSync(join(outDir, name), bytes, { flag: "wx" });
    restored += 1;
  }
  return { restored, missing };
}

/** Where a saved session is put back, relative to the state folder. */
const resumedSessionFile = (engine: string): string => `${engine}/sessions/resume.jsonl`;
const release = (version: string | undefined): string => (version ?? "").split(".").slice(0, 2).join(".");

/** Whether the bytes read as an engine session: whole lines of JSON objects, the first of them the session's header. */
function readableSession(bytes: Uint8Array): boolean {
  const lines = new TextDecoder().decode(bytes).split("\n").filter((line) => line !== "");
  return lines.length > 0 && lines.every((line, index) => {
    try { const entry = JSON.parse(line) as JsonValue; return isJsonObject(entry) && (index > 0 || entry["type"] === "session"); } catch { return false; }
  });
}

/**
 * Puts the saved session back for the engine to reopen, or says why this engine cannot: it was saved by another engine or another release
 * (major.minor), the engine reopens no session, or the session is not there or damaged. The work then goes on from the record.
 */
export async function restoreSession(client: Blobs, resume: Resume, engine: { readonly id: string; readonly version: string | undefined; readonly capabilities: EngineCapabilities; readonly standsFor?: string | undefined }, stateDir: string): Promise<{ file: string } | { why: string }> {
  const name = engine.standsFor ?? engine.id;
  if (resume.engine !== engine.id) return { why: `the session was saved by ${resume.engine}, and ${engine.id} runs now` };
  if (!engine.capabilities.nativeResume) return { why: `${name} cannot reopen a session` };
  if (!resume.session) return { why: "no session was saved" };
  if (release(resume.engineVersion) !== release(engine.version)) return { why: `${engine.id} changed from version ${resume.engineVersion ?? "unknown"} to ${engine.version ?? "unknown"}` };
  let bytes: Uint8Array;
  try { bytes = await client.blob(resume.session); } catch (error) { if (!isDamaged(error)) throw error; return { why: "the saved session is damaged" }; }
  if (!readableSession(bytes)) return { why: "the saved session is damaged" };
  const file = resumedSessionFile(engine.id);
  mkdirSync(dirname(join(stateDir, file)), { recursive: true });
  writeFileSync(join(stateDir, file), bytes);
  return { file };
}
