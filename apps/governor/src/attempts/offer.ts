import { levelOf, modelsAt, type LeveledTask } from "./cleared";
import { namedModel, resultsSaid } from "../tasks/routing";
import { givenDocuments } from "../tasks/documents";
import { effectOf, hostCapability, MEGABYTE, MODEL_DEFAULTS, type NamedBlob, secretName, signStoreGrant, type VerifyItem, type BlobRef, type Digest, type JobOffer, type JsonValue, type OfferProject, type OfferTool, type OfferToolCall, type SnapshotManifest, type ToolOutcome, type ModelRoute, speaks, fieldSchema, type Reconciled, type Size, wordsOf } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { repoPath } from "../integrations/github";
import { attemptOf, json, payloadOf, taskOf, type AttemptRow, type TaskRow, stepOf, IS_DIRECTION, IS_DISCARDED, isReplay, replayOf, NOTE_FROM_BRAIN } from "../tasks/store";
import { searchMemory } from "../memory/memory";
import { linkArtifact, putArtifact } from "../trust/artifacts";
import { assembleContext, MEMORY_HITS } from "./context";
import { mocksOf, pinsOf } from "../evaluation/run";
import { acceptedOfGoal, outcomeOfGoal } from "../tasks/outcome";
import { manifestOf } from "../workspace/store";
import { resumeOf, runStart } from "./savepoint";
import { operationIdOf, redoneOf } from "../tasks/reconcile";
import { endedWaits, reachWait } from "../tasks/wait";
import { replanOffer, withheld } from "../tasks/replan";
import { readGoalHandoff } from "../tasks/handoff";
import { isSetUp, mayRevise } from "../tasks/setup";
import { PLANNER_STARTER, startableBy, starterOfAgent } from "../tasks/starters";
import { SKIPPED } from "../tasks/decide";
import { NOBODY_DECIDED } from "../trust/approvals";

/** What a claimed attempt is handed (docs/architecture.md section 6): the JobOffer, built from the task, its snapshot and the record so far. */
/** The secret that fetches and pushes a project: its own `credential`, or the workspace's `[github]` one when it names none (docs/model.md). */
export const credentialOf = (manifest: SnapshotManifest, project: SnapshotManifest["projects"][number]): SnapshotManifest["projects"][number]["credential"] => project.credential ?? manifest.github?.credential;

export const OFFER_FOR_MS = 30_000;
/** How long a git store token lasts: longer than any slice an attempt runs for. */
/**
 * How long a git store token lasts at least, and the step its expiry moves in: a token lasts 30 to 60 minutes, and every renewal of a lease
 * within one step answers the same token. An attempt whose lease is renewed always holds one that lasts; one that is lost holds nothing
 * that lasts past the hour.
 */
const STORE_TOKEN_STEP_SECONDS = 30 * 60;

/** The grant an attempt fetches states from the git store and pushes its own with, as its offer and each renewal of its lease give it. */
export const storeTokenOf = (privateKeyPem: string, grant: { readonly workspaceId: string; readonly goalId: string; readonly attemptId: string }, nowMs: number): string =>
  signStoreGrant({ ...grant, expiresAt: (Math.floor(nowMs / 1000 / STORE_TOKEN_STEP_SECONDS) + 2) * STORE_TOKEN_STEP_SECONDS }, privateKeyPem);
const MAX_SHOWN = 8_000;
const clip = (text: string, limit = MAX_SHOWN): string => (text.length > limit ? `${text.slice(0, limit)}\n[cut: ${text.length - limit} more characters]` : text);
/** What an answer of one of the engine's own tools weighs at most, in the file that holds a result under check whole. */
const NATIVE_KEPT = 64_000;

/** What of a runner decides which attempts it may take. */
export interface Placeable { readonly capabilities: ReadonlySet<string>; readonly engines: ReadonlySet<string>; readonly domains: ReadonlySet<string> }
export const placeable = (runner: { capabilities: readonly string[]; engines: readonly string[]; domains: readonly string[] }): Placeable => ({ capabilities: new Set(runner.capabilities), engines: new Set(runner.engines), domains: new Set(runner.domains) });

/** Whether a runner of these trust domains takes the work of a workspace that names `domain`, or none. */
export const serves = (domains: ReadonlySet<string>, domain: string | undefined): boolean => (domain === undefined ? domains.size === 0 : domains.has(domain));

/**
 * What a runner lacks to take an attempt, or null when it can. First its trust domain (docs/model.md, "Trust domains"), read from `now`,
 * the workspace as it is now, so a tightening holds for queued work at once: a workspace that names one is served by the runners enrolled for it,
 * one that names none by the runners enrolled without any. Then one of the agent's engines, everything the agent's tools need, and
 * `native-tools` when the agent uses the engine's own. An `act` attempt runs one tool and no engine; a host command must be one the
 * runner's host offers. A check that runs verifications needs what its tools need and, for a command, a sandbox of one of the agent's
 * engines (`native-tools`); it calls no model.
 */
