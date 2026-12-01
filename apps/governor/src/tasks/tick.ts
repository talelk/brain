import { durationMs, type SnapshotManifest } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { tx } from "../db";
import { log, errorFields } from "../log";
import { budgetRootOf, elapsedLimitOf, limitsOf } from "./budget";
import { DUE_CHECKPOINTS } from "./checkpoint";
import { settle } from "./orchestrator";
import { takeDue, type TaskRow } from "./store";
import { activeManifest } from "../workspace/store";
import { HOUR_MS, supersededAfter, supersededCandidates } from "./superseded";

/**
 * The orchestrator's timer (docs/architecture.md section 5). Every change settles its own goal, so the timer looks only at the goals that
 * something is due for without a change of their own: those marked since its last look, a checkpoint nobody answered in time, a limit that
 * can run out while attempts are under way, a goal that has now waited long enough to give way to a newer identical one, and what a new
 * snapshot of a workspace may let go. How much it reads grows with what is under way, never with what ended or waits for a person.
 */
interface Memory {
  /** The workspaces whose snapshot changed since the last tick: a limit may have been raised. */
  readonly activated: Set<string>;
  /** For each workspace, the moment up to which the goals that began to wait were looked at for a newer identical one. */
  readonly swept: Map<string, number>;
}
const memories = new WeakMap<Gov, Memory>();
function memoryOf(gov: Gov): Memory {
  let memory = memories.get(gov);
  if (!memory) memories.set(gov, (memory = { activated: new Set(), swept: new Map() }));
  return memory;
}

/** A workspace has a new active snapshot: the next tick looks at what it may change. */
export const noteActivated = (gov: Gov, workspaceId: string): void => void memoryOf(gov).activated.add(workspaceId);

/**
 * The goals with an attempt under way now, each as its own task, and whether a runner holds one: those offered or running, and those with a
 * queued attempt that is due. A goal whose attempts all wait for a later time is not read. Along `attempts_queue`.
 */
export const UNDER_WAY = `SELECT r.*, g.held FROM (SELECT t.root_id AS id, MAX(u.held) AS held FROM (
    SELECT task_id, 1 AS held FROM attempts WHERE state IN ('offered','running')
    UNION ALL SELECT task_id, 0 FROM attempts WHERE state = 'queued' AND available_at_ms <= ?) u
  CROSS JOIN tasks t ON t.id = u.task_id GROUP BY t.root_id) g CROSS JOIN tasks r ON r.id = g.id`;
/**
 * The goals of a workspace that have an attempt waiting for a later time and ask for nothing yet: the only ones whose elapsed time may run
 * out while they wait. Where the workspace's files limit no elapsed time (the third value is 0), only a goal of a Play, whose own budget
 * may, or one that counts for another goal's.
 */
export const PARKED = `SELECT DISTINCT r.* FROM attempts a CROSS JOIN tasks t ON t.id = a.task_id CROSS JOIN tasks r ON r.id = t.root_id
  WHERE a.state = 'queued' AND a.available_at_ms > ? AND a.workspace_id = ?
    AND (? > 0 OR r.play IS NOT NULL OR r.created_by GLOB 'heal:*' OR r.created_by GLOB 'learn:*' OR r.created_by GLOB 'eval:*')
    AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.root_id = r.id AND c.state = 'needs_you' AND json_extract(c.needs_json, '$.kind') = 'checkpoint')`;

/** The goals of a workspace that wait at a checkpoint, which a raised limit lets go. */
const AT_CHECKPOINT = "SELECT DISTINCT root_id AS id FROM tasks WHERE workspace_id=? AND state='needs_you' AND json_extract(needs_json, '$.kind')='checkpoint'";

