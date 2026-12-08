import type { Check, Task, TaskSummary } from "@brain/contracts";

/**
 * A task is verified when it is done and the last check of its current round passed: by a reviewing agent, a person's check or a sign-off.
 * One a person accepted over what was to prove it (waived) is done, not verified.
 */
export function isVerified(checks: readonly Check[], task: Pick<TaskSummary, "id" | "state" | "round" | "waived">): boolean {
  return verifiedBy(task, checks.filter((check) => check.taskId === task.id && check.round === task.round).at(-1));
}
/** The rule itself, for a caller that already holds the last check of the task's current round. */
export const verifiedBy = (task: Pick<TaskSummary, "state" | "waived">, last: Check | undefined): boolean => task.state === "done" && !task.waived && last?.pass === true;

/**
 * A task's record is verified when its own last check passed, or, for one that groups sub-tasks, when every sub-task that does work of
 * its own is verified. A goal a person accepted although its check, or that of a task of it, had not passed is done, not verified.
 */
export function recordVerified(record: Pick<Task, "id" | "state" | "round" | "checks" | "subtasks" | "waived">): boolean {
  if (record.state !== "done" || record.waived || record.subtasks.some((sub) => sub.waived)) return false;
  if (isVerified(record.checks, record)) return true;
  const leaves = record.subtasks.filter((sub) => !record.subtasks.some((other) => other.parentId === sub.id));
  return leaves.length > 0 && leaves.every((sub) => isVerified(record.checks, sub));
}