export function missing(gov: Gov, now: SnapshotManifest, manifest: SnapshotManifest, attempt: AttemptRow, task: LeveledTask & Pick<TaskRow, "created_by">, runner: Placeable): { what: "domain" | "agent" | "engine" | "capability"; name: string } | null {
  if (!serves(runner.domains, now.runner_domain)) return { what: "domain", name: now.runner_domain ?? "" };
  const agent = manifest.agents[attempt.agent];
  if (!agent) return { what: "agent", name: attempt.agent };
  // A replay makes no call of a tool, so nothing a tool needs is needed of its runner.
  const replayed = replayOf(task)?.name !== undefined;
  const lacks = (needs: readonly string[] | undefined): string | undefined => (needs ?? []).find((capability) => !runner.capabilities.has(capability));
  const act = payloadOf(attempt).act;
  const toolNeeds = (name: string): string[] => { const tool = manifest.tools[name]; return replayed ? [] : [...(tool?.needs ?? []), ...(tool?.host_command === undefined ? [] : [hostCapability(tool.host_command)])]; };
  if (act) return capability(lacks(toolNeeds(act.tool)));
  const verify = payloadOf(attempt).verify;
  if (verify) {
    const runsCommands = verify.items.some((item) => item.kind === "command");
    if (runsCommands && !agent.engine.some((engine) => runner.engines.has(engine))) return { what: "engine", name: agent.engine.join(" or ") };
    return capability(lacks([...(runsCommands ? ["native-tools"] : []), ...verifyTools(verify.items).flatMap(toolNeeds)]));
  }
  const { allowed } = modelsAt(gov, attempt.workspace_id, manifest, levelOf(gov, task, now), now);
  return agentLacks(manifest, agent, routesAmong(allowed, namedModel(agent, allowed)), runner, replayed);
}

/**
 * What a runner lacks to run an agent's own work: one of its engines that speaks a model API the workspace has, what its tools need and, for
 * the engine's own tools, `native-tools`. `replayed` work makes no call of a tool, so needs none of what they need.
 */
export function agentLacks(manifest: SnapshotManifest, agent: SnapshotManifest["agents"][string], routes: readonly ModelRoute[], runner: Placeable, replayed = false): { what: "engine" | "capability"; name: string } | null {
  const speaking = agent.engine.filter((engine) => speaks(engine, routes));
  // An agent none of whose engines speaks the model's API waits as unready (preflight.ts), not for a runner.
  const usable = speaking.length > 0 ? speaking : agent.engine;
  if (!usable.some((engine) => runner.engines.has(engine))) return { what: "engine", name: usable.join(" or ") };
  const needed = replayed ? [] : agent.tools.flatMap((name) => manifest.tools[name]?.needs ?? []);
  return capability(needed.find((name) => !runner.capabilities.has(name)) ?? (agent.native !== "none" && !runner.capabilities.has("native-tools") ? "native-tools" : undefined));
}
const verifyTools = (items: readonly VerifyItem[]): string[] => items.flatMap((item) => (item.kind === "tool" || item.kind === "proof" ? [item.tool] : []));
type Model = SnapshotManifest["models"][number];
/** The models an agent is offered: the one it names, or else the workspace's first model of each API, in the order of `brain.toml`. */
function offeredModels<M extends Model>(all: readonly M[], named: string | undefined): readonly M[] {
  const own = all.find((model) => model.name === named);
  return own ? [own] : all.filter((model, index) => all.findIndex((other) => other.provider === model.provider) === index);
}
/**
 * The models the gateway tries for a call of one API: those preferred first, in their order (the one the attempt was given, then the one its
 * route trusts), then every other of that API, as one that refuses is followed by the next.
 */
export function candidatesOf<M extends Model>(all: readonly M[], provider: Model["provider"], ...preferred: ReadonlyArray<string | undefined>): M[] {
  const place = (model: Model): number => { const at = preferred.indexOf(model.name); return at < 0 ? preferred.length : at; };
  return all.filter((model) => model.provider === provider).sort((a, b) => place(a) - place(b));
}
/** Every model that may answer an agent: the candidates of each API it is offered a route of. */
export const reachableModels = <M extends Model>(all: readonly M[], named: string | undefined): M[] => offeredModels(all, named).flatMap((model) => candidatesOf(all, model.provider, named));

/** The routes an agent may call among a workspace's models: of the model it names, or else of the first of each API. */
export const routesAmong = (models: readonly Model[], named: string | undefined): ModelRoute[] =>
  offeredModels(models, named).map((model) => ({ provider: model.provider, route: model.name, contextTokens: model.context_tokens ?? MODEL_DEFAULTS.context_tokens, compactAt: model.compact_at ?? MODEL_DEFAULTS.compact_at, images: model.images === true }));
const capability = (name: string | undefined): { what: "capability"; name: string } | null => (name === undefined ? null : { what: "capability", name });

const blob = (db: Db, digest: Digest): BlobRef => ({ digest, bytes: (db.prepare("SELECT bytes FROM artifacts WHERE digest=?").get(digest) as { bytes: number }).bytes });

/**
 * The tasks a task starts from: every task it waits for, directly or through another, oldest first. A check of a whole goal (`whole`) starts
 * from every task under it.
 */
