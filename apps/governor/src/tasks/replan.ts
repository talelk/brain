import { domainDigest, type Actor, type JsonValue, type OutsideEffect, type Replan, type ReplanOffer, type ReplanOfferTask, type ReplanStep, type TaskNeed } from "@brain/contracts";
import { PLANNER_STARTER } from "./starters";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { hiderOf } from "../tools/hider";
import { expireApprovals } from "../trust/approvals";
import { manifestOf } from "../workspace/store";
import { capProblem } from "./budget";
import { readReplan, resultObject, SKIPPED, type ReplanTask } from "./decide";
import { closeAttempt } from "./orchestrator";
import { startCountAgain } from "./progress";
import { markCarried, openCalls, redoWords } from "./reconcile";
import { askToYield, deliver, resumeOwnWork } from "./steer";
import { carried, needOf, NOTE_FROM_BRAIN, payloadOf, taskOf, writeNote, type AttemptRow, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { agentCapsOf, cancelWaits, insertTask, queueAttempt, setState } from "./store";

/**
 * Changing the plan of a goal that is under way (docs/model.md, "Steering a goal"). A direction to a goal with tasks, or a goal that stopped
 * finding anything new, asks the planner what to keep, do again, drop and add. While the question is open nothing new of the goal starts;
 * what is under way goes on. The change is made at once or once a person confirms it. Nothing done outside a sandbox is ever undone.
 */

/** How many times an answer that cannot be used is asked for again. */
const REFUSALS = 2;
const PLANNER = "planner";
const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";
/** What a goal's tasks are shown with, cut: enough to judge by, never the whole record. */
const EFFECTS_SHOWN = 12;

/** Whether a goal has tasks under it: only such a goal has a plan to change. */
export const hasSteps = (db: Db, rootId: string): boolean => db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(rootId) !== undefined;

const replanAttempts = (db: Db, rootId: string): AttemptRow[] =>
  db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND kind='plan' AND json_type(payload_json, '$.replan') IS NOT NULL`).all(rootId) as AttemptRow[];

/** The proposal of a goal that waits for a person; undefined when none does. */
const proposalOf = (task: TaskRow): Replan | undefined => { const need = needOf(task); return need?.kind === "confirm-plan" ? need.replan : undefined; };

/** Whether a goal's plan is being changed: a planner is asked, or a person is to confirm what it answered. Nothing new of it starts meanwhile. */
export function replanOpen(db: Db, rootId: string): boolean {
  if (!hasSteps(db, rootId)) return false;
  const root = db.prepare("SELECT json_type(needs_json, '$.replan') AS proposed FROM tasks WHERE id=?").get(rootId) as { proposed: string | null } | undefined;
  return root?.proposed != null || replanAttempts(db, rootId).length > 0;
}

/** Whether an open change of its goal's plan holds a task's work back: work that is not under way in its round is not started. */
export function replanHolds(db: Db, task: Pick<TaskRow, "id" | "root_id" | "round" | "parent_id">): boolean {
  return task.parent_id !== null && replanOpen(db, task.root_id) && !db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='work' AND round=? AND started_at_ms IS NOT NULL LIMIT 1").get(task.id, task.round);
}

/**
 * The directions of a goal that an API token gave and no person has allowed: no work is given them, the planner is. It is read from the
 * record, so that dropping the question (a stop, a checkpoint, a retry) allows nothing.
 */
export function withheld(db: Db, rootId: string): ReadonlySet<number> {
  const rows = db.prepare(`SELECT j.value AS id FROM events e, json_each(e.payload_json, '$.held') j WHERE e.subject = @subject AND e.type = 'task.instructed'
    EXCEPT SELECT j.value FROM events e, json_each(e.payload_json, '$.directions') j WHERE e.subject = @subject AND e.type = 'task.allowed'`).all({ subject: `task:${rootId}` }) as Array<{ id: number }>;
  return new Set(rows.map((row) => row.id));
}

/** The need of a goal that waits for a person to confirm a change, with what the decision is bound to. */
export const replanNeed = (replan: Replan): Extract<TaskNeed, { kind: "confirm-plan" }> => ({ kind: "confirm-plan", replan, proposal: domainDigest("brain:replan:v1", replan as unknown as JsonValue) });

/** Sets aside what an API token asked of a goal that ends before a person allowed it: it is never read by a later run. */
export function setAsideHeld(gov: Gov, root: TaskRow, actor: Actor): void {
  const aside = new Set((gov.db.prepare("SELECT j.value AS id FROM events d, json_each(d.payload_json, '$.directions') j WHERE d.subject = ? AND d.type = 'task.discarded'").all(`task:${root.id}`) as Array<{ id: number }>).map((row) => row.id));
  const held = [...withheld(gov.db, root.id)].filter((id) => !aside.has(id));
  if (held.length === 0) return;
  append(gov.db, { type: "task.discarded", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, directions: held }, actor });
  writeNote(gov, root, NOTE_FROM_BRAIN, null, "A direction an API token gave was set aside: the goal ended before a person allowed it.");
}

export interface Change { readonly reason: Replan["reason"]; readonly directions: readonly number[]; readonly byToken?: boolean; readonly summary?: string }

/**
 * Asks the planner to change a goal's plan. A change asked for while one is open replaces it, with all the directions of both; a plan still
 * waiting to be confirmed, a check of the whole goal and a follow-up plan give way to it.
 */
export function openReplan(gov: Gov, root: TaskRow, change: Change): void {
  const { db } = gov;
  let directions = [...change.directions];
  let byToken = change.byToken === true;
  let initial = false;
  const need = needOf(root);
  const earlier = [proposalOf(root), ...replanAttempts(db, root.id).map((attempt) => payloadOf(attempt).replan)];
  for (const one of earlier) {
    if (!one) continue;
    directions = [...new Set([...one.directions, ...directions])];
    byToken ||= one.byToken === true;
    initial ||= one.initial === true;
  }
  if (need?.kind === "confirm-plan" && !need.replan) initial = true;
  for (const attempt of db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND (kind='plan' OR (kind='check' AND json_type(payload_json, '$.goal') IS NOT NULL))`).all(root.id) as AttemptRow[]) {
    closeAttempt(gov, attempt, "stopped", { reason: "stopped", detail: "The plan of the goal is being changed", infrastructure: false });
  }
  const goal = taskOf(db, root.id);
  if (goal.state === "needs_you" && (need?.kind === "confirm-plan" || need?.kind === "check" || need?.kind === "failed-subtask" || need?.kind === "checkpoint")) setState(gov, goal, goal.agent === null ? "running" : "waiting");
  queueAttempt(gov, { task: taskOf(db, root.id), kind: "plan", agent: PLANNER, payload: { replan: { reason: change.reason, directions, ...(byToken ? { byToken: true } : {}), ...(initial ? { initial: true } : {}), ...(change.summary ? { summary: change.summary } : {}) } } });
}

