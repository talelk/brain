import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isAttemptId, resultDigest, routeOf, scrubDraft, signReceipt, speaks } from "@brain/contracts";
import type { AttemptEventBody, AttemptFailure, CompleteRequest, JobOffer, JsonValue, LeaseResponse } from "@brain/contracts";
import { sandboxSize, type RunnerConfig } from "./config";
import { type AbortCause, engineFailure } from "./engines/run";
import { SandboxedEngine } from "./engines/sandboxed";
import { engineHosting, nativeToolsAllowed } from "./engines/select";
import { boundedToolText } from "./engines/tool-calls";
import { Yields } from "./engines/yields";
import { Steering } from "./engines/steering";
import { type GovernorClient, isLeaseLost, isStorageFull } from "./governor-client";
import { DOCUMENTS, type Ended, type Run, say } from "./run";
import { capabilitiesOfPicked, pathsOf, type Picked, runSession, type Telling } from "./session";
import { EventSpool } from "./spool";
import { documentsHeard } from "./task-text";
import { OutOfMemory, runVerification } from "./verify";
import { ToolCalls } from "./tools/calls";
import { REDACTED, redacted } from "./tools/script";
import { placeDocuments } from "./workspace-files";
import { prepareWorkingCopy, SetupError } from "./working-copy";

/** What one attempt needs of its runner. */
export interface AttemptContext {
  readonly cfg: RunnerConfig;
  readonly client: GovernorClient;
  readonly privateKeyPem: string;
  /** Whether this runner can start engine sandboxes right now. */
  readonly sandboxAvailable: boolean;
}

/**
 * A file or folder of the attempt that is not what its name should be: the next try would find the same, so it fails at once. A disk that is
 * full or broken, and a program that could not be started, are the machine's: another try may do.
 */
const LOCAL_FILE_ERRORS = new Set(["EISDIR", "ENOTDIR", "EEXIST", "ENOENT", "ENOTEMPTY", "ENAMETOOLONG", "ELOOP", "EACCES", "EPERM"]);
export const isLocalFileError = (error: unknown): error is NodeJS.ErrnoException => {
  const { code, syscall } = error instanceof Error ? error as NodeJS.ErrnoException : {};
  return code !== undefined && syscall !== undefined && LOCAL_FILE_ERRORS.has(code) && !/^(?:spawn|connect)/u.test(syscall);
};

/** How often the lease is renewed, and how long before its end the attempt is given up when no renewal got through. */
const RENEW_MS = 15_000;
const LEASE_MARGIN_MS = 5_000;
/** How long an engine with no turn boundary may go on writing once its task waits, before its session is ended where it is. */
const HELD_GRACE_MS = 120_000;
const NO_USAGE: CompleteRequest["usage"] = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 };

/**
 * The first engine of the agent's list that this runner has, that speaks the API of one of the offered models and that can give the agent its native tools. Where the runner's fixture
 * stands in for an engine (`fixtureFor`), an agent that names that engine gets the fixture.
 */
export function pickEngine(offer: JobOffer, engines: readonly string[], sandboxAvailable: boolean, fixtureFor: readonly string[] = []): Picked | undefined {
  for (const named of offer.agent.engines) {
    const id = fixtureFor.includes(named) && engines.includes("fixture") ? "fixture" : named;
    const hosting = engineHosting(id, sandboxAvailable);
    if (engines.includes(id) && speaks(id, offer.model.routes) && hosting !== "unavailable" && (offer.agent.native === "none" || nativeToolsAllowed(hosting))) return { id, ...(id === named ? {} : { standsFor: named }), hosting, route: routeOf(id, offer.model.routes) };
  }
  return undefined;
}

/** A sandbox that was killed for memory: a limit of the agent, which a retry with more may pass and a person may raise. */
const memoryFailure = (agent: string, memoryMb: number): AttemptFailure => ({ reason: "limit", cause: "memory", infrastructure: false, detail: `the sandbox ran out of memory: it had ${memoryMb} MB`, limit: { name: "agent.memory_mb", value: memoryMb, used: null, agent } });