function inheritedTasks(db: Db, task: TaskRow, whole: boolean): string[] {
  const seen = new Map<string, number>();
  const walk = (taskId: string): void => {
    const next = db.prepare(`SELECT t.id, t.rowid AS at FROM tasks t WHERE t.id IN (SELECT waits_for FROM task_deps WHERE task_id=?)
      OR (t.parent_id=? AND (SELECT agent FROM tasks WHERE id=?) IS NULL)`).all(taskId, taskId, taskId) as Array<{ id: string; at: number }>;
    for (const row of next) {
      if (seen.has(row.id)) continue;
      seen.set(row.id, row.at);
      walk(row.id);
    }
  };
  if (whole) walk(task.id);
  for (const { waits_for: id } of db.prepare("SELECT waits_for FROM task_deps WHERE task_id=?").all(task.id) as Array<{ waits_for: string }>) {
    if (!seen.has(id)) {
      seen.set(id, (db.prepare("SELECT rowid AS at FROM tasks WHERE id=?").get(id) as { at: number }).at);
      walk(id);
    }
  }
  return [...seen].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

const pushedBy = (payload: string): Record<string, string> | undefined => (JSON.parse(payload) as { stateCommits?: Record<string, string> }).stateCommits;
/** The state commits of an attempt, when it left a change. */
const stateOf = (payload: string): Record<string, string> | undefined => { const commits = pushedBy(payload); return commits && Object.keys(commits).length > 0 ? commits : undefined; };

/**
 * What the task's work last pushed, which the next run goes on from: the attempt's own when it is offered again, else that of the newest
 * earlier attempt of the task that pushed, or that ended with no change (then nothing, whatever an older one pushed).
 */
function earlierState(db: Db, task: TaskRow, attempt: AttemptRow): { attemptId: string; commits: Record<string, string> } | undefined {
  const earlier = attempt.kind === "work" && pushedBy(attempt.payload_json) ? { id: attempt.id, payload: attempt.payload_json }
    : db.prepare("SELECT id, payload_json AS payload FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND id != ? AND json_type(payload_json, '$.stateCommits') IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(task.id, attempt.candidate, attempt.id) as { id: string; payload: string } | undefined;
  const commits = earlier && stateOf(earlier.payload);
  return earlier && commits ? { attemptId: earlier.id, commits } : undefined;
}

const KEPT = "SELECT l.name, l.digest, a.bytes FROM artifact_links l JOIN artifacts a ON a.digest=l.digest WHERE l.attempt_id=? AND l.kind='output' ORDER BY l.id";
/** The files an attempt kept as results. */
const keptBy = (db: Db, attemptId: string): NamedBlob[] => db.prepare(KEPT).all(attemptId) as NamedBlob[];

/** What the last run of this work that came to its end kept, for the round that goes on from it. */
function keptBefore(db: Db, attempt: AttemptRow): NamedBlob[] {
  const earlier = db.prepare("SELECT id FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND id != ? AND state='succeeded' ORDER BY rowid DESC LIMIT 1").get(attempt.task_id, attempt.candidate, attempt.id) as { id: string } | undefined;
  return earlier ? keptBy(db, earlier.id) : [];
}

/** How much of the files of the tasks it waits for an attempt is given, over all of them. */
const RESULT_FILES = 200;
const RESULT_FILE_BYTES = 64 * MEGABYTE;
/** The files each of these tasks, none of them dropped, was accepted with (a task that groups others: theirs, the newest of a name), as many as there is room for. */
function acceptedFiles(db: Db, taskIds: readonly string[]): Map<string, { files: NamedBlob[]; filesLeft?: number }> {
  let count = 0;
  let bytes = 0;
  return new Map(taskIds.map((id) => {
    const own = db.prepare("SELECT attempt_id AS id FROM checks WHERE task_id=? AND pass=1 AND attempt_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as { id: string } | undefined;
    const all = [...new Map((own ? [own.id] : acceptedOfGoal(db, id)).flatMap((attempt) => keptBy(db, attempt)).map((file) => [file.name, file])).values()];
    const files = all.filter((file) => {
      if (count >= RESULT_FILES || bytes + file.bytes > RESULT_FILE_BYTES) return false;
      count += 1;
      bytes += file.bytes;
      return true;
    });
    return [id, { files, ...(files.length < all.length ? { filesLeft: all.length - files.length } : {}) }];
  }));
}

/** The state commits a task starts from: those of the attempts whose changes were accepted, oldest first, each once (the store's side of `inheritedPatches`). */
function inheritedStates(db: Db, task: TaskRow, whole: boolean): Array<{ attemptId: string; commits: Record<string, string> }> {
  const states: Array<{ attemptId: string; commits: Record<string, string> }> = [];
  for (const id of inheritedTasks(db, task, whole)) {
    // What a dropped (or skipped) task changed is handed to nobody.
    const attempt = db.prepare("SELECT a.id, a.working_copy AS patch, a.payload_json AS payload FROM checks c JOIN attempts a ON a.id = c.attempt_id JOIN tasks t ON t.id = c.task_id WHERE c.task_id=? AND c.pass=1 AND t.result IS NOT 'skipped' ORDER BY c.id DESC LIMIT 1").get(id) as { id: string; patch: Digest | null; payload: string } | undefined;
    const commits = attempt?.patch ? stateOf(attempt.payload) : undefined;
    if (attempt && commits && !states.some((state) => state.attemptId === attempt.id)) states.push({ attemptId: attempt.id, commits });
  }
  return states;
}

/** The commit each project is worked on at: the head of the pull request that started the goal, else the commit the goal's first attempt found. */
function baseCommits(gov: Gov, root: TaskRow, manifest: SnapshotManifest): Record<string, string> {
  const { db } = gov;
  // The commits a case pins its replay to come first: a replay does not move with the branch.
  const commits: Record<string, string> = Object.fromEntries(Object.entries(pinsOf(gov, root)).filter(([project]) => manifest.projects.some((one) => one.name === project)));
  const delivery = json<{ delivery?: { repository?: { full_name?: unknown }; pull_request?: { head?: { sha?: unknown } } } }>(root.inputs_json)?.delivery;
  const head = delivery?.pull_request?.head?.sha;
  if (typeof head === "string" && typeof delivery?.repository?.full_name === "string") {
    for (const project of manifest.projects) if (repoPath(project.repo) === delivery.repository.full_name.toLowerCase()) commits[project.name] = head;
  }
  for (const row of db.prepare("SELECT a.base_commits_json AS commits FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.root_id=? AND a.base_commits_json IS NOT NULL ORDER BY a.rowid").all(root.id) as Array<{ commits: string }>) {
    for (const [project, commit] of Object.entries(JSON.parse(row.commits) as Record<string, string>)) commits[project] ??= commit;
  }
  return commits;
}
export const baseCommitOf = (gov: Gov, task: TaskRow, project: string): string | undefined => baseCommits(gov, taskOf(gov.db, task.root_id), manifestOf(gov, task.snapshot_digest))[project];

/** The most calls of an attempt an offer reads, and the agent notes of a goal it lists: the newest. The record keeps them all. */
const CALLS_OFFERED = 200;
const AGENT_NOTES_READ = 1_000;
const NOTE_FIELDS = "n.id, n.author, n.text, n.created_at_ms AS at";
type NoteRow = { id: number; author: string; text: string; at: number };

/**
 * The shared board of a goal as an offer reads it, along `notes_root`: what people said to it (every one), and of the other notes all of
 * Brain's and the newest of the agents, with how many agent notes there are beyond those, which are read only for the file that keeps them.
 */
function boardOf(db: Db, rootId: string) {
  const root = { root: rootId };
  // Only a direction is ever set aside, so the other notes need no such look.
  const board = `FROM notes n WHERE n.root_id = @root AND NOT ${IS_DIRECTION}`;
  const byAgent = `lower(n.author) != '${NOTE_FROM_BRAIN.toLowerCase()}'`;
  const directions = db.prepare(`SELECT ${NOTE_FIELDS} FROM notes n WHERE n.root_id = @root AND ${IS_DIRECTION} AND NOT ${IS_DISCARDED} ORDER BY n.id`).all(root) as NoteRow[];
  const fromBrain = db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND NOT ${byAgent} ORDER BY n.id`).all(root) as NoteRow[];
  const fromAgents = (db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND ${byAgent} ORDER BY n.id DESC LIMIT ${AGENT_NOTES_READ}`).all(root) as NoteRow[]).reverse();
  const before = { ...root, from: fromAgents[0]?.id };
  const earlier = fromAgents.length < AGENT_NOTES_READ ? { count: 0, chars: 0 } : {
    ...db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(n.text)), 0) AS chars ${board} AND ${byAgent} AND n.id < @from`).get(before) as { count: number; chars: number },
    read: () => db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND ${byAgent} AND n.id < @from ORDER BY n.id`).all(before) as NoteRow[],
  };
  const notes = [...fromBrain.map((note) => ({ ...note, byAgent: false })), ...fromAgents.map((note) => ({ ...note, byAgent: true }))]
    .sort((a, b) => a.id - b.id).map(({ author, text, at, byAgent: agents }) => ({ author, text, at, byAgent: agents }));
  return { directions, notes, earlier };
}