/** Whether a goal that stopped finding anything new may have its plan changed without asking anyone first: once until a person looks again. */
export function mayReplanStalled(gov: Gov, root: TaskRow): boolean {
  const manifest = manifestOf(gov, root.snapshot_digest);
  if (root.play !== null || root.agent !== null || manifest.limits.confirm_plans !== "auto" || !manifest.agents[PLANNER] || !hasSteps(gov.db, root.id)) return false;
  return !gov.db.prepare(`SELECT 1 FROM attempts WHERE task_id=? AND kind='plan' AND json_extract(payload_json, '$.replan.reason') = 'stalled'
    AND created_at_ms >= COALESCE((SELECT MAX(created_at_ms) FROM events WHERE subject=? AND type='task.checkpointed'), 0) LIMIT 1`).get(root.id, `task:${root.id}`);
}

// --- what the planner is given ---

const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)} [cut]` : text);
/** The first words of a call's input: what it was made on, with the workspace's secrets taken out before it is cut. */
function madeOn(input: string, hide: (text: string) => string): string {
  const value = JSON.parse(input) as JsonValue;
  const first = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.values(value as Record<string, JsonValue>).find((one) => typeof one === "string") : value;
  return clip(typeof first === "string" ? hide(first).replace(/\s+/gu, " ") : hide(input), 80);
}
const OUTSIDE = "FROM tool_calls WHERE task_id=? AND effect != 'read' AND (outcome='succeeded' OR (outcome='failed' AND json_extract(output_json, '$.unknown')=1))";
/** What a task did that changes something outside its sandbox, or may have: nothing undoes it. */
export function effectsOf(gov: Gov, task: Pick<TaskRow, "id" | "workspace_id">, hidden = hiderOf(gov)): OutsideEffect[] {
  const { db } = gov;
  const hide = (text: string): string => hidden(task.workspace_id, text);
  const calls = db.prepare(`SELECT tool, input_json AS input, outcome ${OUTSIDE} ORDER BY rowid LIMIT ?`).all(task.id, EFFECTS_SHOWN) as Array<{ tool: string; input: string; outcome: string }>;
  // The same call made more than once is said once, with how often.
  const same = new Map<string, Extract<OutsideEffect, { tool: string }>>();
  for (const call of calls) {
    const on = madeOn(call.input, hide);
    const key = JSON.stringify([call.tool, on, call.outcome]);
    same.set(key, { tool: call.tool, on, times: (same.get(key)?.times ?? 0) + 1, ...(call.outcome === "succeeded" ? {} : { unsure: true as const }) });
  }
  const { n } = calls.length < EFFECTS_SHOWN ? { n: calls.length } : db.prepare(`SELECT COUNT(*) AS n ${OUTSIDE}`).get(task.id) as { n: number };
  const pulls = (db.prepare("SELECT url FROM pull_requests WHERE task_id=? ORDER BY id").all(task.id) as Array<{ url: string }>).map((pull) => ({ pull: pull.url }));
  return [...same.values(), ...(n > calls.length ? [{ more: n - calls.length }] : []), ...pulls];
}

/** An effect in the record's words, as the planner, the shared notes and a handoff are told it. */
export function effectSaid(effect: OutsideEffect): string {
  if ("pull" in effect) return effect.pull;
  if ("more" in effect) return `and ${effect.more} more calls that changed something outside`;
  return `${effect.tool} ${effect.on}${effect.unsure ? " (it may have happened)" : ""}${effect.times > 1 ? ` ×${effect.times}` : ""}`;
}

const tasksUnder = (db: Db, rootId: string): TaskRow[] => db.prepare(`${TREE} SELECT t.* FROM tree CROSS JOIN tasks t ON tree.id = t.id WHERE t.id != ? ORDER BY t.rowid`).all(rootId, rootId) as TaskRow[];
const waitsFor = (db: Db, taskId: string): string[] => (db.prepare("SELECT waits_for FROM task_deps WHERE task_id=?").all(taskId) as Array<{ waits_for: string }>).map((row) => row.waits_for);
/** Whether anything of a task ran, or it came to an end. */
const started = (db: Db, task: TaskRow): boolean =>
  task.state !== "waiting" && task.state !== "ready" || db.prepare(`${TREE} SELECT 1 FROM tree CROSS JOIN attempts a ON tree.id = a.task_id WHERE a.started_at_ms IS NOT NULL LIMIT 1`).get(task.id) !== undefined;

/** The needs each task of a goal's plans declared, by title (`needs` of the planner's answers that were used). */
export function declaredNeeds(db: Db, rootId: string): ReadonlyMap<string, readonly string[]> {
  const needs = new Map<string, readonly string[]>();
  for (const row of db.prepare("SELECT result, output_json AS output FROM attempts WHERE task_id=? AND kind='plan' AND state='succeeded' AND json_type(payload_json, '$.refused') IS NULL ORDER BY rowid").all(rootId) as Array<{ result: string | null; output: string | null }>) {
    const answer = (row.output === null ? resultObject(row.result ?? "") : JSON.parse(row.output)) as { tasks?: unknown; add?: unknown } | undefined;
    for (const list of [answer?.tasks, answer?.add]) {
      for (const task of Array.isArray(list) ? (list as Array<{ title?: unknown; needs?: unknown }>) : []) {
        if (typeof task.title === "string" && Array.isArray(task.needs)) needs.set(task.title.trim().slice(0, 200), task.needs.filter((need): need is string => typeof need === "string"));
      }
    }
  }
  return needs;
}

function replanFacts(gov: Gov, root: TaskRow): ReplanTask[] {
  const { db } = gov;
  const needs = declaredNeeds(db, root.id);
  return tasksUnder(db, root.id).map((task) => ({
    id: task.id, title: task.title, parent: task.parent_id === root.id ? null : task.parent_id, group: task.agent === null || task.for_each !== null, started: started(db, task),
    after: waitsFor(db, task.id), needs: needs.get(task.title) ?? [],
  }));
}

/** What the planner is told of the goal it is asked to change. */
export function replanOffer(gov: Gov, root: TaskRow, attempt: AttemptRow): ReplanOffer {
  const { db } = gov;
  const asked = payloadOf(attempt).replan as NonNullable<ReturnType<typeof payloadOf>["replan"]>;
  const hidden = hiderOf(gov);
  const tasks = tasksUnder(db, root.id).map((task): ReplanOfferTask => ({
    id: task.id, title: task.title, goal: task.goal, agent: task.agent, ...(task.parent_id === root.id || task.parent_id === null ? {} : { parent: task.parent_id }),
    after: waitsFor(db, task.id).filter((id) => id !== task.id), state: task.result === SKIPPED ? "skipped" : started(db, task) ? task.state : "not started",
    ...(task.result !== null && task.result !== SKIPPED ? { result: task.result } : {}), effects: effectsOf(gov, task, hidden).map(effectSaid),
  }));
  return { reason: asked.reason, ...(asked.summary ? { summary: asked.summary } : {}), play: root.play !== null, tasks };
}

// --- what the planner answered ---

function proposalFrom(gov: Gov, root: TaskRow, answer: Exclude<ReturnType<typeof readReplan>, { problem: string }>, asked: NonNullable<ReturnType<typeof payloadOf>["replan"]>): Replan {
  const { db } = gov;
  const rows = new Map(tasksUnder(db, root.id).map((task) => [task.id, task]));
  const hidden = hiderOf(gov);
  const step = (id: string, more: Partial<ReplanStep> = {}): ReplanStep => {
    const task = rows.get(id) as TaskRow;
    return { id, title: task.title, stepId: task.step_id, agent: task.agent, started: started(db, task), ...more, effects: effectsOf(gov, task, hidden) };
  };
  return {
    reason: asked.reason, summary: answer.summary, directions: asked.directions, ...(asked.byToken ? { byToken: true as const } : {}), ...(asked.initial ? { initial: true as const } : {}),
    keep: answer.keep.map((id) => step(id)),
    redo: answer.redo.map((entry) => {
      const task = rows.get(entry.id) as TaskRow;
      return step(entry.id, {
        ...(entry.why ? { why: entry.why } : {}), ...(entry.goal !== undefined && entry.goal !== task.goal ? { goal: entry.goal } : {}),
        ...(entry.agent !== undefined && entry.agent !== task.agent ? { to: entry.agent } : {}), ...(entry.because ? { because: rows.get(entry.because)?.title ?? entry.because } : {}),
      });
    }),
    drop: answer.drop.map((entry) => step(entry.id, entry.why ? { why: entry.why } : {})),
    add: answer.add.map((task) => ({ ...task, after: task.after.map((name) => rows.get(name)?.title ?? name) })),
    moved: answer.moved,
  };
}

const nothingChanges = (proposal: Pick<Replan, "redo" | "drop" | "add">): boolean => proposal.redo.length + proposal.drop.length + proposal.add.length === 0;

/** What follows a planner's answer to a change: it is made, or a person is asked to confirm it, or another answer is asked for. */
export function replanEnded(gov: Gov, root: TaskRow, attempt: AttemptRow): void {
  const asked = payloadOf(attempt).replan as NonNullable<ReturnType<typeof payloadOf>["replan"]>;
  if (attempt.state !== "succeeded") return noChange(gov, root, asked, `The planner did not answer: ${(JSON.parse(attempt.failure_json ?? "{}") as { detail?: string }).detail ?? attempt.state}`);
  const manifest = manifestOf(gov, root.snapshot_digest);
  let read = readReplan(attempt.result ?? "", attempt.output_json === null ? null : (JSON.parse(attempt.output_json) as JsonValue), { tasks: replanFacts(gov, root), play: root.play !== null, agents: agentCapsOf(manifest, PLANNER_STARTER), tools: Object.keys(manifest.tools) });
  if (!("problem" in read) && read.add.length > 0) { const capped = capProblem(gov, root, read.add.length); if (capped) read = { problem: capped.said }; }
  if ("problem" in read) {
    gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.refused', ?) WHERE id=?").run(read.problem, attempt.id);
    if ((asked.refusals ?? 0) >= REFUSALS) return noChange(gov, root, asked, `The planner's change could not be used: ${read.problem}`);
    return void queueAttempt(gov, { task: root, kind: "plan", agent: attempt.agent, payload: { ...carried(payloadOf(attempt)), replan: { ...asked, refusals: (asked.refusals ?? 0) + 1 } } });
  }
  const proposal = proposalFrom(gov, root, read, asked);
  const empty = nothingChanges(proposal);
  if (asked.reason === "stalled" && empty) return noChange(gov, root, asked, "The planner found nothing to change");
  const planner: Actor = { kind: "agent", id: attempt.agent, attemptId: attempt.id };
  // A direction an API token gave is a person's to allow, whatever the workspace confirms by itself; so is a first plan nobody confirmed.
  const own = !proposal.byToken && (manifest.limits.confirm_plans === "auto" || (empty && !proposal.initial));
  if (own) return applyReplan(gov, root, proposal, planner);
  setState(gov, root, "needs_you", { need: replanNeed(proposal) }, planner);
}

