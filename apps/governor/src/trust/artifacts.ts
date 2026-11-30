import { BrainError, isDigest, mediaTypeOf, PAGE_SANDBOX, previewOf, sha256Digest, shownInline, type Digest } from "@brain/contracts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { accessOf } from "../access";
import type { Db } from "../db";
import type { Gov } from "../dispatch";

/**
 * Content-addressed bytes under `<data>/cas`. A digest names exactly one file, written once and never rewritten; every read re-checks
 * the digest, so a changed or truncated file reads as missing rather than as content.
 */
export function casPath(dataDir: string, digest: Digest): string {
  if (!isDigest(digest)) throw new BrainError("INVALID_INPUT", "Not a digest");
  const hex = digest.slice("sha256:".length);
  return join(dataDir, "cas", hex.slice(0, 2), hex);
}

/**
 * Stores bytes under their digest; storing the same bytes again changes nothing. `forGood` is for what a snapshot holds, which no link
 * names: its row is dated 0 and `forgetUnnamed` never takes it, whatever else shares the bytes.
 */
export function putArtifact(gov: Gov, bytes: Uint8Array, forGood = false): Digest {
  const digest = sha256Digest(bytes);
  const path = casPath(gov.dataDir, digest);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const partial = `${path}.${process.pid}.part`;
    writeFileSync(partial, bytes, { mode: 0o600 });
    renameSync(partial, path);
  }
  gov.db.prepare(`INSERT INTO artifacts(digest, bytes, created_at_ms) VALUES (?,?,?) ON CONFLICT(digest) DO ${forGood ? "UPDATE SET created_at_ms=0" : "NOTHING"}`).run(digest, bytes.length, forGood ? 0 : gov.clock.nowMs());
  return digest;
}

/** Where bytes on their way in are written until their digest is known. Not under `cas/`: nothing there is ever incomplete. */
const incomingDir = (dataDir: string): string => join(dataDir, "incoming");
/** Removes what uploads a stopped Governor was receiving left behind. Called at start. */
export const clearIncoming = (dataDir: string): void => rmSync(incomingDir(dataDir), { recursive: true, force: true });

/** Bytes received and not yet kept: the file that holds them, their digest and their length. */
export interface Staged { readonly digest: Digest; readonly bytes: number; readonly path: string }

/**
 * Writes a stream of bytes to a file as it arrives, working out its digest, so that no upload is held in memory. Undefined when it passes
 * `max` bytes: the rest is not read and nothing is left. `keepStaged` keeps what this returns, and `discardStaged` removes it.
 */
export async function stageStream(dataDir: string, body: ReadableStream<Uint8Array> | null, max: number): Promise<Staged | undefined> {
  mkdirSync(incomingDir(dataDir), { recursive: true, mode: 0o700 });
  const path = join(incomingDir(dataDir), randomUUID());
  const hash = createHash("sha256");
  let bytes = 0;
  const file = await open(path, "wx", 0o600);
  const reader = body?.getReader();
  try {
    for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
      bytes += part.value.length;
      if (bytes > max) break;
      hash.update(part.value);
      await file.writeFile(part.value);
    }
  } catch (e) {
    await file.close();
    rmSync(path, { force: true });
    throw e;
  }
  await file.close();
  if (bytes <= max) return { digest: `sha256:${hash.digest("hex")}`, bytes, path };
  await reader?.cancel().catch(() => undefined);
  rmSync(path, { force: true });
  return undefined;
}
export const discardStaged = (staged: Staged): void => rmSync(staged.path, { force: true });
/** Inside a transaction: keeps staged bytes under their digest, as `putArtifact` keeps bytes. */
export function keepStaged(gov: Gov, staged: Staged): Digest {
  const path = casPath(gov.dataDir, staged.digest);
  if (existsSync(path)) discardStaged(staged);
  else {
    mkdirSync(dirname(path), { recursive: true });
    renameSync(staged.path, path);
  }
  gov.db.prepare("INSERT INTO artifacts(digest, bytes, created_at_ms) VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING").run(staged.digest, staged.bytes, gov.clock.nowMs());
  return staged.digest;
}

/** Stored bytes ready to be sent: how many they are, and a stream of them. */
export interface Streamed { readonly bytes: number; readonly stream: ReadableStream<Uint8Array> }
/** The most of a stored file that is in memory while it is read through. */
const PIECE = 256 * 1024;

/**
 * Opens the stored bytes of a digest and reads them through once, a piece at a time, keeping at most their first `keep` bytes; NOT_FOUND, as
 * `readArtifact` says it, when they are absent or no longer match it.
 */
async function checked(gov: Gov, digest: Digest, keep: number): Promise<{ readonly file: FileHandle; readonly bytes: number; readonly start: Uint8Array }> {
  let file: FileHandle;
  try { file = await open(casPath(gov.dataDir, digest), "r"); }
  catch { throw new BrainError("NOT_FOUND", `Stored content ${digest} is missing`); }
  const hash = createHash("sha256");
  const piece = Buffer.allocUnsafe(PIECE);
  const kept: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { bytesRead } = await file.read(piece, 0, PIECE, bytes);
    if (bytesRead === 0) break;
    hash.update(piece.subarray(0, bytesRead));
    if (bytes < keep) kept.push(Buffer.from(piece.subarray(0, Math.min(bytesRead, keep - bytes))));
    bytes += bytesRead;
  }
  if (`sha256:${hash.digest("hex")}` !== digest) {
    await file.close();
    throw new BrainError("NOT_FOUND", `Stored content ${digest} no longer matches its digest`);
  }
  return { file, bytes, start: Buffer.concat(kept) };
}