/** The latest calls an attempt made, in order: workspace and Brain-run tools from the record, the engine's own from its events. */
function callsOf(db: Db, attemptId: string): OfferToolCall[] {
  const calls: Array<OfferToolCall & { at: number }> = (db.prepare("SELECT tool, effect, input_json, output_json, outcome, created_at_ms AS at FROM tool_calls WHERE attempt_id=? AND outcome != 'pending' ORDER BY rowid DESC LIMIT ?").all(attemptId, CALLS_OFFERED) as
    Array<{ tool: string; effect: OfferToolCall["effect"]; input_json: string; output_json: string | null; outcome: ToolOutcome; at: number }>)
    .reverse().map((row) => ({ tool: row.tool, effect: row.effect, input: JSON.parse(row.input_json) as JsonValue, output: json<JsonValue>(row.output_json), outcome: row.outcome, at: row.at }));
  const native = new Map<string, { name: string; input: JsonValue; at: number }>();
  // Twice as many events and a half more: a call and its result are two, and some are cut off before theirs.
  const events = db.prepare("SELECT at_ms AS at, body_json AS body FROM attempt_events WHERE attempt_id=? AND kind IN ('native.call','native.result') ORDER BY seq DESC LIMIT ?").all(attemptId, CALLS_OFFERED * 3) as Array<{ at: number; body: string }>;
  for (const event of events.reverse()) {
    const body = JSON.parse(event.body) as { kind: string; callId: string; name?: string; input?: JsonValue; ok?: boolean; output?: string };
    if (body.kind === "native.call") native.set(body.callId, { name: body.name ?? "", input: body.input ?? null, at: event.at });
    const call = native.get(body.callId);
    if (body.kind === "native.result" && call) calls.push({ tool: call.name, effect: "read", input: call.input, output: clip(body.output ?? "", NATIVE_KEPT), outcome: body.ok ? "succeeded" : "failed", at: call.at });
  }
  return calls.sort((a, b) => a.at - b.at).slice(-CALLS_OFFERED).map(({ at: _at, ...call }) => call);
}

