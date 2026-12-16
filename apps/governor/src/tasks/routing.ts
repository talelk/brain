import type { AttemptRoute, SnapshotManifest } from "@brain/contracts";
import type { ClearedModel } from "../attempts/cleared";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { costWords } from "../trust/usage";
import { activeManifest } from "../workspace/store";
import { chooseModel, explores, kindOf, measuresOf, runsOf, type Run } from "./stats";
import { sampledOutOf } from "./sample";
import { isReplay, payloadOf, taskOf, type AttemptRow, type TaskRow } from "./store";

/**
 * Which model an attempt of an agent with `[routing]` is given (docs/model.md, "Choosing a model by results"). Data clearance filters first:
 * only models that may be sent what the goal holds are candidates, and only those of the trusted model's API, so that routing never changes
 * the engine. Only work is routed; plans, checks and judgements go to the trusted model.
 */
type Agent = SnapshotManifest["agents"][string];

/** How long what was read of an agent's results is used before it is read again. */
const KEPT_MS = 10 * 60_000;
type Kept = Map<string, { readonly at: number; readonly runs: readonly Run[] }>;
const kept = new WeakMap<Gov, Kept>();
const KEPT_AGENTS = 256;
/** The reads under way beside the Governor. */
const reading = new WeakMap<Gov, Set<Promise<void>>>();
/** The longest a claim waits for a read under way: a plan then goes without the figures. */
const READ_WAIT_MS = 2000;

const keyOf = (workspaceId: string, agent: string): string => `${workspaceId} ${agent}`;
const keptOf = (gov: Gov): Kept => kept.get(gov) ?? kept.set(gov, new Map()).get(gov)!;
const fresh = (gov: Gov, key: string, now: number): boolean => {
  const found = keptOf(gov).get(key);
  return found !== undefined && now - found.at < KEPT_MS && now >= found.at;
};
function keep(gov: Gov, key: string, at: number, runs: readonly Run[]): void {
  const cache = keptOf(gov);
  if (!cache.has(key) && cache.size >= KEPT_AGENTS) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at, runs });
}

/** What came of an agent's tasks, read at most once every ten minutes. */
function resultsOf(gov: Gov, workspaceId: string, agent: string): readonly Run[] {
  const key = keyOf(workspaceId, agent);
  const now = gov.clock.nowMs();
  if (!fresh(gov, key, now)) keep(gov, key, now, runsOf(gov.db, workspaceId, agent, now));
  return keptOf(gov).get(key)!.runs;
}

/**
 * Reads, beside the Governor, what the catalogue of a plan that was just queued will say of the workspace's agents, so that the claim that
 * gives the plan away reads no history of any of them.
 */
export function readAhead(gov: Gov, workspaceId: string): void {
  const under = reading.get(gov) ?? reading.set(gov, new Set()).get(gov)!;
  // After the transaction that queued the plan: the reading thread sees what is written.
  const one: Promise<void> = new Promise((done) => setImmediate(done)).then(async () => {
    if (!gov.db.open) return;
    const now = gov.clock.nowMs();
    const agents = Object.keys(activeManifest(gov, workspaceId).agents).filter((agent) => !fresh(gov, keyOf(workspaceId, agent), now));
    if (agents.length === 0) return;
    const read = await gov.reader.run("agentRuns", { workspaceId, agents });
    for (const [at, agent] of agents.entries()) keep(gov, keyOf(workspaceId, agent), now, read[at]!);
  }).catch((error: unknown) => { if (gov.db.open) log("warn", "routing.read_failed", errorFields(error)); }).finally(() => { under.delete(one); });
  under.add(one);
}

/** What a claim waits for before it composes anything; nothing when no read is under way. */
export function readingAhead(gov: Gov): Promise<unknown> | undefined {
  const under = reading.get(gov);
  if (!under?.size) return undefined;
  return Promise.race([Promise.all(under), new Promise((done) => setTimeout(done, READ_WAIT_MS).unref())]);
}

