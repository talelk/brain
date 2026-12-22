import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CRITERION_STATUSES, isAttemptId, MODEL_DEFAULTS, MAX_CRITERIA, resultDigest, scrubDraft, signReceipt, routeOf, speaks } from "@brain/contracts";
import type { AttemptEventBody, AttemptFailure, BlobRef, CompleteRequest, JobOffer, JsonValue, LeaseResponse, ModelRoute, Yield } from "@brain/contracts";
import { sandboxSize, type RunnerConfig } from "./config";
import { isJsonObject } from "./engines/json-reply";
import type { EngineAdapter, EngineImage, EngineResume, EngineSessionSpec } from "./engines/port";
import { chooseImages, imageDelivery, type ImagesChosen } from "./images";
import { type AbortCause, type AnswerFormat, engineFailure, runEngine, type SessionResult } from "./engines/run";
import { KILLED_EXIT, SANDBOX_PATHS, SandboxedEngine } from "./engines/sandboxed";
import { capabilitiesOf, createEngine, type EngineHosting, engineHosting, nativeToolsAllowed } from "./engines/select";
import { boundedToolText, toolNameNote } from "./engines/tool-calls";
import { Yields } from "./engines/yields";
import { Steering } from "./engines/steering";
import { type GovernorClient, isLeaseLost, isStorageFull } from "./governor-client";
import { EventSpool } from "./spool";
import { asksOutcome, CHECK_SHAPE, composeTask, GOAL_CHECK_SHAPE, JUDGE_SHAPE, PLAN_OUTCOME_SHAPE, PLAN_SHAPE, REPLAN_SHAPE, type Restored, resumeNote, type ReviewPatch, modelCommands } from "./task-text";
import { OutOfMemory, runDirectlyForTests, runVerification, SETUP_TIMEOUT_MS } from "./verify";
import { restoreOutputs, restoreSession, SavePoints } from "./savepoint";
import { ToolCalls } from "./tools/calls";
import { discover } from "./tools/discovery";
import { REDACTED, redacted } from "./tools/script";
import { placeContext, placeDocuments, placeFiles, placeSkills, placeWorkspaceFiles, type PlacedDocument } from "./workspace-files";
import { documentsHeard } from "./task-text";
import { collectOutputs, prepareWorkingCopy, SetupError, type WorkingCopy } from "./working-copy";
import { schemaProblem } from "@brain/contracts/validate";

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
/** A check or judge answers in one short JSON object, but a reasoning model may think at length first: its reply gets room for both. */
const VERDICT_OUTPUT_TOKENS = 32_768;
/** How long an engine with no turn boundary may go on writing once its task waits, before its session is ended where it is. */
const HELD_GRACE_MS = 120_000;
const INLINE_PATCH_CHARS = 20_000;
const NO_USAGE: CompleteRequest["usage"] = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 };

/**
 * The first engine of the agent's list that this runner has, that speaks the API of one of the offered models and that can give the agent its native tools. Where the runner's fixture
 * stands in for an engine (`fixtureFor`), an agent that names that engine gets the fixture.
 */
export function pickEngine(offer: JobOffer, engines: readonly string[], sandboxAvailable: boolean, fixtureFor: readonly string[] = []): { id: string; standsFor?: string; hosting: EngineHosting; route: ModelRoute | undefined } | undefined {
  for (const named of offer.agent.engines) {
    const id = fixtureFor.includes(named) && engines.includes("fixture") ? "fixture" : named;
    const hosting = engineHosting(id, sandboxAvailable);
    if (engines.includes(id) && speaks(id, offer.model.routes) && hosting !== "unavailable" && (offer.agent.native === "none" || nativeToolsAllowed(hosting))) return { id, ...(id === named ? {} : { standsFor: named }), hosting, route: routeOf(id, offer.model.routes) };
  }
  return undefined;
}

const isLines = (value: JsonValue | undefined): boolean => Array.isArray(value) && value.every((line) => typeof line === "string" && line.trim() !== "");
/** What is wrong with a goal check's `criteria` and `uncertainty`: every criterion asked is answered, by its id, with a status. */
function criteriaProblems(value: { readonly [key: string]: JsonValue }, asked: readonly string[]): string[] {
  const criteria = value["criteria"];
  const uncertainty = value["uncertainty"];
  const problems = uncertainty === undefined || isLines(uncertainty) ? [] : ['"uncertainty" must be a list of strings'];
  if (!Array.isArray(criteria)) return [...problems, '"criteria" must be a list'];
  const answered = new Set<string>();
  for (const entry of criteria as readonly JsonValue[]) {
    if (isJsonObject(entry) && typeof entry["id"] === "string" && (CRITERION_STATUSES as readonly unknown[]).includes(entry["status"]) && typeof entry["evidence"] === "string") answered.add(entry["id"]);
    else return [...problems, `each of "criteria" is {"id", "status": ${CRITERION_STATUSES.map((status) => `"${status}"`).join(" | ")}, "evidence"}`];
  }
  const unanswered = asked.filter((id) => !answered.has(id));
  return unanswered.length === 0 ? problems : [...problems, `"criteria" says nothing of ${unanswered.join(", ")}`];
}