/** The goals the timer is to look at now. */
function dueGoals(gov: Gov): Set<string> {
  const { db } = gov;
  const now = gov.clock.nowMs();
  const memory = memoryOf(gov);
  const due = new Set(takeDue(db));
  const add = (rows: ReadonlyArray<{ id: string }>): void => { for (const row of rows) due.add(row.id); };
  add(db.prepare(DUE_CHECKPOINTS).all(now) as Array<{ id: string }>);
  const manifests = new Map<string, SnapshotManifest>();
  const active = (workspaceId: string): SnapshotManifest => manifests.get(workspaceId) ?? (manifests.set(workspaceId, activeManifest(gov, workspaceId)).get(workspaceId) as SnapshotManifest);
  const underWay = db.prepare(UNDER_WAY).all(now) as Array<TaskRow & { held: number }>;
  const roots = new Map<string, TaskRow>(underWay.map((root) => [root.id, root]));
  /** Marks a goal whose limits ran out by themselves: money and tokens as a runner works, elapsed time whatever waits. */
  const limited = (root: TaskRow, held: boolean): void => {
    if (due.has(root.id)) return;
    try {
      const budget = budgetRootOf(db, root, roots);
      const files = active(budget.workspace_id);
      // A goal younger than its limit of time, with nothing running, has run out of nothing: what was added to it is read only past that.
      const elapsed = held ? 0 : elapsedLimitOf(gov, budget, files);
      if (!held && (elapsed === 0 || now - budget.created_at_ms < elapsed)) return;
      const limits = limitsOf(gov, budget, files);
      if (limits && (held || (limits.elapsedMs > 0 && now - budget.created_at_ms >= limits.elapsedMs))) due.add(root.id);
    // A goal whose limits cannot be read is settled, which says why, and holds back no other.
    } catch { due.add(root.id); }
  };
  for (const root of underWay) {
    if (memory.activated.has(root.workspace_id)) due.add(root.id);
    limited(root, root.held === 1);
  }
  /** What a workspace is due for. */
  const look = (workspace: string): void => {
    const files = durationMs((active(workspace).limits as Partial<SnapshotManifest["limits"]>).goal_elapsed_time ?? "0");
    for (const root of db.prepare(PARKED).all(now, workspace, files) as TaskRow[]) { roots.set(root.id, root); limited(root, false); }
    // A new snapshot may raise a limit that holds a goal, or change how long a goal waits before it gives way.
    if (memory.activated.has(workspace)) {
      add(db.prepare(AT_CHECKPOINT).all(workspace) as Array<{ id: string }>);
      memory.swept.delete(workspace);
    }
    const hours = supersededAfter(gov, workspace);
    if (hours === 0) return;
    const to = now - hours * HOUR_MS;
    const from = memory.swept.get(workspace) ?? Number.MIN_SAFE_INTEGER;
    if (to <= from) return;
    for (const id of supersededCandidates(db, workspace, from, to)) due.add(id);
    memory.swept.set(workspace, to);
  };
  for (const { id } of db.prepare("SELECT id FROM workspaces").all() as Array<{ id: string }>) {
    try { look(id); }
    catch (error) { log("error", "task.tick_failed", { workspaceId: id, ...errorFields(error) }); }
  }
  memory.activated.clear();
  return due;
}

/** Settles the goals named, each in its own transaction: one that cannot settle must not hold back the others. A goal settled with another is not settled again. */
function settleEach(gov: Gov, goals: Iterable<string>, seen = new Set<string>()): void {
  const known = gov.db.prepare("SELECT 1 FROM tasks WHERE id=?");
  for (const goal of goals) {
    // A goal marked by a change that was rolled back does not exist.
    if (seen.has(goal) || !known.get(goal)) continue;
    try { for (const id of tx(gov.db, () => settle(gov, goal), "settle")) seen.add(id); }
    catch (error) { log("error", "task.settle_failed", { taskId: goal, ...errorFields(error) }); }
  }
}

export const tick = (gov: Gov): void => settleEach(gov, dueGoals(gov));

/** The most goals the look at start settles before it lets other work of the process in. */
const AT_ONCE = 50;
const OPEN_GOALS_OF = "SELECT DISTINCT root_id AS id FROM tasks WHERE workspace_id=? AND state IN ('waiting','ready','running','needs_you')";

/** Settles every goal that has not ended, once, when the Governor starts: whatever came due while it was away is carried out. It yields between goals. */
export async function settleAll(gov: Gov): Promise<void> {
  const seen = new Set<string>();
  const goals = (gov.db.prepare("SELECT id FROM workspaces").all() as Array<{ id: string }>)
    .flatMap(({ id }) => (gov.db.prepare(OPEN_GOALS_OF).all(id) as Array<{ id: string }>).map((row) => row.id));
  for (let at = 0; at < goals.length; at += AT_ONCE) {
    await new Promise((done) => setImmediate(done));
    if (!gov.db.open) return;
    settleEach(gov, goals.slice(at, at + AT_ONCE), seen);
  }
}