/** Why an attempt ended with an error: `cause` is what stopped it from outside, if anything did. */
function failureOf(error: unknown, cause: AbortCause | undefined): AttemptFailure {
  if (cause === "stopped") return { reason: "stopped", detail: "the attempt was stopped", infrastructure: false };
  // What it produced finds no room: nothing of the agent's doing, so the work waits for room like for budget.
  if (isStorageFull(error)) return { reason: "limit", cause: "budget", detail: error.message.slice(0, 1000), infrastructure: false, limit: { name: "storage", value: 0, used: null } };
  if (error instanceof SetupError) return { reason: "setup", detail: error.message.slice(0, 1000), infrastructure: error.infrastructure, ...(error.conflict ? { cause: "conflict" as const } : error.infrastructure ? { cause: "setup" as const } : {}) };
  if (isLeaseLost(error) || cause === "lease") return { reason: "runner", cause: "runner-lost", detail: "the lease on the attempt was lost", infrastructure: true };
  if (isLocalFileError(error)) return { reason: "runner", detail: `The runner could not place or read a file of this attempt: ${error.message}`.slice(0, 1000), infrastructure: false };
  const failure = engineFailure(error instanceof Error ? error.message : "the runner failed");
  return failure.reason === "engine" ? { reason: "runner", cause: "endpoint", detail: failure.detail, infrastructure: true } : failure;
}

/** What an attempt hears of its lease: an answer that keeps it, that the Governor holds it no more, or that it ends unrenewed. */
interface LeaseHooks { readonly heard: (said: LeaseResponse) => void; readonly refused: () => void; readonly expired: () => void }

/**
 * Acknowledges the attempt and renews its lease until `over`. The lease is the attempt's right to run: when no renewal got through before it
 * ends, the attempt stops instead of running on unowned.
 */
async function keepLease({ cfg, client }: AttemptContext, { attemptId, fence }: JobOffer, engine: string, hooks: LeaseHooks): Promise<{ readonly lastSeq: number; readonly over: () => void }> {
  const untilEnd = (expiresAt: number): number => performance.now() + (expiresAt - Date.now()) - LEASE_MARGIN_MS;
  const lease = await client.ack(attemptId, { fence, engine });
  hooks.heard(lease);
  let deadline = untilEnd(lease.leaseExpiresAt);
  const renewing = setInterval(() => {
    void client.renew(attemptId, { fence }).then((renewed) => { deadline = untilEnd(renewed.leaseExpiresAt); hooks.heard(renewed); }, (error: unknown) => { if (isLeaseLost(error)) hooks.refused(); });
  }, cfg.renewEveryMs ?? RENEW_MS);
  const watchdog = setInterval(() => { if (performance.now() >= deadline) hooks.expired(); }, 250);
  return { lastSeq: lease.lastSeq, over: () => { clearInterval(renewing); clearInterval(watchdog); } };
}

/**
 * What a renewal asks of the work: to end where it stands, at its next turn boundary or at once in an engine that has none, or to hear the
 * directions given since it was offered, which an engine that cannot take words while it runs does by ending and going on with them.
 */
function heed({ client, offer, attemptDir, documents, steering, yields }: Pick<Run, "client" | "offer" | "attemptDir" | "documents" | "steering" | "yields">, picked: Picked | undefined, asked: LeaseResponse): void {
  if (offer.kind !== "work") return;
  const can = picked && capabilitiesOfPicked(picked);
  const directions = asked.steer;
  const reason = asked.yield ?? (directions && !can?.steers ? "steer" as const : undefined);
  if (reason) { if (can && !can.yields) yields.force(reason); else yields.ask(reason); return; }
  if (!directions) return;
  if (!directions.some((direction) => direction.documents) || offer.agent.native === "none") { steering.give(directions); return; }
  // Documents that came with a direction are placed before it is heard, so what it names is there to read.
  const where = `${pathsOf(picked, attemptDir).work}/.workspace/${DOCUMENTS}`;
  void placeDocuments(client, directions.flatMap((direction) => direction.documents ?? []), join(attemptDir, "work", ".workspace", DOCUMENTS), documents.names).then(
    ({ placed }) => { documents.placed.push(...placed); steering.give(directions.map((direction) => ({ ...direction, text: direction.text + documentsHeard(placed.filter((one) => direction.documents?.some((given) => given.digest === one.digest)), where) }))); },
    () => steering.give(directions));
}