/**
 * No change could be made: a goal that stopped finding anything new asks a person, as it would have; a direction a person is to allow, and a
 * first plan, still wait for one; any other direction reaches the work that runs, and the plan stays.
 */
function noChange(gov: Gov, root: TaskRow, asked: NonNullable<ReturnType<typeof payloadOf>["replan"]>, why: string): void {
  writeNote(gov, root, NOTE_FROM_BRAIN, null, `The plan stays as it is. ${why}.`);
  const goal = taskOf(gov.db, root.id);
  if (asked.reason === "stalled") {
    const need: TaskNeed = { kind: "checkpoint", reason: "stalled", summary: `${asked.summary ?? ""} ${why}.`.trim(), until: null };
    return void setState(gov, goal, "needs_you", { need });
  }
  if (asked.byToken) {
    return void setState(gov, goal, "needs_you", { need: replanNeed({ reason: asked.reason, summary: why, directions: asked.directions, byToken: true, ...(asked.initial ? { initial: true as const } : {}), keep: [], redo: [], drop: [], add: [], moved: [] }) });
  }
  if (asked.initial) return void setState(gov, goal, "needs_you", { need: { kind: "confirm-plan" } });
  deliver(gov, goal);
}

// --- making the change ---

/** A question nobody answered and a wait nobody ended are over for a task whose work starts again or never will. */
export function dropOpen(gov: Gov, taskId: string, why: string): void {
  expireApprovals(gov, { taskId }, why);
  gov.db.prepare("UPDATE tool_calls SET output_json=json_set(output_json, '$.status', 'dropped') WHERE task_id=? AND tool='task.ask' AND json_extract(output_json, '$.status')='waiting'").run(taskId);
  cancelWaits(gov.db, taskId);
}