/** The stored bytes of a digest as a stream: checked before the first byte is sent, then streamed from the file that was checked. */
export async function openArtifact(gov: Gov, digest: Digest): Promise<Streamed> {
  const { file, bytes } = await checked(gov, digest, 0);
  // The stream closes the file when it ends or is given up.
  return { bytes, stream: Readable.toWeb(file.createReadStream({ start: 0 })) as ReadableStream<Uint8Array> };
}

/** The first `max` bytes of what is stored under a digest and how many there are in all, with no more than that kept in memory. */
export async function startOfArtifact(gov: Gov, digest: Digest, max: number): Promise<{ readonly bytes: number; readonly start: Uint8Array }> {
  const { file, bytes, start } = await checked(gov, digest, max);
  await file.close();
  return { bytes, start };
}

/** Inside a transaction: forgets the rows of those digests that nothing names any more. `removeFiles` takes their files once it is committed. */
export function forgetUnnamed(db: Db, digests: readonly Digest[]): { readonly digests: Digest[]; readonly bytes: number } {
  const gone: Digest[] = [];
  let bytes = 0;
  for (const digest of new Set(digests)) {
    const row = db.prepare(`SELECT bytes FROM artifacts WHERE digest=? AND created_at_ms > 0 AND NOT EXISTS (SELECT 1 FROM artifact_links WHERE artifact_links.digest = artifacts.digest)
      AND NOT EXISTS (SELECT 1 FROM attempts WHERE working_copy = artifacts.digest)`).get(digest) as { bytes: number } | undefined;
    if (!row) continue;
    db.prepare("DELETE FROM artifacts WHERE digest=?").run(digest);
    gone.push(digest);
    bytes += row.bytes;
  }
  return { digests: gone, bytes };
}
/** Deletes the files of forgotten digests, but for those stored again meanwhile, or whose forgetting was rolled back. */
export function removeFiles(gov: Gov, digests: readonly Digest[]): void {
  for (const digest of digests) if (!gov.db.prepare("SELECT 1 FROM artifacts WHERE digest=?").get(digest)) rmSync(casPath(gov.dataDir, digest), { force: true });
}
/** Inside a transaction: removes these links and the bytes only they named. The files go after the transaction, which is over by the next turn of the process. */
export function dropLinks(gov: Gov, links: ReadonlyArray<{ readonly id: number; readonly digest: Digest }>): void {
  if (links.length === 0) return;
  for (const link of links) gov.db.prepare("DELETE FROM artifact_links WHERE id=?").run(link.id);
  const { digests } = forgetUnnamed(gov.db, links.map((link) => link.digest));
  if (digests.length > 0) setImmediate(() => { if (gov.db.open) removeFiles(gov, digests); });
}

/** The stored bytes of a digest; NOT_FOUND when they are absent or no longer match it. */
export function readArtifact(gov: Gov, digest: Digest): Uint8Array {
  const path = casPath(gov.dataDir, digest);
  if (!existsSync(path)) throw new BrainError("NOT_FOUND", `Stored content ${digest} is missing`);
  const bytes = new Uint8Array(readFileSync(path));
  if (sha256Digest(bytes) !== digest) throw new BrainError("NOT_FOUND", `Stored content ${digest} no longer matches its digest`);
  return bytes;
}

export interface ArtifactLinkInput {
  readonly digest: Digest;
  readonly workspaceId: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly name: string;
  /** `patch`, `output`, `log`, or `session` (a save point's, never served). */
  readonly kind: string;
  readonly mediaType: string;
}
/** Records what stored bytes belong to; this is also what lets a member of the workspace download them. */
export function linkArtifact(tx: Db, link: ArtifactLinkInput, atMs: number): void {
  tx.prepare("INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms) VALUES (?,?,?,?,?,?,?,?)")
    .run(link.digest, link.workspaceId, link.taskId ?? null, link.attemptId ?? null, link.name, link.kind, link.mediaType, atMs);
}

/** The link under which this person may read the bytes: one in a workspace they can see. */
export function readableLink(gov: Gov, digest: Digest, userId: string): { name: string; mediaType: string } | undefined {
  // A save point's session is never served to a person, whoever they are; what an offer cut is a copy of what the record shows whole.
  const links = gov.db.prepare("SELECT l.workspace_id AS workspaceId, l.name, l.media_type AS mediaType FROM artifact_links l WHERE l.digest=? AND l.kind NOT IN ('session','context') ORDER BY l.id").all(digest) as Array<{ workspaceId: string; name: string; mediaType: string }>;
  return links.find((link) => accessOf(gov, userId, link.workspaceId));
}

/**
 * Stored bytes come from agents, so they are a download and never a page of Brain. Only with `view`, and only a page (which runs sandboxed, with no
 * origin of its own), an image, a PDF or a video is sent to be shown, with the type its name gives; the stored type is never trusted.
 */
export function fileResponse(content: Uint8Array | Streamed, name: string, view: boolean): Response {
  const inline = view && shownInline(name);
  const kind = previewOf(name);
  const type = mediaTypeOf(name);
  const headers: Record<string, string> = {
    "content-type": inline || type !== "text/html" ? type : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name.split("/").at(-1) ?? "file")}`,
    "x-content-type-options": "nosniff", "cache-control": "private, no-store", "content-length": String(content instanceof Uint8Array ? content.length : content.bytes),
  };
  // A PDF runs nothing of its own, and browsers do not open one under a sandbox.
  if (!(inline && kind === "pdf")) headers["content-security-policy"] = inline && kind === "html" ? PAGE_SANDBOX : "sandbox";
  return new Response(content instanceof Uint8Array ? Buffer.from(content) : content.stream, { headers });
}
