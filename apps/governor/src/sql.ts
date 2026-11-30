/**
 * Conditions and expressions of SQL that the Governor and its reading worker both use. It imports nothing, so the worker that loads it
 * loads no more of the Governor than the reads it does.
 */

/** What an attempt is known to have cost so far, of a row of `usage u`. */
export const COST = "COALESCE(u.settled_micro_usd, u.metered_micro_usd)";

/** Calls that say nothing of how work was done: messages, questions and searches of memory. */
export const NOISE: ReadonlySet<string> = new Set(["task.note", "task.ask", "task.create", "memory.search", "memory.propose"]);

/** What names the goals of an evaluation by what started them. */
export const EVALUATION = "eval:";
/** A condition that leaves the goals of evaluations out of what is counted or shown as real work; `column` is a task's `created_by`. */
export const REAL_WORK = (column: string): string => `${column} NOT GLOB '${EVALUATION}*'`;

/**
 * Whether a goal ended because Brain archived it and nobody has taken it up or closed it since: the latest of that, of its going on and of its
 * being stopped by a person, along `events_subject` (archiving stops the goal first and says so after).
 */
export const ARCHIVED = `(SELECT a.type FROM events a WHERE a.subject = 'task:' || tasks.id AND a.type IN ('task.archived','task.waiting','task.ready','task.running','task.needs_you','task.done','task.failed','task.stopped') ORDER BY a.seq DESC LIMIT 1) IS 'task.archived'`;
