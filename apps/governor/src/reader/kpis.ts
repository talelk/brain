import { OPTIMIZE_PLAY, SET_UP_PLAY, type ApprovalSubject, type Kpi, type ProofSummary, type TaskNeed } from "@brain/contracts";
import type { Db } from "../db";
import { COST, REAL_WORK } from "../sql";
import { isUnplanned, kpisOf, type GoalFacts, type TrialFacts, type WindowFacts } from "../tasks/kpi";

/**
 * The facts the outcome measures are worked out from (tasks/kpi.ts), read from the rows that already exist: the root tasks that ended in a
 * window, with what their tasks, runs, checks and audit events say of them. Every read starts from those roots and goes along an index
 * (`tasks_workspace_finished`, `tasks_root`, `attempts_task`, `events_subject`, `checks_task`), so it costs by what ended in the window.
 */
const DAY_MS = 86_400_000;
/** How long before a window a proposal that was decided in it may have been made. */
const WAITED_MS = 90 * DAY_MS;
/** The fewest starts that make a kind of work one that recurs. */
const RECURS = 3;
/** What names the goals Brain makes for its own upkeep, by what started them. */
const UPKEEP_BY = ["heal:", "learn:", "revert:"];
const UPKEEP_PLAYS = [SET_UP_PLAY, OPTIMIZE_PLAY];
/** The Play, tool or skill a file belongs to, of the workspace or of a pack: the part of its path that names it; none for any other file. */
function capabilityOf(path: string): string | undefined {
  const parts = path.split("/");
  const at = parts[0] === "packs" ? 2 : 0;
  return ["plays", "tools", "skills"].includes(parts[at] ?? "") && parts[at + 1] ? parts.slice(0, at + 2).join("/") : undefined;
}

const marks = (values: readonly unknown[]): string => values.map(() => "?").join(",");
const all = <T>(db: Db, sql: string, ...values: unknown[]): T[] => db.prepare(sql).all(...values) as T[];

interface Root { readonly id: string; readonly workspace: string; readonly state: GoalFacts["state"]; readonly createdBy: string; readonly play: string | null; readonly run: string | null }
type Facts = { -readonly [key in keyof GoalFacts]: GoalFacts[key] };

