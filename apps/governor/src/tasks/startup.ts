import { tx } from "../db";
import type { Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { continueAfter } from "./orchestrator";
import { markUnknown, OPEN } from "./reconcile";

/**
 * Called when the Governor starts, once: the calls it was carrying out when it stopped are unknown now, and the open tasks that hold an
 * unknown call go on settling it (docs/architecture.md section 7). One pass over the calls of open tasks, at start only.
 */
export function reconcileAtStart(gov: Gov): void {
  const open = "t.state NOT IN ('done','failed','stopped')";
  tx(gov.db, () => {
    for (const { id } of gov.db.prepare("SELECT id FROM tool_calls WHERE outcome IN ('pending','held') AND json_extract(output_json, '$.executing') IS NOT NULL").all() as Array<{ id: string }>) markUnknown(gov, id, "Brain stopped while it carried it out.");
  });
  for (const { id } of gov.db.prepare(`SELECT DISTINCT t.id FROM tasks t JOIN tool_calls c ON c.task_id = t.id WHERE ${open} AND ${OPEN}`).all() as Array<{ id: string }>) {
    try { tx(gov.db, () => continueAfter(gov, id)); }
    catch (error) { log("error", "reconcile.start_failed", { taskId: id, ...errorFields(error) }); }
  }
}