/** Sets up the attempt's folders and working copy and does its work: its one approved call, its verifications, or its engine session. */
async function carryOut(run: Run, picked: Picked | undefined, sandboxAvailable: boolean, store: JobOffer["store"], telling: Pick<Telling, "writing" | "flush"> & { readonly delivered: () => Promise<void>; readonly leaseLost: () => void }): Promise<Ended> {
  const { cfg, client, offer, attemptDir, emit, hidden, signal, setting, yields, sofar } = run;
  const { attemptId, fence } = offer;
  // A runner that was stopped in the middle of this attempt left its folders behind; what it had done is in the git store and the record.
  rmSync(attemptDir, { recursive: true, force: true });
  for (const folder of ["work", "out", "state"]) mkdirSync(join(attemptDir, folder), { recursive: true });
  /** Calls that succeeded in this run: a slice that has one has moved on. */
  let succeeded = 0;
  const counted = (event: AttemptEventBody): void => {
    if ((event.kind === "native.result" && event.ok) || (event.kind === "tool.result" && event.outcome === "succeeded")) succeeded += 1;
    emit(event);
  };
  // Whether a wait for a person ends the session: only the work of a task can go on in a later attempt, and only an engine that yields stops in the middle.
  const suspends = offer.kind === "work" && picked !== undefined && capabilitiesOfPicked(picked).yields;
  const tools = new ToolCalls({
    offer, client, launcher: cfg.launcher, attemptDir, emit: counted, signal, unsandboxedForTests: cfg.unsandboxedForTests === true, yields, suspends,
    ...(offer.agent.native === "none" ? {} : { readsAt: pathsOf(picked, attemptDir).work }),
    // Before a call with an effect: a save point, and the diff uploaded, so the Governor has both for the call. After it, another.
    ...(offer.kind === "work" && picked !== undefined && !suspends ? { leavesAfterMs: cfg.heldGraceMs ?? HELD_GRACE_MS } : {}),
    syncState: async () => { await sofar.save?.sync(); }, saved: async () => { await sofar.save?.keep(); }, delivered: telling.delivered, leased: (value) => { hidden.push(value); },
    holdsSecret: (input) => JSON.stringify(redacted(input, hidden)) !== JSON.stringify(input),
    baseCommits: () => sofar.copy?.baseCommits ?? {}, stateCommits: () => sofar.save?.states ?? {}, leaseLost: telling.leaseLost,
    ...(cfg.approval ? { approval: cfg.approval } : {}),
  });

  setting.throwIfAborted();
  say(run, offer.projects.length > 0 ? `preparing the working copy of ${offer.projects.map((project) => project.name).join(", ")}` : "preparing the attempt");
  const inherited = offer.inheritedStates.map((state, index) => ({ label: state.attemptId === attemptId || state.attemptId === offer.resume?.from ? "the saved work of this task" : `the changes of prerequisite ${index + 1} of ${offer.inheritedStates.length}`, ...state }));
  const copy = await prepareWorkingCopy({
    // An agent that edits files resolves a conflict itself, when it does the task's work. A check of a whole goal reads conflicting changes with their markers.
    stateDir: cfg.stateDir, workspaceId: offer.workspaceId, attemptDir, projects: offer.projects, inherited, attemptId, store, signal: setting, resolve: (offer.kind === "work" && offer.agent.native === "all") || offer.task.goalCheck === true,
    credential: async (project) => { const { value } = await client.secret(attemptId, { fence, name: project.credential!, use: { project: project.name } }); hidden.push(value); return value; },
  });
  sofar.copy = copy;

  if (offer.kind === "act") {
    if (!offer.act) throw new SetupError("an act attempt carries no call to run");
    const done = await tools.act(offer.act);
    // The attempt did its work when the call was run and its outcome is on record, whichever way the call went.
    return { outcome: "succeeded", result: boundedToolText(done.output), output: { tool: offer.act.tool, outcome: done.outcome, output: done.output } };
  }
  if (offer.verify) {
    const rows = await runVerification({ offer, cfg, client, tools, attemptDir, sandboxAvailable, emit: (detail) => emit({ kind: "status", phase: "engine", detail }), signal: setting }, offer.verify);
    // The attempt did its work when every verification ran and is on record, whichever way each went.
    return { outcome: "succeeded", result: `${rows.filter((row) => row.pass).length} of ${rows.length} verifications passed`, output: { verification: rows as unknown as JsonValue } };
  }
  if (!picked) {
    const wanted = `${offer.agent.engines.join(", ")}${offer.agent.native === "none" ? "" : ` with native tools "${offer.agent.native}"`}`;
    return { outcome: "failed", result: "", failure: { reason: "runner", detail: `this runner cannot run agent ${offer.agent.name}: it needs one of ${wanted}, and the runner has ${cfg.engines.join(", ")}${sandboxAvailable ? "" : " without an engine sandbox"}`, infrastructure: true } };
  }
  return runSession(run, picked, copy, { tools, counted, succeeded: () => succeeded, writing: telling.writing, flush: telling.flush });
}