/** The models of an agent's `[routing]` that may be used, cheapest first: those allowed, of the API of the last allowed one. Empty without routing. */
export function candidatesFor(agent: Agent, allowed: readonly ClearedModel[]): string[] {
  const listed = (agent.routing?.models ?? []).flatMap((name) => allowed.find((model) => model.name === name) ?? []);
  const trusted = listed.at(-1);
  return trusted ? listed.filter((model) => model.provider === trusted.provider).map((model) => model.name) : [];
}

/** The model an agent is taken to name: the trusted one of its route, else its `model`. */
export const namedModel = (agent: Agent, allowed: readonly ClearedModel[]): string | undefined => candidatesFor(agent, allowed).at(-1) ?? agent.model;

/**
 * The route of an earlier run of the same work, which a run that goes on keeps, so that a session is not moved between models: the latest work
 * attempt of the task, round and candidate that did not fail, or was only lost to the infrastructure.
 */
const earlierRoute = (db: Db, task: Pick<TaskRow, "id">, attempt: AttemptRow): AttemptRoute | undefined => {
  const row = db.prepare("SELECT json_extract(payload_json, '$.route') AS route FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND round=? AND agent=? AND id != ? AND (state != 'failed' OR COALESCE(json_extract(failure_json, '$.infrastructure'), 0)) AND json_type(payload_json, '$.route') IS NOT NULL ORDER BY rowid DESC LIMIT 1")
    .get(task.id, attempt.candidate, attempt.round, attempt.agent, attempt.id) as { route: string } | undefined;
  return row ? (JSON.parse(row.route) as AttemptRoute) : undefined;
};

/** The route of a work attempt, chosen when it is first given to a runner and kept from then on; undefined when nothing is routed. */
export function routeOf(gov: Gov, taskId: string, attempt: AttemptRow, manifest: SnapshotManifest, allowed: readonly ClearedModel[]): AttemptRoute | undefined {
  const agent = manifest.agents[attempt.agent];
  if (attempt.kind !== "work" || !agent?.routing) return undefined;
  const candidates = candidatesFor(agent, allowed);
  if (candidates.length === 0) return undefined;
  const { db } = gov;
  const task = taskOf(db, taskId);
  const failed = db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND state='failed' AND NOT COALESCE(json_extract(failure_json, '$.infrastructure'), 0) LIMIT 1").get(task.id, attempt.candidate) !== undefined;
  // Chosen for this attempt before (it is offered again), or, where nothing of the work failed, for the run it goes on from; and still allowed.
  const before = payloadOf(attempt).route ?? (failed ? undefined : earlierRoute(db, task, attempt));
  if (before && candidates.includes(before.model)) return before;
  // A round a change of the plan started is no reason: no check found anything wrong with what the model did.
  const escalate = failed || db.prepare("SELECT 1 FROM checks WHERE task_id=? AND pass=0 LIMIT 1").get(task.id) !== undefined;
  const root = taskOf(db, task.root_id);
  return chooseModel({
    candidates, runs: resultsOf(gov, task.workspace_id, attempt.agent), kind: kindOf(root, task.step_id),
    minSamples: agent.routing.min_samples, minAcceptance: agent.routing.min_acceptance, escalate,
    // Only work somebody checks may try a model: unchecked work would teach nothing. A replay is to show what the files do, every time.
    explore: !escalate && task.review_by !== null && !isReplay(task) && sampledOutOf(gov, task) === undefined && explores(task.id),
  });
}

/** What a planner reads of an agent's results, in its catalogue, as last read; empty for an agent with too few judged results to say. */
export function resultsSaid(gov: Gov, workspaceId: string, agent: string): string {
  // Each task once: a result another model made good counts for the agent as it came out the first time.
  const measures = measuresOf((keptOf(gov).get(keyOf(workspaceId, agent))?.runs ?? []).filter((run) => run.first));
  if (measures.samples < 3) return "";
  const cost = measures.medianMicroUsd === null ? "" : `, median ${costWords(measures.medianMicroUsd)}`;
  return `accepted first time ${measures.accepted} of ${measures.samples}${cost}`;
}