/** Ends the attempts of a task that are about its work as it was; an approved call is never ended. */
function endAttempts(gov: Gov, taskId: string, why: string, running: boolean): void {
  for (const attempt of gov.db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND kind != 'act'`).all(taskId) as AttemptRow[]) {
    // Work under way that is done again saves where it stands and ends by itself (`askToYield`).
    if (!running && attempt.kind === "work" && attempt.state !== "queued") continue;
    closeAttempt(gov, attempt, "stopped", { reason: "stopped", detail: why, infrastructure: false });
  }
}

/**
 * Does a task again: another round, with why, from the work it last pushed. Its earlier results stay with its attempts. A change of plan is
 * no verdict on that work: no check is recorded, and why is kept on `task.redone`, which the next run is told (`redoneOf`).
 */
function redo(gov: Gov, task: TaskRow, why: string, actor: Actor): void {
  endAttempts(gov, task.id, redoWords(why), false);
  askToYield(gov.db, task.id, "redo");
  dropOpen(gov, task.id, "The plan changed and the task is done again");
  const worked = gov.db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND started_at_ms IS NOT NULL LIMIT 1").get(task.id) !== undefined;
  // What it did outside before this is not done again unasked (tasks/reconcile.ts).
  if (worked) markCarried(gov, task, "task.redone", { title: task.title, round: task.round + 1, why }, actor);
  // The round a change starts costs none of the rounds its check may take.
  gov.db.prepare("UPDATE tasks SET result=NULL, output_json=NULL, max_rounds=max_rounds+? WHERE id=?").run(worked ? 1 : 0, task.id);
  setState(gov, taskOf(gov.db, task.id), "waiting", worked ? { round: task.round + 1 } : {}, actor);
}

/** Whether a change dropped a task that could not end yet, for a call of it whose outcome is unknown. */
export const dropPending = (db: Db, taskId: string): string | undefined => {
  const row = db.prepare("SELECT json_extract(payload_json, '$.why') AS why FROM events WHERE subject=? AND type='task.dropped' ORDER BY seq DESC LIMIT 1").get(`task:${taskId}`) as { why: string } | undefined;
  return row?.why;
};

/** Ends a dropped task, once nothing of it is unknown. */
export function finishDropped(gov: Gov, task: TaskRow, why: string, actor: Actor = SYSTEM): void {
  writeNote(gov, task, NOTE_FROM_BRAIN, null, `Dropped "${task.title}": ${why || "the plan changed"}.`);
  gov.db.prepare("UPDATE tasks SET result=NULL, output_json=NULL WHERE id=?").run(task.id);
  setState(gov, taskOf(gov.db, task.id), "done", { result: SKIPPED }, actor);
}

/** Drops a task: one that never started is taken out of the plan; any other ends as skipped, its record kept. */
function drop(gov: Gov, task: TaskRow, why: string, actor: Actor): void {
  const { db } = gov;
  const untouched = (task.state === "waiting" || task.state === "ready") && !db.prepare("SELECT 1 FROM attempts WHERE task_id=? LIMIT 1").get(task.id) && !db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(task.id);
  if (untouched) {
    db.prepare("DELETE FROM tasks WHERE id=?").run(task.id);
    append(db, { type: "task.removed", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { title: task.title, parentId: task.parent_id }, actor });
    return;
  }
  endAttempts(gov, task.id, "Dropped by a change of the plan", true);
  dropOpen(gov, task.id, "The plan changed and the task is dropped");
  if (openCalls(db, task.id).length > 0) {
    append(db, { type: "task.dropped", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { title: task.title, why }, actor });
    return;
  }
  finishDropped(gov, taskOf(db, task.id), why, actor);
}

const depthOf = (db: Db, task: TaskRow): number => (task.parent_id === null ? 0 : 1 + depthOf(db, taskOf(db, task.parent_id)));

/** Why a task is done again, as the planner said it or as what it builds on says. */
const whyOf = (step: ReplanStep): string => step.why || (step.because ? `it builds on "${step.because}", which changed` : "the plan changed");

/** Makes a change of a goal's plan, reading each task as it is now. */
function applyReplan(gov: Gov, root: TaskRow, proposal: Replan, actor: Actor): void {
  const { db } = gov;
  const find = (id: string): TaskRow | undefined => db.prepare("SELECT * FROM tasks WHERE id=? AND root_id=?").get(id, root.id) as TaskRow | undefined;
  const touched: string[] = [];
  const dropped = proposal.drop.flatMap((step) => { const task = find(step.id); return task ? [{ task, why: step.why ?? "" }] : []; })
    .sort((a, b) => depthOf(db, b.task) - depthOf(db, a.task));
  for (const { task, why } of dropped) {
    if (task.parent_id !== null) touched.push(task.parent_id);
    drop(gov, find(task.id) as TaskRow, why, actor);
  }
  for (const step of proposal.redo) {
    const task = find(step.id);
    if (!task) continue;
    const why = whyOf(step);
    if (step.goal !== undefined || step.to !== undefined) {
      db.prepare("UPDATE tasks SET goal=?, agent=?, updated_at_ms=?, version=version+1 WHERE id=?").run(step.goal ?? task.goal, task.agent === null ? null : (step.to ?? task.agent), gov.clock.nowMs(), task.id);
      append(db, { type: "task.edited", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { title: null, agent: step.to ?? null, after: null, goal: step.goal !== undefined }, actor });
    }
    if (step.started || started(db, task)) redo(gov, taskOf(db, task.id), why, actor);
    // One that never ran is only promoted again, with its new words.
    else if (task.state === "ready") setState(gov, taskOf(db, task.id), "waiting", {}, actor);
    if (task.parent_id !== null) touched.push(task.parent_id);
  }
  // A group over a task that is done again goes on until its tasks are done again.
  for (const id of touched) {
    for (let task = find(id); task && task.parent_id !== null; task = find(task.parent_id)) {
      if ((task.agent === null || task.for_each !== null) && (task.state === "done" || task.state === "needs_you")) {
        db.prepare("UPDATE tasks SET result=NULL, output_json=NULL WHERE id=?").run(task.id);
        setState(gov, taskOf(db, task.id), "running", {}, actor);
      }
    }
  }
  const byName = new Map(tasksUnder(db, root.id).flatMap((task) => [[task.title, task.id], [task.id, task.id]] as const));
  for (const planned of proposal.add) {
    const task = insertTask(gov, actor, { workspaceId: root.workspace_id, parent: taskOf(db, root.id), snapshotDigest: root.snapshot_digest, title: planned.title, goal: planned.goal, agent: planned.agent, state: "waiting", createdBy: root.created_by, after: planned.after.flatMap((name) => byName.get(name) ?? []), starter: PLANNER_STARTER });
    byName.set(planned.title, task.id);
    byName.set(task.id, task.id);
  }
  const goal = taskOf(db, root.id);
  if (goal.state === "needs_you") setState(gov, goal, goal.agent === null ? "running" : "waiting", {}, actor);
  const names = (steps: ReadonlyArray<{ readonly title: string }>): string[] => steps.map((step) => step.title);
  append(db, { type: "task.replanned", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, reason: proposal.reason, summary: proposal.summary, kept: names(proposal.keep), redone: names(proposal.redo), dropped: names(proposal.drop), added: names(proposal.add) }, actor });
  writeNote(gov, root, NOTE_FROM_BRAIN, null, said(proposal));
  if (proposal.reason === "stalled") startCountAgain(gov, taskOf(db, root.id));
  // The work that goes on as it was hears the direction where nothing of the plan changed, and so does a goal that is also one agent's own work.
  if (root.agent !== null || (proposal.reason === "direction" && nothingChanges(proposal))) deliver(gov, taskOf(db, root.id));
}

/** What a change came to, for the goal's shared notes: every agent of the goal reads it. */
function said(proposal: Replan): string {
  if (nothingChanges(proposal)) return `The plan stays as it is: ${proposal.summary || "the direction changes no task"}.`;
  const list = (title: string, lines: readonly string[]): string[] => (lines.length > 0 ? [`${title}: ${lines.join("; ")}.`] : []);
  const effects = [...proposal.redo, ...proposal.drop].flatMap((step) => step.effects).map(effectSaid);
  return [
    `The plan was changed. ${proposal.summary}`.trim(),
    ...list("Kept", proposal.keep.map((step) => step.title)), ...list("Done again", proposal.redo.map((step) => `${step.title} (${whyOf(step).replace(/[.\s]+$/u, "")})`)), ...list("Dropped", proposal.drop.map((step) => step.title)), ...list("Added", proposal.add.map((task) => task.title)),
    ...list("Done already and not undone", [...effects.slice(0, EFFECTS_SHOWN), ...(effects.length > EFFECTS_SHOWN ? [`and ${effects.length - EFFECTS_SHOWN} more`] : [])]),
  ].join("\n");
}

/** A person confirms a proposed change, or sets it aside: the directions it answered are then read by no run. */
export function decideReplan(gov: Gov, root: TaskRow, proposal: Replan, discard: boolean, by: string, actor: Actor): void {
  const { db } = gov;
  const alone = !hasSteps(db, root.id);
  // A person looked at the goal and answered: its count of tokens without new evidence starts again.
  startCountAgain(gov, root);
  if (discard) {
    append(db, { type: "task.discarded", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, directions: [...proposal.directions] }, actor });
    writeNote(gov, root, NOTE_FROM_BRAIN, null, `${by} set the proposed change aside: the plan stays as it was.`);
    if (proposal.initial) return void setState(gov, root, "needs_you", { need: { kind: "confirm-plan" } }, actor);
    if (alone) return resumeOwnWork(gov, root, false, actor);
    setState(gov, root, root.agent === null ? "running" : "waiting", {}, actor);
    return;
  }
  // A person read it: what an API token asked is theirs now.
  if (proposal.byToken) append(db, { type: "task.allowed", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, directions: [...proposal.directions] }, actor });
  if (alone) return resumeOwnWork(gov, root, true, actor);
  applyReplan(gov, root, proposal, actor);
}