/** Completes the attempt with what it came to, every secret taken out, under a receipt this runner signs. */
async function report({ client, offer, hidden, steering, sofar }: Run, engine: string, ended: Ended, privateKeyPem: string): Promise<void> {
  const { attemptId, fence } = offer;
  const { copy, session } = sofar;
  const result = redacted(ended.result, hidden) as string;
  const output = ended.output === undefined ? undefined : redacted(ended.output, hidden);
  const receipt = { attemptId, fence, snapshotDigest: offer.snapshotDigest, resultDigest: resultDigest(result, output ?? null) };
  await client.complete(attemptId, {
    fence, outcome: ended.outcome, result, usage: session?.usage ?? NO_USAGE, engine, ...(ended.yield ? { yield: ended.yield } : {}), baseCommits: copy?.baseCommits ?? {}, stateCommits: ended.stateCommits ?? {},
    ...(offer.kind === "work" && copy ? { changed: copy.touched() } : {}), ...(steering.heard === undefined ? {} : { heard: steering.heard }),
    ...(output !== undefined ? { output } : {}), ...(ended.failure ? { failure: ended.failure } : {}), ...(ended.workingCopy ? { workingCopy: ended.workingCopy } : {}),
    receipt: { receipt, signature: signReceipt(receipt, privateKeyPem) },
  }).catch((error: unknown) => { if (!isLeaseLost(error)) throw error; });
}

/**
 * Runs one claimed attempt to its end: acknowledges it, keeps its lease, sets up its folders and working copy, runs its engine session
 * (or, for `act`, its one approved call; for a check that verifies by running, its verifications), uploads what it produced and completes it with a signed receipt. `abort` stops it: its reason
 * is `stopped` (the Governor no longer wants it) or `lease` (the lease is gone, and then nothing is completed). `yields` asks it to end with
 * its work unfinished: it saves where it stands and completes `held` with the reason.
 */
