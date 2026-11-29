import type { Actor } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { steerOf } from "./queue";
import { directionAuthor, taskOf, writeNote, type TaskRow } from "./store";

/**
 * Steering a goal that is under way (docs/model.md, "The queue"). A direction is a note every later run reads. Work that runs when one is
 * given, or when its task is paused, is asked to end where it stands: its runner hears it when it renews its lease (attempts/routes.ts),
 * saves, and the work goes on from there in another attempt. Only the work of a task is asked: a call that carries out an approval, a plan,
 * a check and a judgement run to their end.
 */

const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN tree ON t.parent_id = tree.id)";
const UNDER_WAY = "kind='work' AND state IN ('offered','running')";

/** Asks the work under way in a task and under it to yield. A direction stands over a pause: what ran past it is run again with it. */
function askToYield(db: Db, taskId: string, reason: "steer" | "pause"): void {
  db.prepare(`${TREE} UPDATE attempts SET payload_json = json_set(payload_json, '$.asked', ?) WHERE task_id IN (SELECT id FROM tree) AND ${UNDER_WAY}${reason === "pause" ? " AND json_type(payload_json, '$.asked') IS NULL" : ""}`)
    .run(taskId, reason);
}

/** Takes back what a pause asked of work that has not yet ended, in the tasks that are paused no longer. */
function withdrawPause(db: Db, taskId: string): void {
  const asked = db.prepare(`${TREE} SELECT a.id, a.task_id AS task FROM attempts a WHERE a.task_id IN (SELECT id FROM tree) AND a.${UNDER_WAY.replace("state", "a.state")} AND json_extract(a.payload_json, '$.asked') = 'pause'`).all(taskId) as Array<{ id: string; task: string }>;
  const cache = new Map<string, ReturnType<typeof steerOf>>();
  for (const one of asked) if (!steerOf(db, taskOf(db, one.task), cache).paused) db.prepare("UPDATE attempts SET payload_json = json_remove(payload_json, '$.asked') WHERE id=?").run(one.id);
}

/** Records whether a task waits, and ends or lets go on the work under way in it. */
export function pauseWork(db: Db, task: TaskRow, paused: boolean): void {
  if (paused) askToYield(db, task.id, "pause");
  else withdrawPause(db, task.id);
}

/** A person's direction to a goal: written on its shared board, recorded, and given to the work under way. */
export function direct(gov: Gov, goal: TaskRow, text: string, by: string, actor: Actor): void {
  writeNote(gov, goal, directionAuthor(by), null, text);
  append(gov.db, { type: "task.instructed", workspaceId: goal.workspace_id, subject: `task:${goal.id}`, payload: { instruction: text, title: goal.title }, actor });
  askToYield(gov.db, goal.id, "steer");
}
