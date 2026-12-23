import { BrainError, type Actor, type Direction, type Replan } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { manifestOf } from "../workspace/store";
import { closeAttempt, continueAfter, startPlan } from "./orchestrator";
import { steerOf } from "./priority";
import { hasSteps, openReplan, replanNeed, withheld } from "./replan";
import { carried, directionAuthor, IS_DIRECTION, IS_DISCARDED, needOf, payloadOf, taskOf, writeNote, type AttemptRow, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { queueAttempt, setState } from "./store";
import { wakeTree } from "./wait";
import { documentsByNote, recordDocuments, type Attached } from "./documents";

/**
 * Steering a goal that is under way (docs/model.md, "Steering a goal" and "The queue"). A direction is a note every later run reads. A goal
 * with tasks has its plan changed (tasks/replan.ts); a goal that is one agent's work is told while it runs, which its runner hears when it
 * renews its lease (attempts/routes.ts): an engine that can take words while it runs is given them, any other ends where it stands and goes
 * on with them. Work is also asked to end where it stands when its task is paused, done again or handed to another agent. Only the work of a
 * task is asked: a call that carries out an approval, a plan, a check and a judgement run to their end.
 */

const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";
const UNDER_WAY = "kind='work' AND state IN ('offered','running')";

/**
 * Asks work under way to yield: of a task and what is under it for a pause, which stands behind any other reason; of the one task when it is
 * done again (`redo`) or goes to another agent (`handoff`).
 */
export function askToYield(db: Db, taskId: string, reason: "redo" | "pause" | "handoff"): void {
  if (reason === "pause") db.prepare(`${TREE} UPDATE attempts SET payload_json = json_set(payload_json, '$.asked', ?) WHERE task_id IN (SELECT id FROM tree) AND ${UNDER_WAY} AND json_type(payload_json, '$.asked') IS NULL`).run(taskId, reason);
  else db.prepare(`UPDATE attempts SET payload_json = json_set(payload_json, '$.asked', ?) WHERE task_id=? AND ${UNDER_WAY}`).run(reason, taskId);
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

/** Has the directions of a goal given to the work under way in it, at its runner's next renewal. */
export function deliver(gov: Gov, goal: TaskRow): void {
  gov.db.prepare(`${TREE} UPDATE attempts SET payload_json = json_set(payload_json, '$.direct', json('true')) WHERE task_id IN (SELECT id FROM tree) AND ${UNDER_WAY}`).run(goal.id);
}

/**
 * The directions of a goal after the note `after` that work may be given: not the ones set aside, and not the ones an API token gave that no
 * person has allowed yet.
 */
export function directionsAfter(gov: Gov, rootId: string, after: number): Direction[] {
  const { db } = gov;
  const held = withheld(db, rootId);
  const found = (db.prepare(`SELECT n.id, n.author, n.text FROM notes n WHERE n.root_id=? AND n.id > ? AND ${IS_DIRECTION} AND NOT ${IS_DISCARDED} ORDER BY n.id`).all(rootId, after) as Direction[]).filter((note) => !held.has(note.id));
  if (found.length === 0) return found;
  const documents = documentsByNote(gov, rootId);
  return found.map((note) => (documents.has(note.id) ? { ...note, documents: documents.get(note.id) as NonNullable<Direction["documents"]> } : note));
}

/** A direction to one agent's work, or to a goal with no planner, that waits for a person to allow it: nothing of the plan changes. */
function askAllowed(gov: Gov, goal: TaskRow, note: number, actor: Actor): void {
  const need = needOf(goal);
  const earlier = need?.kind === "confirm-plan" ? (need.replan?.directions ?? []) : [];
  const replan: Replan = { reason: "direction", summary: "", directions: [...earlier, note], byToken: true, keep: [], redo: [], drop: [], add: [], moved: [] };
  setState(gov, goal, "needs_you", { need: replanNeed(replan) }, actor);
}

/** Ends a plan being made for a goal that has none yet, and says whether there was one. */
function stopPlanning(gov: Gov, goal: TaskRow, why: string): AttemptRow[] {
  const plans = gov.db.prepare(`SELECT * FROM attempts WHERE task_id=? AND kind='plan' AND state IN ${ACTIVE_ATTEMPT}`).all(goal.id) as AttemptRow[];
  for (const plan of plans) closeAttempt(gov, plan, "stopped", { reason: "stopped", detail: why, infrastructure: false });
  return plans;
}

/**
 * A goal that is one agent's work, or is still being planned, hears a direction given to it: at once, or for one an API token gave, once a
 * person allows it. A plan being made is made again, so that it reads it, and work that waits for something outside is woken to read it.
 */
function directAlone(gov: Gov, goal: TaskRow, note: number, byToken: boolean, actor: Actor): void {
  if (byToken) {
    if (goal.agent === null) stopPlanning(gov, goal, "A direction waits to be allowed: the plan is made once it is");
    return askAllowed(gov, taskOf(gov.db, goal.id), note, actor);
  }
  // One that is queued reads it when it is offered.
  if (gov.db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='plan' AND state IN ('offered','running')").get(goal.id)) {
    const [plan] = stopPlanning(gov, goal, "A direction was given: the plan is made again with it");
    if (plan) queueAttempt(gov, { task: goal, kind: "plan", agent: plan.agent, payload: carried(payloadOf(plan)) });
  }
  deliver(gov, goal);
  wakeTree(gov, goal.id, "direction", actor);
}

/** Lets a goal that is one agent's work go on once a person allowed the direction that waited, or set it aside. */
export function resumeOwnWork(gov: Gov, goal: TaskRow, allowed: boolean, actor: Actor): void {
  const { db } = gov;
  if (goal.agent === null) return startPlan(gov, setState(gov, goal, "running", {}, actor));
  const active = db.prepare(`SELECT state FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND kind != 'act' ORDER BY state='queued' LIMIT 1`).get(goal.id) as { state: string } | undefined;
  setState(gov, goal, active && active.state !== "queued" ? "running" : "ready", {}, actor);
  if (allowed) {
    deliver(gov, taskOf(db, goal.id));
    wakeTree(gov, goal.id, "direction", actor);
  }
  if (active) return;
  // What ended while the question was open is taken up now; work that ran to its end without the direction runs once more with it.
  const last = db.prepare("SELECT kind, state FROM attempts WHERE task_id=? AND kind != 'act' ORDER BY rowid DESC LIMIT 1").get(goal.id) as { kind: string; state: string } | undefined;
  if (last && (!allowed || last.state !== "succeeded" || last.kind !== "work")) {
    setState(gov, taskOf(db, goal.id), "running", {}, actor);
    continueAfter(gov, goal.id);
  }
}

/** A person's direction to a goal: written on its shared board and recorded, then given to the planner or to the work itself. */
export function direct(gov: Gov, goal: TaskRow, text: string, by: string, actor: Actor, attached?: Attached): void {
  const { db } = gov;
  const byToken = actor.kind !== "person";
  const need = needOf(goal);
  const steps = hasSteps(db, goal.id);
  // A token's direction to one agent's work waits for a person; one that already asks a person something takes no second question.
  if (byToken && !steps && need !== null && !(need.kind === "confirm-plan" && need.replan)) throw new BrainError("CONFLICT", "This goal waits for a person: a direction from an API token needs one to allow it, so give it once they have answered");
  const note = writeNote(gov, goal, directionAuthor(by), null, text);
  if (attached) recordDocuments(gov, db, { workspaceId: goal.workspace_id, rootId: goal.root_id, title: goal.title, note }, attached, actor);
  // A token's words are held until a person allows them (tasks/replan.ts `withheld`).
  append(db, { type: "task.instructed", workspaceId: goal.workspace_id, subject: `task:${goal.id}`, payload: { instruction: text, title: goal.title, ...(byToken ? { held: [note] } : {}) }, actor });
  if (!steps) return directAlone(gov, taskOf(db, goal.id), note, byToken, actor);
  if (manifestOf(gov, goal.snapshot_digest).agents["planner"]) return openReplan(gov, taskOf(db, goal.id), { reason: "direction", directions: [note], byToken });
  // With no planner nothing of the plan changes: the work under way hears it, once a person allowed a token's.
  if (!byToken) return deliver(gov, goal);
  askAllowed(gov, taskOf(db, goal.id), note, actor);
}