/** What each root that ended came to, by its id: of its tasks, runs, checks and events. */
function goalsOf(db: Db, roots: readonly Root[]): Facts[] {
  const found = new Map<string, Facts>(roots.map((root) => [root.id, {
    kind: UPKEEP_BY.some((prefix) => root.createdBy.startsWith(prefix)) || UPKEEP_PLAYS.includes(root.play ?? "") ? "upkeep" : "goal",
    withdrawn: false, state: root.state, verified: null, criteria: null, microUsd: 0, tokens: 0, wastedTokens: 0, unpriced: false, interrupted: false, unplanned: 0, planned: 0, sentBack: false, waitedMs: null, cpuHours: 0, gbHours: 0,
  }]));
  const ids = JSON.stringify(roots.map((root) => root.id));
  const of = (id: string): Facts => found.get(id) as Facts;

  // What was said of the goal as it ended: its latest proof, who stopped it, and whether a newer one made it useless.
  for (const row of all<{ id: string; proof: string | null; stopper: string | null; superseded: number }>(db, `SELECT g.value AS id,
      (SELECT e.payload_json FROM events e WHERE e.subject = 'task:' || g.value AND e.type = 'task.proved' ORDER BY e.seq DESC LIMIT 1) AS proof,
      (SELECT e.actor_kind FROM events e WHERE e.subject = 'task:' || g.value AND e.type = 'task.stopped' ORDER BY e.seq DESC LIMIT 1) AS stopper,
      EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || g.value AND e.type = 'task.superseded') AS superseded
    FROM json_each(?) g`, ids)) {
    const goal = of(row.id);
    goal.withdrawn = goal.state === "stopped" && (row.superseded === 1 || row.stopper === "person" || row.stopper === "token");
    const proof = row.proof === null ? undefined : JSON.parse(row.proof) as { verified?: boolean; criteria?: ProofSummary["criteria"]; calls?: ProofSummary["calls"]; waitedMs?: number };
    if (proof?.verified === undefined) continue;
    goal.waitedMs = proof.waitedMs ?? null;
    goal.verified = proof.verified && proof.calls === undefined;
    goal.criteria = proof.criteria ?? null;
  }

  // Its runs: what they computed, what the infrastructure lost, and what they held for how long.
  for (const row of all<{ id: string; state: string; infra: number | null; losses: number | null; lost: number | null; lostMs: number | null; startedAt: number | null; finishedAt: number | null; memory: number | null; cpu: number | null; tokens: number; micro: number }>(db,
    `SELECT t.root_id AS id, a.state, json_extract(a.failure_json, '$.infrastructure') AS infra, json_extract(a.payload_json, '$.recovery.losses') AS losses, json_extract(a.payload_json, '$.lost.tokens') AS lost,
      json_extract(a.payload_json, '$.lost.ms') AS lostMs, json_extract(a.payload_json, '$.run.startedAt') AS startedAt, a.finished_at_ms AS finishedAt,
      json_extract(a.payload_json, '$.reserve.memoryMb') AS memory, json_extract(a.payload_json, '$.reserve.cpuMillicores') AS cpu,
      COALESCE(u.input_tokens + u.output_tokens + u.cached_input_tokens, 0) AS tokens, COALESCE(${COST}, 0) AS micro
    FROM json_each(?) g CROSS JOIN tasks t ON t.root_id = g.value CROSS JOIN attempts a ON a.task_id = t.id LEFT JOIN usage u ON u.attempt_id = a.id`, ids)) {
    const goal = of(row.id);
    const failed = row.state === "failed" && row.infra === 1;
    const lost = row.lost ?? 0;
    // What a failed run had used is counted once, whether its report or the lost count holds more of it; a run that went on keeps both.
    goal.tokens += failed ? Math.max(row.tokens, lost) : row.tokens + lost;
    goal.wastedTokens += failed ? Math.max(row.tokens, lost) : lost;
    goal.microUsd += row.micro;
    goal.unpriced ||= row.tokens > 0 && row.micro === 0;
    goal.interrupted ||= failed || (row.losses ?? 0) > 0;
    const hours = ((row.lostMs ?? 0) + (row.startedAt === null || row.finishedAt === null ? 0 : Math.max(0, row.finishedAt - row.startedAt))) / 3_600_000;
    if (row.memory !== null && row.cpu !== null) { goal.cpuHours += (row.cpu / 1000) * hours; goal.gbHours += (row.memory / 1024) * hours; }
  }

  // What a person was asked: each time a task came to need one, once for each kind of need while it kept needing one.
  const needing = new Map<string, string>();
  for (const row of all<{ id: string; task: string; reviewer: string | null; judge: string | null; payload: string }>(db,
    `SELECT t.root_id AS id, t.id AS task, t.review_by AS reviewer, t.judge, e.payload_json AS payload
    FROM json_each(?) g CROSS JOIN tasks t ON t.root_id = g.value CROSS JOIN events e ON e.subject = 'task:' || t.id AND e.type = 'task.needs_you' ORDER BY t.id, e.seq`, ids)) {
    const { from, need } = JSON.parse(row.payload) as { from: string; need?: TaskNeed };
    if (!need) continue;
    const again = from === "needs_you" && needing.get(row.task) === need.kind;
    needing.set(row.task, need.kind);
    if (again) continue;
    const unplanned = isUnplanned({
      kind: need.kind, reviewer: row.reviewer, judge: row.judge,
      ...(need.kind === "checkpoint" ? { reason: need.reason } : {}),
      ...(need.kind === "confirm-plan" ? { stalled: need.replan?.reason === "stalled" } : {}),
      ...(need.kind === "check" ? { found: need.findings !== "" || need.cause !== undefined } : {}),
    });
    of(row.id)[unplanned ? "unplanned" : "planned"] += 1;
  }

  for (const row of all<{ id: string }>(db, "SELECT DISTINCT t.root_id AS id FROM json_each(?) g CROSS JOIN tasks t ON t.root_id = g.value CROSS JOIN checks c ON c.task_id = t.id WHERE c.by_kind = 'person' AND c.pass = 0", ids)) of(row.id).sentBack = true;
  return [...found.values()];
}

