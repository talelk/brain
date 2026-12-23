import { PRIORITIES, type Priority } from "@brain/contracts";
import type { Db } from "../db";
import type { TaskRow } from "./rows";

/** The priority and the pause that hold for a task (docs/model.md, "The queue"): its own, or those of the nearest task it is under that has some. */
export interface Steer { readonly priority: Priority; readonly paused: boolean; /** The place of the task's own steer in the audit chain; 0 for none. Of two `high` tasks the later goes first. */ readonly at: number }
export const NONE: Steer = { priority: "normal", paused: false, at: 0 };
export const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

/** What the queue reads of a task: not its words nor what it came to, which can be long. */
export type QueuedTask = Pick<TaskRow, "id" | "workspace_id" | "parent_id" | "root_id" | "title" | "state" | "snapshot_digest" | "play" | "step_id" | "round" | "created_by" | "created_at_ms">;
type SteeredTask = QueuedTask & { readonly steered: string | null };

/** The tasks named, each with its latest `task.steered` event, if any, read along `events_steered`. */
export const STEERED = `SELECT t.id, t.workspace_id, t.parent_id, t.root_id, t.title, t.state, t.snapshot_digest, t.play, t.step_id, t.round, t.created_by, t.created_at_ms,
    (SELECT json_array(e.seq, json(e.payload_json)) FROM events e INDEXED BY events_steered WHERE e.subject = 'task:' || t.id AND e.type = 'task.steered' ORDER BY e.seq DESC LIMIT 1) AS steered
  FROM json_each(?) j CROSS JOIN tasks t ON t.id = j.value`;

/**
 * Reads these tasks and every task they are under (their goals' own among them), a level of the tree at a time and so with as many readings
 * as the deepest of them is deep, and adds the priority and pause of each to `cache`. A task's priority is its own, else its nearest
 * ancestor's; it is paused when it or any ancestor is.
 */
export function readSteers(db: Db, taskIds: readonly string[], cache: Map<string, Steer>): ReadonlyMap<string, QueuedTask> {
  const rows = new Map<string, SteeredTask>();
  const read = db.prepare(STEERED);
  for (let ids = taskIds; ids.length > 0;) {
    const level = read.all(JSON.stringify(ids)) as SteeredTask[];
    for (const row of level) rows.set(row.id, row);
    ids = [...new Set(level.flatMap((row) => (row.parent_id !== null && !rows.has(row.parent_id) ? [row.parent_id] : [])))];
  }
  const of = (id: string): Steer => {
    const known = cache.get(id);
    if (known) return known;
    const row = rows.get(id);
    if (!row) return NONE;
    const [at, mine] = row.steered === null ? [] : JSON.parse(row.steered) as [number, { priority: Priority; paused: boolean }];
    const above = row.parent_id === null ? NONE : of(row.parent_id);
    const priority = mine === undefined ? above.priority : PRIORITIES.includes(mine.priority) ? mine.priority : "normal";
    const steer: Steer = { priority, paused: mine?.paused === true || above.paused, at: at ?? above.at };
    cache.set(id, steer);
    return steer;
  };
  for (const id of rows.keys()) of(id);
  return rows;
}

export function steerOf(db: Db, task: Pick<TaskRow, "id">, cache = new Map<string, Steer>()): Steer {
  if (!cache.has(task.id)) readSteers(db, [task.id], cache);
  return cache.get(task.id) ?? NONE;
}
