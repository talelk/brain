import { tx } from "../db";
import type { Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { continueAfter } from "./orchestrator";
import { markUnknown, OPEN } from "./reconcile";

/** The calls Brain was carrying out, read along `tool_calls_unfinished`. */
export const EXECUTING = "SELECT id FROM tool_calls INDEXED BY tool_calls_unfinished WHERE outcome IN ('pending','held') AND json_extract(output_json, '$.executing') IS NOT NULL";
/** The tasks that have not ended and hold a call whose end is not known: read from those tasks, not from the history of calls. */
export const OPEN_TASKS = `SELECT DISTINCT t.id FROM workspaces w CROSS JOIN tasks t ON t.workspace_id = w.id AND t.state IN ('waiting','ready','running','needs_you') CROSS JOIN tool_calls c ON c.task_id = t.id WHERE ${OPEN}`;

/**
 * Called when the Governor starts, once: the calls it was carrying out when it stopped are unknown now, and the open tasks that hold an
 * unknown call go on settling it (docs/architecture.md section 7).
 */
export function reconcileAtStart(gov: Gov): void {
  tx(gov.db, () => {
    for (const { id } of gov.db.prepare(EXECUTING).all() as Array<{ id: string }>) markUnknown(gov, id, "Brain stopped while it carried it out.");
  });
  for (const { id } of gov.db.prepare(OPEN_TASKS).all() as Array<{ id: string }>) {
    try { tx(gov.db, () => continueAfter(gov, id)); }
    catch (error) { log("error", "reconcile.start_failed", { taskId: id, ...errorFields(error) }); }
  }
}
