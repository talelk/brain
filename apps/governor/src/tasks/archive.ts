import { LIMIT_DEFAULTS, type Actor, type SnapshotManifest } from "@brain/contracts";
import { tx } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { errorFields, log } from "../log";
import { activeManifest } from "../workspace/store";
import { settle, stopTask } from "./orchestrator";
import { openCalls } from "./reconcile";
import { taskOf, type TaskRow } from "./rows";
import { setState } from "./store";

/**
 * Archiving (docs/model.md, "The limits of a goal"): an unfinished goal in which nothing happened for `archive_after_days` is stopped, saying
 * so, and a retry takes it up again. A goal is left alone while anything of it runs, waits for a set time, or holds a call whose outcome is
 * not known. Once an hour, along `tasks_workspace_state`, which holds when each goal last changed, and the indexes of one goal's rows.
 */
const DAY_MS = 86_400_000;
const PER_ROUND = 20;

/** The unfinished goals of a workspace whose own row has not changed since a moment: only those can have been idle since then. */
export const OPEN_GOALS = "SELECT * FROM tasks INDEXED BY tasks_workspace_state WHERE workspace_id=? AND state IN ('waiting','ready','running','needs_you') AND updated_at_ms < ? AND parent_id IS NULL";

/** Whether nothing has happened to a goal since a moment and nothing of it is under way or to come. */
function idle(gov: Gov, root: TaskRow, since: number): boolean {
  const { db } = gov;
  if (db.prepare("SELECT 1 FROM tasks WHERE root_id=? AND updated_at_ms >= ? LIMIT 1").get(root.id, since)) return false;
  if (db.prepare("SELECT 1 FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id=? AND (a.state IN ('offered','running') OR (a.state='queued' AND (a.available_at_ms > ? OR json_type(a.payload_json, '$.wait') IS NOT NULL)) OR a.created_at_ms >= ? OR a.finished_at_ms >= ?) LIMIT 1").get(root.id, gov.clock.nowMs(), since, since)) return false;
  if (db.prepare("SELECT 1 FROM events WHERE subject IN (SELECT 'task:' || id FROM tasks WHERE root_id=?) AND created_at_ms >= ? LIMIT 1").get(root.id, since)) return false;
  if (db.prepare("SELECT 1 FROM notes WHERE root_id=? AND created_at_ms >= ? LIMIT 1").get(root.id, since)) return false;
  return (db.prepare("SELECT id FROM tasks WHERE root_id=?").all(root.id) as Array<{ id: string }>).every(({ id }) => openCalls(db, id).length === 0);
}

/**
 * A person closes an archived goal for good: it counts as stopped now, with a proof of that end, so retention applies to it as to any goal
 * that ended. A retry still takes it up until retention has forgotten its changes.
 */
export function closeArchived(gov: Gov, root: TaskRow, actor: Actor): void {
  setState(gov, root, "stopped", { result: "Closed for good after it was archived" }, actor);
  append(gov.db, { type: "task.stopped", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { from: "stopped", title: root.title, root: true }, actor });
}

/** Stops the goals of every active workspace that have been idle past its `archive_after_days`; returns how many. */
export function archiveIdle(gov: Gov): number {
  let archived = 0;
  for (const { id: workspace } of gov.db.prepare("SELECT id FROM workspaces WHERE status='active' ORDER BY id").all() as Array<{ id: string }>) {
    try {
      archived += tx(gov.db, () => {
        const days = (activeManifest(gov, workspace).limits as Partial<SnapshotManifest["limits"]>).archive_after_days ?? LIMIT_DEFAULTS.archive_after_days;
        if (days === 0) return 0;
        const since = gov.clock.nowMs() - days * DAY_MS;
        let done = 0;
        for (const root of gov.db.prepare(OPEN_GOALS).all(workspace, since) as TaskRow[]) {
          if (done >= PER_ROUND) break;
          if (!idle(gov, root, since)) continue;
          stopTask(gov, root, SYSTEM);
          const words = `Archived: nothing happened for ${days} day${days === 1 ? "" : "s"}. Retry to continue`;
          setState(gov, taskOf(gov.db, root.id), "stopped", { result: words });
          append(gov.db, { type: "task.archived", workspaceId: workspace, subject: `task:${root.id}`, payload: { title: root.title, days, reason: words }, actor: SYSTEM });
          settle(gov, root.id);
          done += 1;
        }
        return done;
      });
    } catch (error) {
      log("error", "task.archive_failed", { workspaceId: workspace, ...errorFields(error) });
    }
  }
  return archived;
}
