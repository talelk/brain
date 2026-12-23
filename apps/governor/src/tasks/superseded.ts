import type { Actor, TaskNeed } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { activeManifest } from "../workspace/store";
import { HEAL } from "./heal";
import { needOf, taskOf, TERMINAL, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";

/**
 * A goal that waits for a person is closed when a newer identical one has a result (docs/model.md, "When a newer identical task made a
 * waiting one useless"). Closing is `stopped`, with a `task.superseded` event on every task it stops. Two goals are identical when their
 * roots have the same `kind_key` (tasks/store.ts), which a heal goal and a replay do not have. A goal is looked at when it changes, when a
 * newer identical one gets a result, and when it has waited long enough: nothing reads the history for it.
 */
export const HOUR_MS = 3_600_000;
const SUPERSEDABLE: ReadonlySet<TaskNeed["kind"]> = new Set(["check", "answer", "approval", "confirm-plan", "failed-subtask"]);
/** Whether the task `t` has a result: done, or waiting for a check. */
const resultOf = (t: string): string => `(${t}.state = 'done' OR (${t}.state = 'needs_you' AND json_extract(${t}.needs_json, '$.kind') = 'check'))`;

interface Match { readonly id: string; readonly rootId: string; readonly state: "done" | "check" }

/** The task of a newer identical goal that corresponds to `target` and has a result. Read along `tasks_kind_key` and `tasks_root`. */
export const NEWER_MATCH = `SELECT c.id, c.root_id AS rootId, c.state FROM tasks n INDEXED BY tasks_kind_key CROSS JOIN tasks c ON c.root_id = n.id
  WHERE n.workspace_id = @workspace AND n.kind_key = @kind AND n.rowid > (SELECT rowid FROM tasks WHERE id = @root) AND c.rowid > (SELECT rowid FROM tasks WHERE id = @target)
    AND (c.parent_id IS NULL) = @isRoot AND (@isRoot OR (c.title = @title AND c.agent IS @agent AND c.step_id IS @step AND c.item_index IS @item AND (c.step_id IS NOT NULL OR c.goal = @goal)))
    AND ${resultOf("c")}
  ORDER BY n.rowid, c.rowid LIMIT 1`;

function newerMatch(gov: Gov, root: TaskRow, target: TaskRow): Match | undefined {
  const found = gov.db.prepare(NEWER_MATCH).get({
    workspace: root.workspace_id, kind: root.kind_key, root: root.id, target: target.id, isRoot: target.parent_id === null ? 1 : 0,
    title: target.title, agent: target.agent, step: target.step_id, item: target.item_index, goal: target.goal,
  }) as { id: string; rootId: string; state: TaskRow["state"] } | undefined;
  return found ? { id: found.id, rootId: found.rootId, state: found.state === "done" ? "done" : "check" } : undefined;
}

/**
 * The goals of a workspace with a task that began to wait for a person after `from` and no later than `to`, and that a newer identical goal
 * with a result may close: one reading, which looks at each kind of goal once however many goals of it wait.
 */
export const CANDIDATES = `WITH old AS (SELECT r.id, r.kind_key AS key, r.rowid AS at
    FROM (SELECT DISTINCT root_id AS id FROM tasks WHERE workspace_id = @workspace AND state = 'needs_you' AND updated_at_ms > @from AND updated_at_ms <= @to) w
    CROSS JOIN tasks r ON r.id = w.id WHERE r.kind_key IS NOT NULL),
  kinds AS MATERIALIZED (SELECT key, MIN(at) AS oldest, json_group_array(json_array(id, at)) AS goals FROM old GROUP BY key),
  answered AS MATERIALIZED (SELECT goals, (SELECT n.rowid FROM tasks n INDEXED BY tasks_kind_key WHERE n.workspace_id = @workspace AND n.kind_key = k.key AND n.rowid > k.oldest
      AND EXISTS (SELECT 1 FROM tasks d WHERE d.root_id = n.id AND ${resultOf("d")}) ORDER BY n.rowid DESC LIMIT 1) AS newest FROM kinds k)
  SELECT j.value ->> 0 AS id FROM answered a, json_each(a.goals) j WHERE j.value ->> 1 < a.newest`;

export const supersededCandidates = (db: Db, workspaceId: string, from: number, to: number): string[] =>
  (db.prepare(CANDIDATES).all({ workspace: workspaceId, from, to }) as Array<{ id: string }>).map((row) => row.id);

/**
 * The older goals identical to one that has a result which are still open and have waited long enough: what that result may close. Read along
 * `tasks_kind_open`, which holds the goals that are not over alone.
 */
export const OLDER_WAITING = `SELECT r.id FROM tasks n CROSS JOIN tasks r INDEXED BY tasks_kind_open ON r.workspace_id = n.workspace_id AND r.kind_key = n.kind_key AND r.rowid < n.rowid
  WHERE n.id = @root AND n.kind_key IS NOT NULL AND r.state IN ('waiting','ready','running','needs_you')
    AND EXISTS (SELECT 1 FROM tasks d WHERE d.root_id = n.id AND ${resultOf("d")})
    AND EXISTS (SELECT 1 FROM tasks w WHERE w.root_id = r.id AND w.state = 'needs_you' AND w.updated_at_ms <= @to)`;

/** The hours a task of a workspace waits before a newer identical result closes its goal, as the workspace is now; 0 means never. */
export const supersededAfter = (gov: Gov, workspaceId: string): number => activeManifest(gov, workspaceId).cleanup.superseded_after_hours;

type Stop = (gov: Gov, task: TaskRow, actor: Actor) => number;

/** Closes one goal when every task of it that waits for a person has waited long enough and is answered by a newer identical goal. */
function closeOne(gov: Gov, rootId: string, hours: number, stopTask: Stop): boolean {
  const { db } = gov;
  const now = gov.clock.nowMs();
  const tree = db.prepare("SELECT * FROM tasks WHERE root_id=? ORDER BY +rowid").all(rootId) as TaskRow[];
  const root = tree.find((task) => task.id === rootId);
  const open = tree.filter((task) => !TERMINAL.includes(task.state));
  if (!root || root.kind_key === null || !open.some((task) => task.state === "needs_you")) return false;
  if (open.some((task) => task.agent !== null && (task.state === "ready" || task.state === "running"))) return false;
  if (db.prepare(`SELECT 1 FROM tasks t CROSS JOIN attempts a ON a.task_id = t.id WHERE t.root_id=? AND +a.state IN ${ACTIVE_ATTEMPT} LIMIT 1`).get(rootId)) return false;
  // Every task that waits for a person must be of a kind a newer identical result answers, waited long enough, and have that result.
  let reason: Match | undefined;
  let waited = Infinity;
  for (const task of open.filter((one) => one.state === "needs_you")) {
    const need = needOf(task);
    const target = need?.kind === "failed-subtask" ? tree.find((one) => one.id === need.taskId) : task;
    const found = need && SUPERSEDABLE.has(need.kind) && now - task.updated_at_ms >= hours * HOUR_MS && target ? newerMatch(gov, root, target) : undefined;
    if (!found) return false;
    reason ??= found;
    waited = Math.min(waited, now - task.updated_at_ms);
  }
  if (!reason) return false;
  const payload = { by: reason.id, byRoot: reason.rootId, byState: reason.state, hours: Math.floor(waited / HOUR_MS) };
  // The heal goals of the tree's tasks, failed ones included, end with it.
  const heals = db.prepare(`SELECT h.* FROM tasks c CROSS JOIN tasks h INDEXED BY tasks_created_by ON h.created_by = '${HEAL}' || c.id AND h.parent_id IS NULL
    WHERE c.root_id=? AND h.state NOT IN ('done','failed','stopped')`).all(rootId) as TaskRow[];
  for (const goal of [taskOf(db, rootId), ...heals]) {
    const stopping = db.prepare("SELECT id, title FROM tasks WHERE root_id=? AND state NOT IN ('done','failed','stopped') ORDER BY +rowid").all(goal.id) as Array<{ id: string; title: string }>;
    stopTask(gov, goal, SYSTEM);
    for (const task of stopping) append(db, { type: "task.superseded", workspaceId: root.workspace_id, subject: `task:${task.id}`, payload: { title: task.title, ...payload }, actor: SYSTEM });
  }
  return true;
}

/**
 * Looks at goals of one workspace after something of them changed: each of them, and for one that has a result the older identical goals
 * that wait. Closes those that are superseded and returns how many it closed.
 */
export function closeSuperseded(gov: Gov, workspaceId: string, goals: readonly string[], stopTask: Stop): number {
  const hours = supersededAfter(gov, workspaceId);
  if (hours === 0) return 0;
  const to = gov.clock.nowMs() - hours * HOUR_MS;
  const waiting = gov.db.prepare("SELECT DISTINCT t.root_id AS id FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value WHERE t.state='needs_you' AND t.updated_at_ms <= ?").all(JSON.stringify(goals), to) as Array<{ id: string }>;
  const older = gov.db.prepare(OLDER_WAITING);
  const found = [...waiting, ...goals.flatMap((root) => older.all({ root, to }) as Array<{ id: string }>)];
  let closed = 0;
  for (const id of new Set(found.map((row) => row.id))) if (closeOne(gov, id, hours, stopTask)) closed += 1;
  return closed;
}
