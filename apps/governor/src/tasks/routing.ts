import type { AttemptRoute, SnapshotManifest } from "@brain/contracts";
import type { ClearedModel } from "../attempts/cleared";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { chooseModel, explores, kindOf, measuresOf, runsOf, type Run } from "./stats";
import { isReplay, payloadOf, taskOf, type AttemptRow, type TaskRow } from "./store";

/**
 * Which model an attempt of an agent with `[routing]` is given (docs/model.md, "Choosing a model by results"). Data clearance filters first:
 * only models that may be sent what the goal holds are candidates, and only those of the trusted model's API, so that routing never changes
 * the engine. Only work is routed; plans, checks and judgements go to the trusted model.
 */
type Agent = SnapshotManifest["agents"][string];

/** How long what was read of an agent's results is used before it is read again. */
const KEPT_MS = 10 * 60_000;
const kept = new WeakMap<Gov, Map<string, { at: number; runs: readonly Run[] }>>();
const KEPT_AGENTS = 256;

/** What came of an agent's tasks, read at most once every ten minutes. */
function resultsOf(gov: Gov, workspaceId: string, agent: string): readonly Run[] {
  let cache = kept.get(gov);
  if (!cache) kept.set(gov, (cache = new Map()));
  const key = `${workspaceId} ${agent}`;
  const now = gov.clock.nowMs();
  const found = cache.get(key);
  if (found && now - found.at < KEPT_MS && now >= found.at) return found.runs;
  if (!found && cache.size >= KEPT_AGENTS) cache.delete(cache.keys().next().value as string);
  const runs = runsOf(gov.db, workspaceId, agent, now);
  cache.set(key, { at: now, runs });
  return runs;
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
  const escalate = task.round > 1 || failed;
  const root = taskOf(db, task.root_id);
  return chooseModel({
    candidates, runs: resultsOf(gov, task.workspace_id, attempt.agent), kind: kindOf(root, task.step_id),
    minSamples: agent.routing.min_samples, minAcceptance: agent.routing.min_acceptance, escalate,
    // Only work somebody checks may try a model: unchecked work would teach nothing. A replay is to show what the files do, every time.
    explore: !escalate && task.review_by !== null && !isReplay(task) && explores(task.id),
  });
}

/** What a planner reads of an agent's results, in its catalogue; empty for an agent with too few judged results to say. */
export function resultsSaid(gov: Gov, workspaceId: string, agent: string): string {
  const measures = measuresOf(resultsOf(gov, workspaceId, agent));
  if (measures.samples < 3) return "";
  const cost = measures.medianMicroUsd === null ? "" : `, median $${(measures.medianMicroUsd / 1_000_000).toFixed(2)}`;
  return `accepted first time ${measures.accepted} of ${measures.samples}${cost}`;
}