/**
 * What happened before on this task, for the agent that works on it next: the findings of failed checks, why a change of the plan had it done
 * again, and what became of the calls an earlier attempt left for a person or left unknown.
 */
function findingsOf(db: Db, task: TaskRow): string[] {
  const checks = (db.prepare(`SELECT c.round, c.by_kind, c.by_id, c.findings, u.name FROM checks c LEFT JOIN "user" u ON u.id = c.by_id AND c.by_kind='person' WHERE c.task_id=? AND c.pass=0 ORDER BY c.id`).all(task.id) as
    Array<{ round: number; by_kind: string; by_id: string; findings: string; name: string | null }>).map((row) => ({ round: row.round, said: `check by ${row.by_kind === "person" ? (row.name ?? "a person") : row.by_id}: ${row.findings || "not accepted"}` }));
  // A change of the plan starts a round, so it stands before the checks of that round.
  const earlier = [...redoneOf(db, task.id).map((change) => ({ round: change.round, said: change.words })), ...checks].sort((a, b) => a.round - b.round)
    .map((entry) => `Round ${entry.round}, ${entry.said}`);
  const calls = (db.prepare(`SELECT c.tool, c.input_json, c.output_json, c.outcome, p.state, p.reason, a.state AS attempt FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id LEFT JOIN approvals p ON p.id = c.approval_id
    WHERE c.task_id=? AND c.effect != 'read' AND ((a.state='held' AND p.state != 'pending') OR json_extract(c.output_json, '$.unknown')=1 OR json_extract(c.output_json, '$.lapsed')=1 OR json_type(c.output_json, '$.reconciled') IS NOT NULL) ORDER BY c.rowid`).all(task.id) as
    Array<{ tool: string; input_json: string; output_json: string | null; outcome: string; state: string | null; reason: string | null; attempt: string }>).map((row) => {
    const call = `Your earlier call to ${row.tool} with ${clip(row.input_json)}`;
    const output = json<{ unknown?: boolean; lapsed?: boolean; reconciled?: Reconciled; result?: JsonValue; error?: string }>(row.output_json);
    // The engine's own session may still say that the call is held and not to repeat it: this is newer.
    if (output?.lapsed === true) return `${call} was approved, but the run that asked for it ended before it was made: it did not happen. Ask for it again if the work still needs it.`;
    if (output?.unknown === true) return `${call} may or may not have happened: it is not known. Do not repeat it. Say in your answer that its outcome is unknown.`;
    if (output?.reconciled) {
      const by = output.reconciled.by === "person" ? (output.reconciled.name ?? "a person") : output.reconciled.by === "check" ? "its check" : "Brain";
      return output.reconciled.happened ? `${call} was cut off, and ${by} found that it happened. Do not make it again.${output.result === undefined ? "" : ` What it left: ${clip(JSON.stringify(output.result))}`}${output.reconciled.findings ? ` ${output.reconciled.findings}` : ""}`
        : `${call} was cut off, and ${by} found that it did not happen. It is safe to ask for it again.${output.reconciled.findings ? ` ${output.reconciled.findings}` : ""}`;
    }
    if (row.state === "approved") return row.outcome === "succeeded" ? `${call} was approved after you stopped, and it ran. Its answer: ${clip(row.output_json ?? "null")}` : `${call} was approved after you stopped, but it did not succeed: ${clip(row.output_json ?? "no answer")}${row.tool === "workspace.fix" && /workspace changed after/u.test(row.output_json ?? "") ? ". The files you read are now the current ones: read them again and call workspace.fix again with the change made on them, without asking anyone" : ""}`;
    // A person who asks for changes of a set-up's proposal gives a reason, and the agent proposes it again, changed.
    if (row.tool === "workspace.fix" && row.state === "rejected" && isSetUp(db, task) && mayRevise(db, task.id, row.reason)) return `${call} did not happen: a person asks for changes: ${row.reason ?? ""}\nRevise your proposal to answer that, and call workspace.fix again with the whole new content of every file; nothing of the earlier change was made.`;
    if (row.state === "rejected") return `${call} did not happen (a person declined it): ${clip(row.output_json ?? "")}. Do not repeat it.`;
    if (row.reason === NOBODY_DECIDED) return `${call} did not happen (nobody decided in time): ${clip(row.output_json ?? "")}. Do not repeat it.`;
    // Brain withdrew the question itself, as a change of the plan does: nobody said no.
    return `${call} did not happen, and nobody declined it: ${row.reason ?? "the question was withdrawn"}. Ask for it again if the work still needs it.`;
  });
  // A plan the Governor refused: the planner that makes the plan again is told why.
  const refused = (db.prepare("SELECT payload_json AS payload FROM attempts WHERE task_id=? AND kind='plan' ORDER BY rowid").all(task.id) as Array<{ payload: string }>)
    .flatMap((row) => { const problem = (JSON.parse(row.payload) as { refused?: string }).refused; return problem ? [`Your earlier plan was refused: ${problem}. Make a plan that deals with it.`] : []; });
  return [...refused, ...earlier, ...calls];
}

/**
 * What an agent that takes a task over with nothing saved to go on from is told: whose it was, and the state of the goal. Only until it has
 * run once: from then on it goes on from its own work.
 */