/** The reusable capabilities a person accepted between `from` and `to`, each counted once. */
function capabilitiesOf(db: Db, ids: readonly string[], from: number, to: number): number {
  const memory = (db.prepare(`SELECT COUNT(DISTINCT workspace_id || '/' || name) AS n FROM memory_proposals WHERE workspace_id IN (${marks(ids)}) AND state = 'accepted' AND created_at_ms >= ? AND decided_at_ms >= ? AND decided_at_ms < ?`)
    .get(...ids, from - WAITED_MS, from, to) as { n: number }).n;
  const written = new Set<string>();
  for (const row of all<{ workspace: string; subject: string }>(db, `SELECT p.workspace_id AS workspace, p.subject_json AS subject FROM approvals p INDEXED BY approvals_workspace_state
      WHERE p.workspace_id IN (${marks(ids)}) AND p.state = 'approved' AND p.created_at_ms >= ? AND p.tool = 'workspace.fix' AND p.decided_at_ms >= ? AND p.decided_at_ms < ?
        AND EXISTS (SELECT 1 FROM tool_calls c WHERE c.approval_id = p.id AND c.outcome = 'succeeded')`, ...ids, from - WAITED_MS, from, to)) {
    const files = ((JSON.parse(row.subject) as ApprovalSubject).input as { files?: ReadonlyArray<{ path?: unknown }> }).files ?? [];
    for (const file of files) {
      const name = typeof file.path === "string" ? capabilityOf(file.path) : undefined;
      if (name) written.add(`${row.workspace}/${name}`);
    }
  }
  return memory + written.size;
}

/** The kinds of work (a Play whatever its inputs, else the same words) started three times or more between `from` and `to`. */
function patternsOf(db: Db, ids: readonly string[], from: number, to: number): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks INDEXED BY tasks_workspace_created WHERE workspace_id IN (${marks(ids)}) AND created_at_ms >= ? AND created_at_ms < ? AND parent_id IS NULL
      AND ${REAL_WORK("created_by")} AND ${UPKEEP_BY.map((prefix) => `created_by NOT GLOB '${prefix}*'`).join(" AND ")} AND COALESCE(play, '') NOT IN (${UPKEEP_PLAYS.map((play) => `'${play}'`).join(",")})
    GROUP BY workspace_id, COALESCE(play, ''), CASE WHEN play IS NULL THEN goal ELSE '' END HAVING COUNT(*) >= ${RECURS})`).get(...ids, from, to) as { n: number }).n;
}

/** What the root tasks of these workspaces that ended between `from` (included) and `to` came to. */
export function windowFacts(db: Db, workspaceIds: readonly string[], from: number, to: number): WindowFacts {
  const ids = workspaceIds.length === 0 ? ["-"] : workspaceIds;
  const roots = all<Root>(db, `SELECT id, workspace_id AS workspace, state, created_by AS createdBy, play, CASE WHEN created_by = 'eval:' || id THEN output_json END AS run
    FROM tasks INDEXED BY tasks_workspace_finished WHERE workspace_id IN (${marks(ids)}) AND finished_at_ms >= ? AND finished_at_ms < ? AND parent_id IS NULL AND state IN ('done', 'failed', 'stopped')`, ...ids, from, to);
  // The goal of an evaluation does no work; one that tried a proposal says in its output how both sides did.
  const trials = roots.flatMap((root): TrialFacts[] => { const compared = root.run === null ? undefined : (JSON.parse(root.run) as { compared?: TrialFacts }).compared; return compared ? [compared] : []; });
  return {
    goals: goalsOf(db, roots.filter((root) => !root.createdBy.startsWith("eval:"))),
    capabilities: capabilitiesOf(db, ids, from, to), patterns: patternsOf(db, ids, from, to), trials,
  };
}

/** The eleven measures of what ended from `since` on, beside those of what ended from `earlier` until then. */
export const computeKpis = (db: Db, workspaceIds: readonly string[], since: number, earlier: number): Kpi[] =>
  kpisOf(windowFacts(db, workspaceIds, since, Number.MAX_SAFE_INTEGER), windowFacts(db, workspaceIds, earlier, since));