export async function runAttempt(context: AttemptContext, offer: JobOffer, abort: AbortController, yields: Yields = new Yields()): Promise<void> {
  const { cfg, client } = context;
  const { attemptId, fence } = offer;
  if (!isAttemptId(attemptId)) throw new Error("the attempt id cannot name a folder");
  const attemptDir = join(cfg.stateDir, "attempts", attemptId);
  // An approved call and a check that runs verifications run no engine session.
  const picked = offer.kind === "act" || offer.verify ? undefined : pickEngine(offer, cfg.engines, context.sandboxAvailable, cfg.fixtureFor);
  const engineName = picked?.id ?? "none";
  const stop = (cause: AbortCause): void => { if (!abort.signal.aborted) abort.abort(cause); };
  const leaseLost = (): void => { spool.discard(); stop("lease"); };
  const hidden: string[] = offer.store ? [offer.store.token] : [];
  /** The git store as the working copy reaches it: each renewal of the lease brings the token it uses from then on. */
  const store = offer.store ? { ...offer.store } : undefined;
  const known = { cfg, client, offer, attemptDir, hidden, yields, steering: new Steering(), documents: { names: new Set<string>(), placed: [] } };
  const lease = await keepLease(context, offer, engineName, {
    heard: (said) => {
      if (store && said.storeToken && said.storeToken !== store.token) { hidden.push(said.storeToken); store.token = said.storeToken; }
      if (said.stop) stop("stopped");
      heed(known, picked, said);
    },
    refused: leaseLost, expired: () => stop("lease"),
  });
  // An attempt offered again numbers its events on from the last one the Governor holds, so none of this run is taken for one of the old.
  const spool = new EventSpool((events, draft) => client.events(attemptId, { fence, events, ...(draft ? { draft } : {}) }).catch((error: unknown) => { if (isLeaseLost(error)) leaseLost(); throw error; }), lease.lastSeq);
  const sofar: Run["sofar"] = {};
  const run: Run = {
    ...known, sofar, signal: abort.signal,
    emit: (event) => spool.push(redacted(event as unknown as JsonValue, hidden) as unknown as AttemptEventBody),
    // While the attempt is being set up there is nothing to save: asked to end, it ends. An approved call is carried out whatever is asked.
    setting: offer.kind === "act" ? abort.signal : AbortSignal.any([abort.signal, yields.asked]),
  };

  let ended: Ended | undefined;
  let outOfMemory = false;
  try {
    ended = await carryOut(run, picked, context.sandboxAvailable, store, {
      // The message an engine is writing goes with every secret taken out of the whole of it (and the end that could begin one held back), never of its newest piece alone.
      writing: (text) => spool.writing(text, (whole) => scrubDraft(whole, hidden, REDACTED)),
      flush: () => spool.flush(), delivered: () => spool.drain().catch(() => undefined), leaseLost,
    });
  } catch (error) {
    const cause = abort.signal.aborted ? abort.signal.reason as AbortCause : undefined;
    // Cut off while it was being set up because it was asked to end: nothing was done that is not saved already.
    const asked = !cause && !sofar.session && offer.kind !== "act" ? yields.reason : undefined;
    if (!asked) await sofar.save?.keep();
    outOfMemory = error instanceof OutOfMemory;
    ended = asked ? { outcome: "held", result: "", yield: { reason: asked } } : { outcome: "failed", result: "", failure: failureOf(error, cause) };
  } finally {
    if (sofar.engine instanceof SandboxedEngine) {
      outOfMemory ||= ended?.outcome === "failed" && await sofar.engine.ranOutOfMemory();
      await sofar.engine.close();
    }
    // Nothing is still reading the attempt's folders when its end is reported and they are removed.
    await sofar.save?.settled();
  }
  // Whatever the failure looked like, a sandbox that ran out of memory is why; a stop or a lost lease stands.
  if (outOfMemory && ended.outcome === "failed" && !abort.signal.aborted) ended = { ...ended, failure: memoryFailure(offer.agent.name, sandboxSize(cfg, offer.reserve).memoryMb) };

  try {
    // An attempt whose lease is gone belongs to someone else now: nothing more is said about it.
    if (abort.signal.aborted && abort.signal.reason === ("lease" satisfies AbortCause)) return;
    await spool.drain().catch(() => undefined);
    // A call whose end the Governor has not heard of is not completed over: the lease runs out and the Governor holds it as unknown.
    if (!spool.undelivered) await report(run, engineName, ended, context.privateKeyPem);
  } finally {
    yields.over();
    lease.over();
    spool.discard();
    if (existsSync(attemptDir)) rmSync(attemptDir, { recursive: true, force: true });
  }
}