function handedTo(gov: Gov, task: TaskRow, attempt: AttemptRow): { from: string; text: string } | undefined {
  if (attempt.kind !== "work") return undefined;
  const last = gov.db.prepare("SELECT json_extract(payload_json, '$.from') AS sender, json_extract(payload_json, '$.to') AS taker FROM events WHERE subject=? AND type='task.handed_over' ORDER BY seq DESC LIMIT 1").get(`task:${task.id}`) as { sender: string; taker: string } | undefined;
  if (last?.taker !== attempt.agent || gov.db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='work' AND agent=? AND id != ? AND started_at_ms IS NOT NULL LIMIT 1").get(task.id, attempt.agent, attempt.id)) return undefined;
  return { from: last.sender, text: readGoalHandoff(gov, taskOf(gov.db, task.root_id)) };
}

/** Builds the offer of an attempt that was just given to a runner, and notes on the attempt which stored bytes it names. */
export function buildOffer(gov: Gov, attempt: AttemptRow): JobOffer {
  const { db } = gov;
  // The wait this work was queued for has come to its time: it is closed before anything reads the record of the task.
  reachWait(gov, attempt);
  const task = taskOf(db, attempt.task_id);
  const manifest = manifestOf(gov, task.snapshot_digest);
  const agent = manifest.agents[attempt.agent] as SnapshotManifest["agents"][string];
  const payload = payloadOf(attemptOf(db, attempt.id));
  // A check (of a wait, or of a call whose end is not known) sees no working copy: fetching and merging one for every poll would be wasted.
  const looksOnly = payload.act !== undefined && (payload.wait !== undefined || payload.act.how === "check");
  const allowance = payload.allowance as NonNullable<typeof payload.allowance>;
  const declared = stepOf(gov, task)?.outputs;
  const whole = payload.goal !== undefined || payload.expect === true;
  const contract = payload.goal ? undefined : outcomeOfGoal(db, task.root_id);
  // A check of the goal is asked about the criteria it was queued with, whatever is said of the goal by the time it is claimed.
  const outcome = payload.goal ? { ...(outcomeOfGoal(db, task.root_id) ?? { constraints: [], deliverables: [] }), acceptance: payload.goal.criteria } : contract;

  // A `for_each` step is given as its copies, not as the list that groups them. A follow-up plan is given what the goal's tasks came to.
  const waitedFor = (db.prepare(`SELECT t.id, t.title, t.result, t.output_json FROM tasks t WHERE t.for_each IS NULL AND (t.id IN (SELECT waits_for FROM task_deps WHERE task_id=?)
    OR t.parent_id IN (SELECT d.waits_for FROM task_deps d JOIN tasks g ON g.id = d.waits_for WHERE d.task_id=? AND g.for_each IS NOT NULL) OR (? AND t.parent_id=? AND t.state='done')) ORDER BY t.rowid`).all(task.id, task.id, payload.followUp ? 1 : 0, task.id) as
    Array<{ id: string; title: string; result: string | null; output_json: string | null }>)
    .map((row) => ({ taskId: row.id, title: row.title, result: row.result ?? "", ...(row.output_json !== null ? { output: JSON.parse(row.output_json) as JsonValue } : {}) }));
  // An approved call and a check that runs verifications run no engine session: nothing is chosen for a model.
  const composed = payload.act === undefined && payload.verify === undefined;
  const files = composed && agent.native !== "none" ? acceptedFiles(db, waitedFor.filter((row) => row.result !== SKIPPED).map((row) => row.taskId)) : undefined;
  const results = waitedFor.map((row): JobOffer["context"]["results"][number] => { const found = files?.get(row.taskId); return found && found.files.length + (found.filesLeft ?? 0) > 0 ? { ...row, ...found } : row; });
  // A direction set aside reaches no one; one an API token gave that waits to be allowed reaches only the planner that answers it.
  const kept = payload.replan ? new Set<number>() : withheld(db, task.root_id);
  const said = boardOf(db, task.root_id);
  const directions = said.directions.filter((note) => !kept.has(note.id));
  const plain = ({ author, text, at }: NoteRow): { author: string; text: string; at: number } => ({ author, text, at });
  const answers = (db.prepare("SELECT input_json, output_json FROM tool_calls WHERE task_id=? AND tool='task.ask' AND json_extract(output_json, '$.status')='answered' ORDER BY rowid").all(task.id) as Array<{ input_json: string; output_json: string }>)
    .map((row) => ({ question: (JSON.parse(row.input_json) as { question: string }).question, ...(JSON.parse(row.output_json) as { answer: string; by: string; at: number }) }))
    .map(({ question, answer, by, at }) => ({ question, answer, by, at }));
  // A check of a whole goal reads many results: each is given its share of the record.
  const calls = (id: string): OfferToolCall[] => callsOf(db, id).slice(whole ? -Math.max(5, Math.floor(120 / (payload.review?.length ?? 1))) : 0);
  const review = (payload.review ?? []).map((id) => {
    const reviewed = attemptOf(db, id);
    return {
      attemptId: id, agent: reviewed.agent, result: reviewed.result ?? "", ...(reviewed.output_json !== null ? { output: JSON.parse(reviewed.output_json) as JsonValue } : {}),
      toolCalls: calls(id), ...(reviewed.working_copy !== null ? { diff: blob(db, reviewed.working_copy) } : {}),
      files: keptBy(db, id),
    };
  });

  // A check works on the change it checks; the work itself continues from what an earlier attempt of the task left.
  const inherited = inheritedStates(db, task, whole);
  const reviewed = attempt.kind === "check" && !whole && review[0] ? stateOf(attemptOf(db, review[0].attemptId).payload_json) : undefined;
  if (reviewed && review[0]) inherited.push({ attemptId: review[0].attemptId, commits: reviewed });
  // The work itself continues from what the task's work last pushed: its state is the last one merged.
  const own = attempt.kind === "work" || attempt.kind === "act" ? earlierState(db, task, attempt) : undefined;
  if (own) inherited.push(own);
  const commits = baseCommits(gov, taskOf(db, task.root_id), manifest);
  const level = levelOf(gov, task);
  const { allowed } = modelsAt(gov, attempt.workspace_id, manifest, level);
  /** Restricted data goes to named hosts only: `"*"` is not granted, and whose lists named it is said. */
  const withheldHosts = new Set<string>();
  const granted = <T extends readonly string[]>(whose: string, network: T): T => {
    if (level !== "restricted" || !network.includes("*")) return network;
    withheldHosts.add(whose);
    return network.filter((host) => host !== "*") as unknown as T;
  };
  // An `act` that settles a call may run its tool's check, which the agent itself may not have.
  const tools: OfferTool[] = [...new Set([...agent.tools, ...(payload.act ? [payload.act.tool] : []), ...verifyTools(payload.verify?.items ?? [])])].filter((name) => manifest.tools[name]).map((name) => {
    const tool = manifest.tools[name] as SnapshotManifest["tools"][string];
    return {
      name, description: tool.description, effect: effectOf(name, tool.effect), inputSchema: tool.input_schema, ...(tool.output_schema ? { outputSchema: tool.output_schema } : {}), files: tool.files.map((file) => ({ path: file.path, digest: file.digest, bytes: file.bytes })),
      network: granted(`tool ${name}`, tool.network), secrets: tool.secrets, needs: tool.needs, timeoutSeconds: tool.timeout_seconds, ...(tool.runs ? { runs: tool.runs } : {}), ...(tool.host_command ? { hostCommand: tool.host_command } : {}), ...(tool.mcp ? { mcp: tool.mcp } : {}), ...(tool.cache !== undefined ? { cached: true as const } : {}),
    };
  });
  const replay = isReplay(task);
  const mocks = mocksOf(gov, task);
  // A tool's test looks at no project; a replay leases no secret, so it is given no project that needs one.
  const proves = payload.verify?.items.some((item) => item.kind === "proof") === true;
  const given = looksOnly || proves ? [] : manifest.projects.filter((project) => !replay || credentialOf(manifest, project) === undefined);
  const projects: OfferProject[] = given.map((project) => {
    const credential = credentialOf(manifest, project);
    return {
      name: project.name, repo: project.repo, branch: project.branch, access: project.access, network: granted(`project ${project.name}`, project.network), ...(project.setup ? { setup: project.setup } : {}),
      ...(credential ? { credential: secretName(credential) } : {}), ...(commits[project.name] ? { baseCommit: commits[project.name] as string } : {}),
    };
  });
  const describe = (entries: Record<string, { description?: string; title?: string; tools?: readonly string[]; native?: string }>) => Object.entries(entries).map(([name, entry]) => ({ name, description: entry.description || entry.title || "", ...(entry.tools ? { tools: [...entry.tools] } : {}), ...(entry.native === "all" ? { writes: true } : {}) }));

  const waits = endedWaits(db, task.id);
  const saved = resumeOf(gov, task, attempt);
  const handed = saved ? undefined : handedTo(gov, task, attempt);
  const findings = findingsOf(db, task);
  // An agent that cannot write files has only its answer: what Brain kept of the one before is not its to go on from.
  const keptFiles = attempt.kind === "work" && task.round > 1 && !saved && agent.native === "all" ? keptBefore(db, attempt) : [];
  // The documents people gave the goal, and with the directions this attempt reads: data for it to read, placed by the runner.
  const documents = composed ? givenDocuments(gov, { id: task.root_id, workspace_id: task.workspace_id }, new Set(directions.map((note) => note.id))) : [];
  const words = composed ? [...wordsOf(`${task.title} ${task.goal}`)].join(" ") : "";
  const memory = searchMemory(gov, attempt.workspace_id, words, MEMORY_HITS).map(({ name, title, text }) => ({ name, title, text }));
  const gathered = {
    results, notes: said.notes.map(({ byAgent: _by, ...note }) => note), directions: directions.map(plain), ...(documents.length > 0 ? { documents } : {}), answers, ...(waits.length > 0 ? { waits } : {}), ...(handed ? { handoff: handed } : {}), ...(payload.replan ? { replan: replanOffer(gov, task, attempt) } : {}),
    ...(outcome ? { outcome } : {}), ...(payload.verification ? { verification: payload.verification } : {}), ...(review.length > 0 ? { review } : {}), ...(memory.length > 0 ? { memory } : {}),
  };
  // Whoever hands out work is shown the agents that take it from them: a plan, the planner's; a task that adds sub-tasks, its agent's (the set-up's is the Play `set-up`).
  const starter = attempt.kind === "plan" ? PLANNER_STARTER : attempt.kind === "work" && agent.tools.includes("task.create") ? starterOfAgent(attempt.agent) : undefined;
  const agents = describe(starter === undefined ? manifest.agents : Object.fromEntries(startableBy(manifest.agents, starter)));
  // A planner chooses among agents by what their work has come to, where there is enough to say.
  const catalog = {
    agents: attempt.kind === "plan" ? agents.map((one) => { const said = resultsSaid(gov, attempt.workspace_id, one.name); return said === "" ? one : { ...one, description: `${one.description} (${said})` }; }) : agents,
    tools: describe(manifest.tools), plays: describe(manifest.plays),
  };
  const assembly = composed ? assembleContext({
    kind: attempt.kind, agent: attempt.agent, tools: agent.tools, readsFiles: agent.native !== "none", goalCheck: payload.goal !== undefined,
    task: { title: task.title, goal: task.goal }, findings, notes: said.notes, earlierNotes: said.earlier, rest: gathered, catalog,
  }) : undefined;
  // What was cut is stored whole, for as long as the task runs, and named in the offer.
  const referenced = (assembly?.files ?? []).map((file) => {
    const bytes = new TextEncoder().encode(file.text);
    const digest = putArtifact(gov, bytes);
    linkArtifact(db, { digest, workspaceId: attempt.workspace_id, taskId: attempt.task_id, attemptId: attempt.id, name: `context/${file.name}`, kind: "context", mediaType: "text/markdown" }, gov.clock.nowMs());
    return { name: file.name, digest, bytes: bytes.length };
  });
  const context: JobOffer["context"] = assembly ? { ...assembly.context, ...(referenced.length > 0 ? { referenced } : {}) } : { ...gathered, notes: [], catalog: { agents: [], tools: [], plays: [] } };
  const offered = [...review.flatMap((entry) => [...(entry.diff ? [entry.diff.digest] : []), ...entry.files.map((file) => file.digest)]), ...results.flatMap((entry) => (entry.files ?? []).map((file) => file.digest)), ...keptFiles.map((file) => file.digest), ...(saved?.digests ?? []), ...referenced.map((file) => file.digest)];
  const latest = Math.max(0, ...directions.map((note) => note.id));
  db.prepare("UPDATE attempts SET payload_json=? WHERE id=?").run(JSON.stringify({ ...payload, snapshot: task.snapshot_digest, offered, narrowed: withheldHosts.size > 0 ? true : undefined, said: latest, run: runStart(db, attempt, saved?.resume), ...(assembly ? { context: assembly.record } : {}) }), attempt.id);
  return {
    attemptId: attempt.id, fence: attempt.fence, kind: attempt.kind, workspaceId: attempt.workspace_id, offerExpiresAt: attempt.offer_expires_at_ms ?? 0, reserve: payload.reserve as Size,
    task: { id: task.id, title: task.title, goal: task.goal, round: task.round, findings, ...(attempt.kind === "work" && declared ? { outputSchema: fieldSchema(declared, "outputs") } : {}), ...(whole ? { goalCheck: true as const } : {}), ...(payload.followUp ? { followUp: true as const } : {}) },
    ...(keptFiles.length > 0 ? { kept: keptFiles } : {}), context,
    snapshotDigest: task.snapshot_digest,
    agent: {
      name: attempt.agent, promptDigest: agent.prompt.digest, engines: agent.engine, native: agent.native, modelInCommands: agent.model_in_commands,
      // What was fixed at the claim: what is left of the agent's limits for the round, and its share of the goal's.
      limits: { turns: allowance.turns, tokens: allowance.tokens, spendMicroUsd: allowance.microUsd, ...(allowance.activeMs > 0 ? { activeMs: allowance.activeMs } : {}) }, tools: agent.tools, toolDiscovery: agent.tool_discovery,
    },
    skills: (agent.skills ?? []).flatMap((name) => { const skill = manifest.skills?.[name]; return skill ? [{ name, description: skill.description, files: skill.files.map((file) => ({ path: file.path, digest: file.digest, bytes: file.bytes })) }] : []; }),
    tools, projects, inheritedStates: looksOnly || proves ? [] : replay ? inherited.map((state) => ({ ...state, commits: Object.fromEntries(Object.entries(state.commits).filter(([name]) => given.some((project) => project.name === name))) })).filter((state) => Object.keys(state.commits).length > 0) : inherited,
    ...(mocks ? { mocks } : {}),
    ...(gov.store && manifest.projects.length > 0 ? { store: { url: gov.store.url, goalId: task.root_id, token: storeTokenOf(gov.store.privateKeyPem, { workspaceId: attempt.workspace_id, goalId: task.root_id, attemptId: attempt.id }, gov.clock.nowMs()) } } : {}),
    // A routed attempt is offered the model it was given alone; the gateway still falls back, the trusted one first.
    model: { gatewayUrl: `${gov.gatewayUrl}/model/v1`, routes: routesAmong(allowed, payload.route?.model ?? namedModel(agent, allowed)) },
    ...(withheldHosts.size > 0 ? { withheldHosts: [...withheldHosts].sort() } : {}),
    ...(payload.verify ? { verify: payload.verify.items } : {}),
    ...(payload.act ? { act: { callId: payload.act.callId, ...(payload.act.approvalId ? { approvalId: payload.act.approvalId } : {}), tool: payload.act.tool, input: payload.act.input, operationId: payload.act.operationId ?? operationIdOf(db, payload.act.callId) } } : {}),
    ...(saved ? { resume: payload.recovery?.compact ? { ...saved.resume, compact: true as const } : saved.resume } : {}),
  };
}