/** The final answers that must be JSON, by kind (packs/README.md, "Final-answer formats"). */
function answerFormat(offer: JobOffer): AnswerFormat | undefined {
  if (offer.kind === "plan" && offer.context.replan) return { shape: REPLAN_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
    ...(typeof value["summary"] === "string" ? [] : ['"summary" must be a string']),
    ...["keep", "redo", "drop", "add"].filter((key) => value[key] !== undefined && !Array.isArray(value[key])).map((key) => `"${key}" must be a list`),
  ]) };
  if (offer.kind === "plan") return { shape: asksOutcome(offer) ? PLAN_OUTCOME_SHAPE : PLAN_SHAPE, problems: (value) => {
    if (!isJsonObject(value)) return ["the answer is not an object"];
    const problems: string[] = [];
    if (typeof value["summary"] !== "string") problems.push('"summary" must be a string');
    const outcome = value["outcome"];
    if (outcome !== undefined && outcome !== null && asksOutcome(offer)) {
      const lists = isJsonObject(outcome) ? ["acceptance", "constraints", "deliverables"].filter((key) => outcome[key] !== undefined && !isLines(outcome[key])) : [];
      if (!isJsonObject(outcome)) problems.push('"outcome" must be an object, or left out');
      else if (lists.length > 0) problems.push(`"outcome": ${lists.map((key) => `"${key}"`).join(", ")} must be lists of non-empty strings`);
      else if (((outcome["acceptance"] as JsonValue[] | undefined)?.length ?? 0) > MAX_CRITERIA) problems.push(`"outcome": "acceptance" holds at most ${MAX_CRITERIA} criteria`);
    }
    const tasks = value["tasks"];
    if (!Array.isArray(tasks)) return [...problems, '"tasks" must be a list'];
    tasks.forEach((task, index) => {
      if (!isJsonObject(task)) { problems.push(`task ${index + 1} is not an object`); return; }
      for (const field of ["title", "goal", "agent"]) if (typeof task[field] !== "string" || !task[field]) problems.push(`task ${index + 1}: "${field}" must be a non-empty string`);
      if (!Array.isArray(task["after"]) || task["after"].some((title) => typeof title !== "string")) problems.push(`task ${index + 1}: "after" must be a list of task titles ([] when it waits for nothing)`);
    });
    return problems;
  } };
  if (offer.kind === "check") return { shape: offer.task.goalCheck ? GOAL_CHECK_SHAPE : CHECK_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
    ...(typeof value["pass"] === "boolean" ? [] : ['"pass" must be true or false']),
    ...(typeof value["score"] === "number" && value["score"] >= 0 && value["score"] <= 1 ? [] : ['"score" must be a number from 0 to 1']),
    ...(typeof value["findings"] === "string" ? [] : ['"findings" must be a string']),
    ...(offer.task.goalCheck ? criteriaProblems(value, (offer.context.outcome?.acceptance ?? []).map((criterion) => criterion.id)) : []),
  ]) };
  if (offer.kind === "judge") {
    const candidates = (offer.context.review ?? []).map((entry) => entry.attemptId);
    return { shape: JUDGE_SHAPE, problems: (value) => (!isJsonObject(value) ? ["the answer is not an object"] : [
      ...(typeof value["keep"] === "string" && candidates.includes(value["keep"]) ? [] : [`"keep" must be the attempt id of one candidate: ${candidates.join(", ")}`]),
      ...(typeof value["findings"] === "string" ? [] : ['"findings" must be a string']),
    ]) };
  }
  const schema = offer.kind === "work" ? offer.task.outputSchema : undefined;
  if (!schema) return undefined;
  return { shape: JSON.stringify(schema), blocked: true, problems: (value) => { const problem = schemaProblem(schema, value, "output"); return problem ? [problem] : []; } };
}

/** A sandbox that was killed for memory: a limit of the agent, which a retry with more may pass and a person may raise. */
const memoryFailure = (agent: string, memoryMb: number): AttemptFailure => ({ reason: "limit", cause: "memory", infrastructure: false, detail: `the sandbox ran out of memory: it had ${memoryMb} MB`, limit: { name: "agent.memory_mb", value: memoryMb, used: null, agent } });

/** `host` or `host:port` of an address, lower-case, as an egress grant names it. */
function hostOf(address: string): string | undefined {
  try { return new URL(address).host.toLowerCase() || undefined; } catch { return undefined; }
}

