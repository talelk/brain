import { createHash } from "node:crypto";
import type { Gov } from "../dispatch";
import { isReplay, stepOf, type TaskRow } from "./store";

/** Whether a task's id falls in the share of `percent` that is judged. A hash of the id alone, apart from the one that chooses the models to try. */
const inSample = (taskId: string, percent: number): boolean => createHash("sha256").update(`sample:${taskId}`).digest().readUInt32BE(0) % 100 < percent;

/**
 * The percentage a task's step samples, when what is known of the task before its work already leaves it out of its model check
 * (docs/model.md, "Sampling"): the step says `sample` below 100, nothing makes a check certain, and the draw of its id falls outside.
 */
export function sampledOutOf(gov: Gov, task: TaskRow): number | undefined {
  const percent = stepOf(gov, task)?.sample;
  if (percent === undefined || percent >= 100 || isReplay(task) || task.approve === 1 || task.candidates_json !== null || task.judge !== null) return undefined;
  return inSample(task.id, percent) ? undefined : percent;
}

/** As `sampledOutOf`, once the work is done: a task sent back, or whose work made a call that is not a read or left a patch, is always checked. */
export function leftOutOfCheck(gov: Gov, task: TaskRow): number | undefined {
  const percent = sampledOutOf(gov, task);
  if (percent === undefined || task.round > 1) return undefined;
  const { db } = gov;
  if (db.prepare("SELECT 1 FROM checks WHERE task_id=? AND pass=0 LIMIT 1").get(task.id) !== undefined) return undefined;
  if (db.prepare("SELECT 1 FROM attempts INDEXED BY attempts_task WHERE task_id=? AND kind='work' AND working_copy IS NOT NULL LIMIT 1").get(task.id) !== undefined) return undefined;
  if (db.prepare("SELECT 1 FROM tool_calls INDEXED BY tool_calls_task WHERE task_id=? AND effect != 'read' LIMIT 1").get(task.id) !== undefined) return undefined;
  return percent;
}
