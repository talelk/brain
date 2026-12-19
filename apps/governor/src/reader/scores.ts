import type { Db } from "../db";
import { NOISE, REAL_WORK, COST } from "../sql";

/**
 * What scorecards are worked out from (workspace/scores.ts): the tasks and the heals of the last days, of every workspace. It reads that
 * much history, so the reading worker does it.
 */

const ENDED = "('done','failed','stopped')";
const WAIVED = (task: string, round: string): string =>
  `EXISTS (SELECT 1 FROM events e JOIN checks w ON w.id = json_extract(e.payload_json, '$.checkId') AND w.round = ${round} WHERE e.subject = 'task:' || ${task} AND e.type = 'task.waived')`;
/** Whether a task waits for a person after a check of it failed: a release whose work stops there must not look as if it did none. */
const STUCK = (task: string): string =>
  `(${task}.state = 'needs_you' AND json_extract(${task}.needs_json, '$.kind') IN ('check','checkpoint') AND EXISTS (SELECT 1 FROM checks f WHERE f.task_id = ${task}.id AND f.pass = 0))`;
/** What a person did on one task: decisions on its calls, and what they said or changed of it; with `retries`, bringing it back too. */
const PERSON = (task: string, retries: boolean): string => `((SELECT COUNT(*) FROM approvals p WHERE p.task_id = ${task} AND p.standing = 0 AND p.decided_by IS NOT NULL AND p.decided_by != 'rule')
  + (SELECT COUNT(*) FROM events e WHERE e.subject = 'task:' || ${task} AND e.actor_kind IN ('person','token') AND (e.type IN ('task.checked','task.answered','task.instructed','task.edited','task.handed_over','task.budget_raised','task.woken')${retries ? ` OR (e.type IN ('task.waiting','task.running') AND json_extract(e.payload_json, '$.from') IN ('failed','stopped'))` : ""})))`;

/** One task group per snapshot, agent and goal, of one workspace's real work since a moment. Reached along `tasks_workspace_created`. */
export const workSql = (): string => `SELECT t.snapshot_digest AS snapshot, t.agent, t.root_id AS root,
    SUM(t.state NOT IN ${ENDED}) AS open,
    SUM(t.state = 'failed') AS failed,
    SUM(${STUCK("t")}) AS stuck,
    SUM(NOT (t.state = 'done' AND COALESCE((SELECT c.pass FROM checks c WHERE c.task_id = t.id AND c.round = t.round ORDER BY c.id DESC LIMIT 1), 0) = 1 AND NOT ${WAIVED("t.id", "t.round")})) AS unproven,
    SUM(EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.pass = 0)) AS reworked,
    SUM((SELECT COALESCE(SUM(${COST}), 0) FROM usage u WHERE u.task_id = t.id)) AS micro,
    SUM((SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) FROM usage u WHERE u.task_id = t.id)) AS tokens,
    SUM((SELECT COALESCE(SUM(a.finished_at_ms - a.started_at_ms), 0) FROM attempts a WHERE a.task_id = t.id)) AS ms,
    SUM((SELECT COUNT(*) FROM tool_calls c WHERE c.task_id = t.id AND c.tool NOT IN (${[...NOISE].map((tool) => `'${tool}'`).join(",")}))
      + (SELECT COALESCE(SUM(json_extract(a.payload_json, '$.native')), 0) FROM attempts a WHERE a.task_id = t.id)) AS calls,
    SUM(CASE WHEN t.id = t.root_id THEN 0 ELSE ${PERSON("t.id", false)} END) AS asked,
    ${PERSON("t.root_id", true)} AS rootAsked,
    (SELECT ${WAIVED("r.id", "r.round")} FROM tasks r WHERE r.id = t.root_id) AS rootWaived,
    (SELECT ${STUCK("r")} FROM tasks r WHERE r.id = t.root_id) AS rootStuck
  FROM tasks t INDEXED BY tasks_workspace_created
  WHERE t.workspace_id = ? AND t.created_at_ms >= ? AND t.agent IS NOT NULL AND ${REAL_WORK("t.created_by")}
    AND (SELECT r.created_by NOT GLOB 'heal:*' AND r.created_by NOT GLOB 'learn:*' FROM tasks r WHERE r.id = t.root_id)
    AND EXISTS (SELECT 1 FROM attempts a WHERE a.task_id = t.id AND a.kind = 'work')
  GROUP BY t.snapshot_digest, t.agent, t.root_id`;
/** The goals started to look into a failed task, with the snapshot they were started on and the failed task's agent. */
export const healsSql = (): string => `SELECT h.snapshot_digest AS snapshot, x.agent FROM tasks h INDEXED BY tasks_created_by JOIN tasks x ON x.id = substr(h.created_by, 6)
  WHERE h.created_by >= 'heal:' AND h.created_by < 'heal;' AND h.parent_id IS NULL AND h.workspace_id = ? AND h.created_at_ms >= ? AND x.agent IS NOT NULL AND ${REAL_WORK("x.created_by")}`;

export interface WorkRow {
  readonly snapshot: string; readonly agent: string; readonly root: string; readonly open: number; readonly failed: number; readonly unproven: number; readonly reworked: number;
  readonly micro: number; readonly tokens: number; readonly ms: number; readonly calls: number; readonly asked: number; readonly rootAsked: number; readonly rootWaived: number | null;
  readonly stuck: number; readonly rootStuck: number | null;
}
/** The work and the heals of every workspace since a moment. */
export function packWork(db: Db, since: number): { readonly work: readonly WorkRow[]; readonly heals: ReadonlyArray<{ readonly snapshot: string; readonly agent: string }> } {
  const work = db.prepare(workSql());
  const heals = db.prepare(healsSql());
  const ids = (db.prepare("SELECT id FROM workspaces ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
  return { work: ids.flatMap((id) => work.all(id, since) as WorkRow[]), heals: ids.flatMap((id) => heals.all(id, since) as Array<{ snapshot: string; agent: string }>) };
}