interface Ended { readonly outcome: CompleteRequest["outcome"]; readonly result: string; readonly output?: JsonValue; readonly failure?: AttemptFailure; readonly workingCopy?: BlobRef; readonly stateCommits?: Readonly<Record<string, string>>; readonly yield?: Yield }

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
  const steering = new Steering();
  /** Where the documents people gave the goal are placed, the names taken, and what was placed. */
  const DOCUMENTS = "documents";
  /** The kinds of document the tool `doc.extract` reads. */
  const DOC_EXTRACT_KINDS: ReadonlySet<string> = new Set(["pdf", "word", "excel", "powerpoint", "image"]);
  const documentNames = new Set<string>();
  const placedDocuments: PlacedDocument[] = [];
  /**
   * What a renewal asks of the work: to end where it stands, at its next turn boundary or at once in an engine that has none, or to hear the
   * directions given since it was offered, which an engine that cannot take words while it runs does by ending and going on with them.
   */
  const steered = (asked: Pick<LeaseResponse, "yield" | "steer">): void => {
    if (offer.kind !== "work") return;
    const can = picked ? capabilitiesOf(picked.standsFor ?? picked.id) : undefined;
    const reason = asked.yield ?? (asked.steer && !can?.steers ? "steer" as const : undefined);
    if (asked.steer && !reason) {
      // Documents that came with a direction are placed before it is heard, so what it names is there to read.
      const directions = asked.steer;
      if (!directions.some((direction) => direction.documents) || offer.agent.native === "none") return steering.give(directions);
      const where = `${picked?.hosting === "sandboxed" ? SANDBOX_PATHS.work : join(attemptDir, "work")}/.workspace/${DOCUMENTS}`;
      void placeDocuments(client, directions.flatMap((direction) => direction.documents ?? []), join(attemptDir, "work", ".workspace", DOCUMENTS), documentNames).then(
        ({ placed }) => { placedDocuments.push(...placed); steering.give(directions.map((direction) => ({ ...direction, text: direction.text + documentsHeard(placed.filter((one) => direction.documents?.some((given) => given.digest === one.digest)), where) }))); },
        () => steering.give(directions));
      return;
    }
    if (!reason) return;
    if (can && !can.yields) yields.force(reason); else yields.ask(reason);
  };

  const lease = await client.ack(attemptId, { fence, engine: engineName });
  if (lease.stop) stop("stopped");
  steered(lease);
  let deadline = performance.now() + (lease.leaseExpiresAt - Date.now()) - LEASE_MARGIN_MS;
  // An attempt offered again numbers its events on from the last one the Governor holds, so none of this run is taken for one of the old.
  const spool = new EventSpool((events, draft) => client.events(attemptId, { fence, events, ...(draft ? { draft } : {}) }).catch((error: unknown) => { if (isLeaseLost(error)) { spool.discard(); stop("lease"); } throw error; }), lease.lastSeq);
  /** The attempt's model token, its store token and every secret it leased: a command or the model may print one, so it leaves in no event, no result and no saved session. */
  const hidden: string[] = offer.store ? [offer.store.token] : [];
  /** The git store as the working copy reaches it: each renewal of the lease brings the token it uses from then on. */
  const store = offer.store ? { ...offer.store } : undefined;
  /** The message an engine is writing, with every secret taken out of the whole of it (and the end that could begin one held back), never of its newest piece alone. */
  const writing = (text: string): void => spool.writing(text, (whole) => scrubDraft(whole, hidden, REDACTED));
  const emit = (event: AttemptEventBody): void => spool.push(redacted(event as unknown as JsonValue, hidden) as unknown as AttemptEventBody);
  const renewing = setInterval(() => {
    void client.renew(attemptId, { fence }).then((renewed) => {
      deadline = performance.now() + (renewed.leaseExpiresAt - Date.now()) - LEASE_MARGIN_MS;
      if (store && renewed.storeToken && renewed.storeToken !== store.token) { hidden.push(renewed.storeToken); store.token = renewed.storeToken; }
      if (renewed.stop) stop("stopped");
      steered(renewed);
    }, (error: unknown) => { if (isLeaseLost(error)) { spool.discard(); stop("lease"); } });
  }, cfg.renewEveryMs ?? RENEW_MS);
  // The lease is the attempt's right to run: when no renewal got through before it ends, the attempt stops instead of running on unowned.
  const watchdog = setInterval(() => { if (performance.now() >= deadline) stop("lease"); }, 250);

  let usage = NO_USAGE;
  let session: SessionResult | undefined;
  /** Calls that succeeded in this run: a slice that has one has moved on. */
  let succeeded = 0;
  const counted = (event: AttemptEventBody): void => {
    if ((event.kind === "native.result" && event.ok) || (event.kind === "tool.result" && event.outcome === "succeeded")) succeeded += 1;
    emit(event);
  };
  // While the attempt is being set up there is nothing to save: asked to end, it ends. An approved call is carried out whatever is asked.
  const setting = offer.kind === "act" ? abort.signal : AbortSignal.any([abort.signal, yields.asked]);
  let copy: WorkingCopy | undefined;
  let engine: EngineAdapter | undefined;
  let save: SavePoints | undefined;
  let ended: Ended;
  let outOfMemory = false;
  try {
    // A runner that was stopped in the middle of this attempt left its folders behind; what it had done is in the git store and the record.
    rmSync(attemptDir, { recursive: true, force: true });
    mkdirSync(join(attemptDir, "work"), { recursive: true });
    mkdirSync(join(attemptDir, "out"), { recursive: true });
    mkdirSync(join(attemptDir, "state"), { recursive: true });
    // Whether a wait for a person ends the session: only the work of a task can go on in a later attempt, and only an engine that yields stops in the middle.
    const suspends = offer.kind === "work" && picked !== undefined && capabilitiesOf(picked.standsFor ?? picked.id).yields;
    const tools = new ToolCalls({
      offer, client, launcher: cfg.launcher, attemptDir, emit: counted, signal: abort.signal, unsandboxedForTests: cfg.unsandboxedForTests === true, yields, suspends,
      // Before a call with an effect: a save point, and the diff uploaded, so the Governor has both for the call. After it, another.
      ...(offer.kind === "work" && picked !== undefined && !suspends ? { leavesAfterMs: cfg.heldGraceMs ?? HELD_GRACE_MS } : {}),
      syncState: async () => { await save?.sync(); }, saved: async () => { await save?.keep(); }, delivered: () => spool.drain().catch(() => undefined), leased: (value) => { hidden.push(value); },
      holdsSecret: (input) => JSON.stringify(redacted(input, hidden)) !== JSON.stringify(input),
      baseCommits: () => copy?.baseCommits ?? {}, stateCommits: () => save?.states ?? {}, leaseLost: () => { spool.discard(); stop("lease"); },
      ...(cfg.approval ? { approval: cfg.approval } : {}),
    });

    setting.throwIfAborted();
    emit({ kind: "status", phase: "setup", detail: offer.projects.length > 0 ? `preparing the working copy of ${offer.projects.map((project) => project.name).join(", ")}` : "preparing the attempt" });
    const inherited = offer.inheritedStates.map((state, index) => ({ label: state.attemptId === attemptId || state.attemptId === offer.resume?.from ? "the saved work of this task" : `the changes of prerequisite ${index + 1} of ${offer.inheritedStates.length}`, ...state }));
    copy = await prepareWorkingCopy({
      // An agent that edits files resolves a conflict itself, when it does the task's work. A check of a whole goal reads conflicting changes with their markers.
      stateDir: cfg.stateDir, workspaceId: offer.workspaceId, attemptDir, projects: offer.projects, inherited, attemptId, store, signal: setting, resolve: (offer.kind === "work" && offer.agent.native === "all") || offer.task.goalCheck === true,
      credential: async (project) => { const { value } = await client.secret(attemptId, { fence, name: project.credential!, use: { project: project.name } }); hidden.push(value); return value; },
    });

    if (offer.kind === "act") {
      if (!offer.act) throw new SetupError("an act attempt carries no call to run");
      const done = await tools.act(offer.act);
      // The attempt did its work when the call was run and its outcome is on record, whichever way the call went.
      ended = { outcome: "succeeded", result: boundedToolText(done.output), output: { tool: offer.act.tool, outcome: done.outcome, output: done.output } };
    } else if (offer.verify) {
      const rows = await runVerification({ offer, cfg, client, tools, attemptDir, sandboxAvailable: context.sandboxAvailable, emit: (detail) => emit({ kind: "status", phase: "engine", detail }), signal: setting }, offer.verify);
      // The attempt did its work when every verification ran and is on record, whichever way each went.
      ended = { outcome: "succeeded", result: `${rows.filter((row) => row.pass).length} of ${rows.length} verifications passed`, output: { verification: rows as unknown as JsonValue } };
    } else if (!picked) {
      const wanted = `${offer.agent.engines.join(", ")}${offer.agent.native === "none" ? "" : ` with native tools "${offer.agent.native}"`}`;
      ended = { outcome: "failed", result: "", failure: { reason: "runner", detail: `this runner cannot run agent ${offer.agent.name}: it needs one of ${wanted}, and the runner has ${cfg.engines.join(", ")}${context.sandboxAvailable ? "" : " without an engine sandbox"}`, infrastructure: true } };
    } else {
      const sandboxed = picked.hosting === "sandboxed";
      // The agent sees the working copy only through its own tools, so only an agent that has them is shown where it is.
      const seesFiles = offer.agent.native !== "none";
      const paths = sandboxed ? SANDBOX_PATHS : { work: join(attemptDir, "work"), out: join(attemptDir, "out"), state: join(attemptDir, "state") };
      const reviewed = new Map<string, ReviewPatch>();
      const sayMissing = (which: string, missing: readonly string[]): void => {
        if (missing.length > 0) emit({ kind: "status", phase: "setup", detail: `files ${which} that could not be given to the agent, because the stored bytes are gone or damaged: ${missing.slice(0, 20).join(", ")}` });
      };
      // The files a reviewed attempt kept: a file the agent can read, or (when it can read no files) the start of its text.
      const reviewedFiles = new Map<string, ReviewPatch>();
      for (const entry of offer.context.review ?? []) {
        if (seesFiles) {
          const { placed, missing } = await placeFiles(client, entry.files, join(attemptDir, "work", ".brain", entry.attemptId, "files"));
          for (const [name, at] of placed) reviewedFiles.set(`${entry.attemptId}/${name}`, { path: `${paths.work}/.brain/${entry.attemptId}/files/${at}` });
          sayMissing("to check", missing);
        } else {
          for (const file of entry.files) {
            const text = new TextDecoder().decode(await client.blob(file));
            if (text.length > INLINE_PATCH_CHARS) emit({ kind: "status", phase: "setup", detail: `${file.name} is longer than an agent that reads no files is given`, omitted: { part: "review", why: "long", count: 1, chars: text.length - INLINE_PATCH_CHARS } });
            reviewedFiles.set(`${entry.attemptId}/${file.name}`, { inline: text.length > INLINE_PATCH_CHARS ? `${text.slice(0, INLINE_PATCH_CHARS)}\n[cut: ${text.length} characters in all]` : text });
          }
        }
        if (!entry.diff) continue;
        // The diff is `git diff` text with every path under its project's folder, as the files lie in the working copy.
        const text = new TextDecoder().decode(await client.blob(entry.diff));
        if (!text) continue;
        if (!seesFiles) {
          if (text.length > INLINE_PATCH_CHARS) emit({ kind: "status", phase: "setup", detail: "the changes under check are longer than an agent that reads no files is given", omitted: { part: "review", why: "long", count: 1, chars: text.length - INLINE_PATCH_CHARS } });
          reviewed.set(entry.attemptId, { inline: text.length > INLINE_PATCH_CHARS ? `${text.slice(0, INLINE_PATCH_CHARS)}\n[cut: ${text.length} characters in all]` : text });
          continue;
        }
        mkdirSync(join(attemptDir, "work", ".brain"), { recursive: true });
        writeFileSync(join(attemptDir, "work", ".brain", `${entry.attemptId}.patch`), text);
        reviewed.set(entry.attemptId, { path: `${paths.work}/.brain/${entry.attemptId}.patch` });
      }
      // Its skills stand beside the workspace's own files, which are never part of the working copy and never kept.
      if (seesFiles) await placeSkills(client, offer.skills, join(attemptDir, "work", ".workspace", "skills"));
      // An agent that reads files is given the workspace's own definition to read, beside the working copy and never part of it. One that
      // cannot be written is said in the attempt's record: the agent works without it.
      const workspace = seesFiles && (await placeWorkspaceFiles(client, offer.snapshotDigest, join(attemptDir, "work", ".workspace")).then(() => true, (error: unknown) => {
        const why = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
        emit({ kind: "status", phase: "setup", detail: `the workspace's definition files could not be given to the agent: ${why}`, omitted: { part: "workspace", why: "unreadable", count: 1, chars: 0 } });
        return false;
      })) ? `${paths.work}/.workspace` : undefined;
      // What the offer cut is placed beside them, whole.
      const context = seesFiles && offer.context.referenced ? `${paths.work}/.workspace/context` : undefined;
      if (context) await placeContext(client, offer.context.referenced!, join(attemptDir, "work", ".workspace", "context"));
      // The files the tasks this one waits for were accepted with, each task's in a folder of its own.
      const resultFiles = new Map<string, string>();
      for (const result of seesFiles ? offer.context.results : []) {
        const folder = `.workspace/results/${result.taskId}`;
        const { placed, missing } = await placeFiles(client, result.files ?? [], join(attemptDir, "work", folder));
        for (const [name, at] of placed) resultFiles.set(`${result.taskId}/${name}`, `${paths.work}/${folder}/${at}`);
        sayMissing(`of the task ${result.taskId}`, missing);
      }
      // What the round before kept goes on from where it was; a save point of this round has it already.
      const kept = offer.kept && !offer.resume ? await placeFiles(client, offer.kept, join(attemptDir, "out")) : undefined;
      if (kept) sayMissing("of the round before", kept.missing);
      // The documents people gave the goal, beside the workspace's copy; one that cannot be fetched is named in the record, and the agent is not told of a file it lacks.
      // An agent that reads no files but has `doc.extract` is given what that tool reads (it runs on the attempt's working copy, which is mounted at `/work`).
      const toolReads = !seesFiles && offer.agent.tools.includes("doc.extract");
      if ((seesFiles || toolReads) && offer.context.documents) {
        const documents = await placeDocuments(client, offer.context.documents.filter((document) => seesFiles || DOC_EXTRACT_KINDS.has(document.kind)), join(attemptDir, "work", ".workspace", DOCUMENTS), documentNames);
        if (documents.failed.length > 0) emit({ kind: "status", phase: "setup", detail: `these documents could not be given to the agent: ${documents.failed.join(", ")}`, omitted: { part: "documents", why: "unreadable", count: documents.failed.length, chars: 0 } });
        placedDocuments.push(...documents.placed);
      }
      const prompt = new TextDecoder().decode(await client.blob({ digest: offer.agent.promptDigest }));
      const model = { baseUrl: offer.model.gatewayUrl, token: picked.id === "fixture" ? "" : (await client.modelToken(attemptId, { fence })).token, name: picked.route?.route ?? "", ...(picked.route ? { contextTokens: picked.route.contextTokens, compactAt: picked.route.compactAt } : {}) };
      if (offer.withheldHosts) emit({ kind: "status", phase: "setup", detail: `this goal holds restricted data, so "*" (any public host) is not granted to ${offer.withheldHosts.join(", ")}: only the hosts named by name are reachable` });

      hidden.push(model.token);
      if (sandboxed) {
        const launcher = cfg.launcher!;
        // A replay's sandbox reaches the model gateway and nothing else, whatever its projects name.
        const wanted = [hostOf(offer.model.gatewayUrl), ...(offer.mocks !== undefined ? [] : offer.projects.flatMap((project) => project.network.map((host) => host.toLowerCase())))].filter((host): host is string => host !== undefined);
        // The egress proxy grants exact names; a pattern cannot be granted and is left out, in the open.
        const patterns = wanted.filter((host) => host !== "*" && host.includes("*"));
        if (patterns.length > 0) emit({ kind: "status", phase: "setup", detail: `the egress proxy grants exact host names only, so these are not reachable: ${patterns.join(", ")}` });
        const sandbox = new SandboxedEngine(() => launcher.openEngine({
          engine: picked.id, attemptId, requestId: `engine-${attemptId}-${fence}`, ...sandboxSize(cfg, offer.reserve),
          work: offer.agent.native === "all" ? "rw" : offer.agent.native === "read" ? "ro" : "none", egressHosts: [...new Set(wanted.filter((host) => host === "*" || !host.includes("*")))],
        }), picked.id, capabilitiesOf(picked.standsFor ?? picked.id));
        engine = sandbox;
      } else {
        engine = createEngine(picked.id);
        if (!engine) throw new SetupError(`engine ${picked.id} is not known to this runner`, true);
      }
      // The work goes on from the save point: its files are put back and, where the engine can, its session is reopened.
      let restored: Restored | undefined;
      let reopened: { readonly file: string } | undefined;
      // Only an engine that reopens sessions is asked its version: it decides whether this release can read the session.
      const capabilities = capabilitiesOf(picked.standsFor ?? picked.id);
      const version = offer.kind === "work" && capabilities.nativeResume ? (await engine.probe()).version : undefined;
      if (offer.resume) {
        const { resume } = offer;
        const outputs = resume.outputs ? await restoreOutputs(client, resume.outputs, join(attemptDir, "out")) : { restored: 0, missing: [] };
        restored = { changed: (await copy?.changed(abort.signal)) ?? [], missing: outputs.missing };
        const restoredSession = await restoreSession(client, resume, { id: picked.id, version, capabilities, standsFor: picked.standsFor }, join(attemptDir, "state"));
        if ("file" in restoredSession) reopened = restoredSession;
        const from = `going on from the save point of ${new Date(resume.at).toISOString()} (${restored.changed.length} changed files, ${outputs.restored} saved files)`;
        emit({ kind: "status", phase: "setup", detail: reopened ? `${from}: the ${picked.id} session is reopened` : `${from} with a new session built from the record: ${"why" in restoredSession ? restoredSession.why : ""}` });
        if (outputs.missing.length > 0) emit({ kind: "status", phase: "setup", detail: `not put back, because the stored bytes are gone or damaged: ${outputs.missing.slice(0, 20).join(", ")}` });
      }
      if (offer.kind === "work") {
        save = new SavePoints({
          attemptId, fence, client, copy, stateDir: join(attemptDir, "state"), outDir: join(attemptDir, "out"), engine: picked.id, engineVersion: version,
          used: offer.resume?.from === attemptId ? offer.resume.usage : undefined, secrets: () => hidden, emit, flush: () => spool.flush(), signal: abort.signal, everyMs: cfg.savepointEveryMs,
        });
      }
      // A project's setup command prepares the working copy for work on it, in the sandbox the agent will use; an agent that cannot write there has no use for it.
      // A setup command that fails does not fail the attempt: the agent is told what failed, with the end of the output, and may retry or work around it.
      const setupNotes: string[] = [];
      for (const project of offer.projects) {
        if (!project.setup || offer.agent.native !== "all") continue;
        emit({ kind: "status", phase: "setup", detail: `running the setup command of ${project.name}` });
        // Said before it fails: a setup that downloads has nowhere to download from.
        if (offer.mocks !== undefined) emit({ kind: "status", phase: "setup", detail: `this is a replay: the setup command of ${project.name} reaches no host` });
        else if (offer.projects.every((other) => other.network.length === 0)) emit({ kind: "status", phase: "setup", detail: `no project of this workspace names a network host, so the setup command of ${project.name} reaches none: name the hosts it needs under the project's network` });
        const ran = engine instanceof SandboxedEngine ? await engine.exec(project.setup, `${SANDBOX_PATHS.work}/${project.name}`, SETUP_TIMEOUT_MS, setting)
          : cfg.unsandboxedForTests === true ? await runDirectlyForTests(project.setup, join(attemptDir, "work", project.name), SETUP_TIMEOUT_MS, setting) : undefined;
        setting.throwIfAborted();
        if (!ran) emit({ kind: "status", phase: "setup", detail: `the setup command of ${project.name} was not run: the ${picked.id} engine runs outside a sandbox` });
        else if (ran.timedOut || ran.exitCode !== 0) {
          const why = ran.timedOut ? "ran too long and was stopped" : ran.exitCode === KILLED_EXIT ? `was killed, most likely for memory: the sandbox has ${sandboxSize(cfg, offer.reserve).memoryMb} MB` : `failed with exit code ${ran.exitCode}`;
          const note = `The setup command of project ${project.name} (${project.setup}) ${why}: ${ran.output.trim().slice(-400)}`;
          setupNotes.push(note);
          emit({ kind: "status", phase: "setup", detail: note });
        }
      }

      emit({ kind: "status", phase: "engine", detail: `${picked.id} runs agent ${offer.agent.name}` });
      const offered = offer.tools.filter((tool) => offer.agent.tools.includes(tool.name));
      // An agent with many tools is shown those its task asks for, and finds the others (tools/discovery.ts).
      const discovery = discover(offered, offer.agent.toolDiscovery, offer.task, offer.agent.native);
      const shown = discovery?.shown ?? offered;
      if (discovery) emit({ kind: "status", phase: "setup", detail: `${shown.length} tools presented of ${offered.length}: the model finds the others with tools_find`, tools: { presented: shown.length, of: offered.length } });
      const commandEnv = modelCommands(offer) ? { BRAIN_MODEL_URL: `${model.baseUrl}/commands`, BRAIN_MODEL_TOKEN: model.token, BRAIN_MODEL_NAME: model.name, BRAIN_MODEL_API: picked.route?.provider ?? "openai-compatible" } : undefined;
      // The pictures people gave the goal reach the model as pictures only when its model declares that it accepts them and the engine carries them
      // (docs/model.md, "Images and scanned pages"); copies without the metadata of their files are placed in the state folder, where the engine reads them.
      const pictureDocuments = (offer.context.documents ?? []).filter((document) => document.kind === "image");
      const seen: EngineImage[] = [];
      let pictures: ImagesChosen | undefined;
      if (pictureDocuments.length > 0) {
        const modelAccepts = picked.route?.images === true;
        const carries = capabilities.images || (modelAccepts && (await engine.probe()).images === true);
        const how = imageDelivery(modelAccepts, carries);
        // Pictures no model will be sent are not fetched (their bytes decide nothing then); the others are fetched one at a time.
        const given: Array<{ name: string; digest: string; bytes: Uint8Array }> = [];
        for (const document of new Map(pictureDocuments.map((one) => [one.digest, one])).values()) given.push({ name: document.name, digest: document.digest, bytes: how === "pictures" ? await client.blob({ digest: document.digest }) : new Uint8Array() });
        pictures = chooseImages(given, how, picked.route?.contextTokens ?? MODEL_DEFAULTS.context_tokens);
        mkdirSync(join(attemptDir, "state", "images"), { recursive: true });
        for (const [at, image] of pictures.sent.entries()) {
          const file = `${at + 1}.${image.mediaType.slice(6).replace("jpeg", "jpg")}`;
          writeFileSync(join(attemptDir, "state", "images", file), image.bytes);
          seen.push({ name: image.name, file: `${paths.state}/images/${file}`, mediaType: image.mediaType });
        }
        const left = [...pictures.kept.values()].length;
        if (left > 0) emit({ kind: "status", phase: "setup", detail: `${left} of the pictures given to the goal are not sent to the model as pictures: ${[...new Set(pictures.kept.values())].join("; ")}` });
      }
      const places = { extracts: offer.agent.tools.includes("doc.extract"), ...(pictures ? { images: { sent: new Set(pictures.sent.map((image) => image.digest)), kept: pictures.kept } } : {}), ...(seesFiles ? { work: paths.work } : {}), ...(workspace ? { workspace } : {}), ...(context ? { context } : {}), resultFiles, ...(kept ? { kept: [...kept.placed.values()] } : {}), ...(placedDocuments.length > 0 ? { documents: { dir: `${paths.work}/.workspace/${DOCUMENTS}`, placed: placedDocuments } } : {}), ...(seesFiles && offer.skills.length > 0 ? { skills: `${paths.work}/.workspace/skills` } : {}), out: paths.out };
      const conflicts = copy && copy.conflicts.length > 0 ? `\n\n# Resolve these first\nThe changes of the tasks you wait for conflict in these files, which hold conflict markers (lines starting <<<<<<<, ======= and >>>>>>>). Resolve every one before anything else, keeping what each side meant, and leave no marker:\n${copy.conflicts.slice(0, 100).map((path) => `- ${paths.work}/${path}`).join("\n")}` : "";
      if (conflicts) emit({ kind: "status", phase: "setup", detail: `the changes this task starts from conflict in ${copy!.conflicts.slice(0, 20).join(", ")}: the agent resolves them first` });
      const setupFailed = setupNotes.length > 0 ? `\n\n# Setup did not finish\n${setupNotes.join("\n")}\nDependencies may be missing; run what you need yourself, or say so in your result if you cannot.` : "";
      const resumed: EngineResume | undefined = reopened && offer.resume && restored
        ? { sessionFile: `${paths.state}/${reopened.file}`, calls: offer.resume.calls, note: resumeNote(offer, places, restored) + setupFailed + conflicts, ...(offer.resume.from === attemptId ? { used: offer.resume.usage } : {}), ...(offer.resume.compact ? { compact: true } : {}) } : undefined;
      const spec: EngineSessionSpec = {
        attemptId, instructions: prompt + toolNameNote(shown) + (discovery?.note ?? ""), model, native: offer.agent.native, outDir: paths.out, stateDir: paths.state, ...(commandEnv ? { commandEnv } : {}), ...(resumed ? { resume: resumed } : {}),
        task: composeTask(offer, places, reviewed, reviewedFiles, restored) + setupFailed + conflicts,
        ...(seesFiles ? { workDir: paths.work } : {}),
        ...(seen.length > 0 ? { images: seen } : {}),
        tools: [...shown.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, effect: tool.effect })), ...(discovery?.meta ?? [])],
        // One session is one slice of the work: the runner's time for it, or less where the goal limits its active time.
        limits: { timeoutMs: Math.min(cfg.attemptTimeoutMs, offer.agent.limits.activeMs ?? Number.POSITIVE_INFINITY), maxTokens: offer.agent.limits.tokens, maxMicroUsd: offer.agent.limits.spendMicroUsd, maxTurns: offer.agent.limits.turns, ...(offer.kind === "check" || offer.kind === "judge" ? { maxOutputTokens: VERDICT_OUTPUT_TOKENS } : {}) },
      };
      setting.throwIfAborted();
      // What this run changes in a project from here on is its own: the Governor verifies a project the task's work changed.
      if (offer.kind === "work") await copy?.begin(setting);
      // A slice of the work is judged by what it left other than it found it, and by the calls that succeeded in it.
      const found = await save?.fingerprint();
      const changed = async (): Promise<boolean> => (await save?.fingerprint()) !== found;
      session = await runEngine({
        engine, spec, emit: counted, draft: writing, signal: abort.signal,
        executeTool: (tool, input, signal, engineCallId) => {
          const call = (name: string, given: JsonValue): Promise<string> => tools.call(name, given, signal, engineCallId);
          return discovery ? discovery.execute(tool, input, call) : call(tool, input);
        },
        yields, steering, seal: async () => { await save?.seal(); }, unfinished: () => tools.waitingForPerson || tools.subtasks || tools.parked !== undefined,
        ...(save ? { slice: { progressed: async () => succeeded > 0 || await changed() } } : {}),
        onSession: (file, compacted) => save?.session(file, compacted), onTurn: (used) => save?.turn(used),
        // A reopened session was told what the attempt had used; a new session of the same attempt is told it here, so that its total stands.
        ...(offer.resume?.from === attemptId && !resumed ? { usedBefore: offer.resume.usage } : {}),
      }, answerFormat(offer));
      usage = { ...session.usage };
      // A task that waits for the sub-tasks it made, or for something outside, goes on later too: its session ends here, whatever its last words were.
      const yielded = session.yielded ?? (save && session.ok ? (tools.subtasks ? "subtasks" as const : tools.parked ? "wait" as const : undefined) : undefined);
      if (!session.ok) {
        // A failed or timed-out session is saved once more, so that a retry keeps what it did.
        save?.total(session.usage);
        await save?.keep();
        ended = { outcome: "failed", result: session.text, failure: session.failure! };
      } else if (yielded) {
        // The work goes on in a later attempt, so what it did must be saved: when it cannot be, the attempt fails and is tried again. The files
        // of `/out` go with the save point and are kept once the work comes to its end.
        save?.total(session.usage);
        await save?.take();
        const workingCopy = await save?.diff();
        ended = { outcome: "held", result: session.text, yield: { reason: yielded, ...(yielded === "slice" ? { changed: await changed() } : {}) }, ...(workingCopy ? { workingCopy } : {}), stateCommits: save?.states ?? {} };
      } else {
        emit({ kind: "status", phase: "upload", detail: "uploading what the attempt produced" });
        const outputs = collectOutputs(join(attemptDir, "out"));
        for (const file of outputs.files) await client.uploadArtifact(attemptId, { fence, name: file.name, kind: "output", mediaType: file.mediaType }, file.bytes);
        if (outputs.skipped.length > 0) emit({ kind: "text", channel: "diagnostic", text: `Not kept from the output folder (links, files that are too large or too many): ${outputs.skipped.slice(0, 20).join(", ")}` });
        const workingCopy = await save?.diff();
        // What the attempt changed is handed on through the git store: the next attempt starts from it, on any runner.
        const stateCommits = (await save?.push()) ?? {};
        // A call left waiting for a person ends the attempt held: the session finished, the call has not happened.
        ended = { outcome: tools.held > 0 ? "held" : "succeeded", result: session.text, ...(session.output !== undefined ? { output: session.output } : {}), ...(workingCopy ? { workingCopy } : {}), stateCommits };
      }
    }
  } catch (error) {
    const cause = abort.signal.aborted ? abort.signal.reason as AbortCause : undefined;
    // Cut off while it was being set up because it was asked to end: nothing was done that is not saved already.
    const asked = !cause && !session && offer.kind !== "act" ? yields.reason : undefined;
    if (!asked) await save?.keep();
    const failure: AttemptFailure = cause === "stopped" ? { reason: "stopped", detail: "the attempt was stopped", infrastructure: false }
      // What it produced finds no room: nothing of the agent's doing, so the work waits for room like for budget.
      : isStorageFull(error) ? { reason: "limit", cause: "budget", detail: error.message.slice(0, 1000), infrastructure: false, limit: { name: "storage", value: 0, used: null } }
      : error instanceof SetupError ? { reason: "setup", detail: error.message.slice(0, 1000), infrastructure: error.infrastructure, ...(error.conflict ? { cause: "conflict" as const } : error.infrastructure ? { cause: "setup" as const } : {}) }
      : isLeaseLost(error) || cause === "lease" ? { reason: "runner", cause: "runner-lost", detail: "the lease on the attempt was lost", infrastructure: true }
      : isLocalFileError(error) ? { reason: "runner", detail: `The runner could not place or read a file of this attempt: ${error.message}`.slice(0, 1000), infrastructure: false }
      : engineFailure(error instanceof Error ? error.message : "the runner failed");
    outOfMemory = error instanceof OutOfMemory;
    ended = asked ? { outcome: "held", result: "", yield: { reason: asked } }
      : { outcome: "failed", result: "", failure: failure.reason === "engine" ? { reason: "runner", cause: "endpoint", detail: failure.detail, infrastructure: true } : failure };
  } finally {
    if (engine instanceof SandboxedEngine) {
      outOfMemory ||= ended! !== undefined && ended.outcome === "failed" && await engine.ranOutOfMemory();
      await engine.close();
    }
    // Nothing is still reading the attempt's folders when its end is reported and they are removed.
    await save?.settled();
  }

  // Whatever the failure looked like, a sandbox that ran out of memory is why; a stop or a lost lease stands.
  if (outOfMemory && ended.outcome === "failed" && !abort.signal.aborted) ended = { ...ended, failure: memoryFailure(offer.agent.name, sandboxSize(cfg, offer.reserve).memoryMb) };

  try {
    // An attempt whose lease is gone belongs to someone else now: nothing more is said about it.
    if (abort.signal.aborted && abort.signal.reason === ("lease" satisfies AbortCause)) return;
    await spool.drain().catch(() => undefined);
    // A call whose end the Governor has not heard of is not completed over: the lease runs out and the Governor holds it as unknown.
    if (spool.undelivered) return;
    const result = redacted(ended.result, hidden) as string;
    const output = ended.output === undefined ? undefined : redacted(ended.output, hidden);
    const receipt = { attemptId, fence, snapshotDigest: offer.snapshotDigest, resultDigest: resultDigest(result, output ?? null) };
    await client.complete(attemptId, {
      fence, outcome: ended.outcome, result, usage, engine: engineName, ...(ended.yield ? { yield: ended.yield } : {}), baseCommits: copy?.baseCommits ?? {}, stateCommits: ended.stateCommits ?? {},
      ...(offer.kind === "work" && copy ? { changed: copy.touched() } : {}), ...(steering.heard === undefined ? {} : { heard: steering.heard }),
      ...(output !== undefined ? { output } : {}), ...(ended.failure ? { failure: ended.failure } : {}), ...(ended.workingCopy ? { workingCopy: ended.workingCopy } : {}),
      receipt: { receipt, signature: signReceipt(receipt, context.privateKeyPem) },
    }).catch((error: unknown) => { if (!isLeaseLost(error)) throw error; });
  } finally {
    yields.over();
    clearInterval(renewing);
    clearInterval(watchdog);
    spool.discard();
    if (existsSync(attemptDir)) rmSync(attemptDir, { recursive: true, force: true });
  }
}
