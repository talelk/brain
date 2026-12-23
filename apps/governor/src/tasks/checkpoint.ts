import { CHECKPOINT, GOAL_LIMITS, type TaskNeed } from "@brain/contracts";
import { SPENT } from "./states";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { manifestOf } from "../workspace/store";
import { amount, budgetNeed, budgetRootOf, exhausted, GOAL_SCOPE, goalOf, oneGoal, type Goal, type Hit } from "./budget";
import { progressOf, progressWords, stagnationOf, startCountAgain } from "./progress";
import { advanceReconcile } from "./reconcile";
import { storageNeed, storageStop } from "./storage";
import { mayReplanStalled, openReplan, replanOpen } from "./replan";
import { NOTE_FROM_BRAIN, directionAuthor, isReplay, MODEL_ATTEMPT, needOf, taskOf, writeNote, type AttemptRow, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { setState } from "./store";
import { COST } from "../sql";
import { costWords } from "../trust/usage";

/**
 * A goal pauses for a person (docs/model.md, "Checkpoints"): as its Play or `[limits]` says, when one of its limits or its storage is used up,
 * and when it has used many tokens without finding anything new.
 */
const HOUR_MS = 3_600_000;
const WAITING = "state='needs_you' AND json_extract(needs_json, '$.kind')='checkpoint'";
/** The tasks `t` of the goals named by a JSON list of root ids, read goal by goal along `tasks_root`. */
const OF_GOALS = "json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value";
/** The goals with a checkpoint nobody answered in time: what the timer looks for, along `tasks_needs_you`. */
export const DUE_CHECKPOINTS = `SELECT DISTINCT root_id AS id FROM tasks INDEXED BY tasks_needs_you WHERE ${WAITING} AND json_extract(needs_json, '$.until') <= ?`;
const spentNeed = (need: TaskNeed | null): boolean => need?.kind === "checkpoint" && need.reason === "budget" && (GOAL_LIMITS as readonly string[]).includes(need.limit ?? "");
/** A checkpoint for want of room for the goal's files. */
const FULL = "json_extract(needs_json, '$.limit')='storage'";
/** The checkpoints that hold a whole goal: its schedule's, a used-up limit's or storage's, and the one of a goal that found nothing new. */
const HOLDS_GOAL = `(json_extract(needs_json, '$.reason')='scheduled' OR (${SPENT}) OR ${FULL} OR (json_extract(needs_json, '$.reason')='stalled' AND json_type(needs_json, '$.used') IS NOT NULL))`;

/** How the goal is set to pause: hours or work attempts; null when it is not. */
function settingOf(gov: Gov, root: TaskRow): { hours: number | null; rounds: number | null; timeoutHours: number } | null {
  // A replay pauses for nobody.
  if (isReplay(root)) return null;
  const manifest = manifestOf(gov, root.snapshot_digest);
  const text = root.play !== null ? manifest.plays[root.play]?.checkpoint : manifest.limits.checkpoint;
  const found = text === undefined ? null : CHECKPOINT.exec(text);
  if (!found) return null;
  const n = Number(found[1]);
  return { hours: found[2] === "h" ? n : null, rounds: found[2] === "h" ? null : n, timeoutHours: Number.parseInt(manifest.limits.checkpoint_timeout, 10) };
}

/** The work attempts the goal has made in all: each slice of a long task is one. */
const attemptsOf = (gov: Gov, root: TaskRow): number =>
  (gov.db.prepare("SELECT COUNT(*) AS n FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work'").get(root.id) as { n: number }).n;

/** When the goal last continued from a checkpoint (or started), and how many work attempts it had made then. */
export function sinceOf(gov: Gov, root: TaskRow): { at: number; attempts: number } {
  const last = gov.db.prepare("SELECT created_at_ms AS at, payload_json AS payload FROM events WHERE subject=? AND type='task.checkpointed' ORDER BY seq DESC LIMIT 1").get(`task:${root.id}`) as { at: number; payload: string } | undefined;
  return last ? { at: last.at, attempts: (JSON.parse(last.payload) as { attempts: number }).attempts } : { at: root.created_at_ms, attempts: 0 };
}

/**
 * Called before a ready task is started. True when it must not start: its goal has a checkpoint open that holds all of it, or is due one, in
 * which case this task becomes the one that needs a person (the others of the goal wait, ready, until it is answered).
 */
export function holdForCheckpoint(gov: Gov, task: TaskRow): boolean {
  const root = taskOf(gov.db, task.root_id);
  if (gov.db.prepare(`SELECT 1 FROM tasks WHERE root_id=? AND ${WAITING} AND ${HOLDS_GOAL}`).get(root.id)) return true;
  const full = storageStop(gov, root);
  if (full) {
    setState(gov, task, "needs_you", { need: storageNeed(full) });
    return true;
  }
  const stalled = stagnationOf(gov, root);
  // While its plan is being changed the goal already has a question open: what would run again waits for that answer, with no second one.
  if (stalled && replanOpen(gov.db, root.id)) return true;
  // The one place a stalled goal is stopped before more of it runs: a planned goal that confirms plans by itself has its plan changed first.
  if (stalled) {
    const found = `The goal has used ${stalled.tokens.toLocaleString("en-US")} tokens since it last found anything new: no file changed, no call answered with anything new and no check passed. ${progressWords(progressOf(gov, root))}`;
    if (mayReplanStalled(gov, root)) {
      startCountAgain(gov, root);
      openReplan(gov, root, { reason: "stalled", directions: [], summary: `${found}${latestNote(gov, root)}` });
      return true;
    }
    const summary = `${found} Continue, change the goal or stop it.${latestNote(gov, root)}`;
    setState(gov, task, "needs_you", { need: { kind: "checkpoint", reason: "stalled", summary, until: null, value: stalled.threshold, used: stalled.tokens } });
    return true;
  }
  const setting = settingOf(gov, root);
  if (!setting) return false;
  const now = gov.clock.nowMs();
  const since = sinceOf(gov, root);
  const attempts = attemptsOf(gov, root) - since.attempts;
  const hours = (now - since.at) / HOUR_MS;
  if (!((setting.hours !== null && hours >= setting.hours) || (setting.rounds !== null && attempts >= setting.rounds))) return false;
  const summary = `Since ${new Date(since.at).toISOString().slice(0, 16).replace("T", " ")} UTC: ${attempts} work attempt${attempts === 1 ? "" : "s"}, ${hours.toFixed(1)} hours, ${costWords(spentOn(gov, root))} spent on the goal in all. ${progressWords(progressOf(gov, root))}${latestNote(gov, root)}`;
  setState(gov, task, "needs_you", { need: { kind: "checkpoint", reason: "scheduled", summary, until: now + setting.timeoutHours * HOUR_MS, since: { at: since.at, runs: attempts, ms: now - since.at } } });
  return true;
}

const spentOn = (gov: Gov, root: TaskRow): number => (gov.db.prepare(`SELECT COALESCE(SUM(${COST}), 0) AS n FROM usage u JOIN tasks t ON t.id=u.task_id WHERE t.root_id=?`).get(root.id) as { n: number }).n;
export const latestNote = (gov: Gov, root: Pick<TaskRow, "id">): string => {
  const note = gov.db.prepare("SELECT text FROM notes WHERE root_id=? ORDER BY id DESC LIMIT 1").get(root.id) as { text: string } | undefined;
  return note ? ` Latest note: ${note.text.slice(0, 400)}` : "";
};

/** A task goes on from its checkpoint: running while an attempt of it is queued or runs, waiting when its copies are still to be made, else ready. */
function resume(gov: Gov, task: TaskRow): void {
  if (gov.db.prepare(`SELECT 1 FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND kind != 'act'`).get(task.id)) setState(gov, task, "running");
  else if (task.for_each !== null && !gov.db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(task.id)) setState(gov, task, "waiting");
  // A goal that groups its tasks has no work of its own: it goes on by following them, which queues its check again.
  else if (task.agent === null && gov.db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(task.id)) setState(gov, task, "running");
  else setState(gov, task, "ready");
  // A call that became unknown while the checkpoint was open is asked about, or settled, now.
  advanceReconcile(gov, taskOf(gov.db, task.id));
}

/** The tasks of a goal's scope that wait at a checkpoint its used-up limit opened. */
const spentIn = (gov: Gov, rootId: string): TaskRow[] =>
  gov.db.prepare(`${GOAL_SCOPE} SELECT t.* FROM goals CROSS JOIN tasks t ON t.root_id = goals.id WHERE ${SPENT} AND t.state='needs_you'`).all(oneGoal(rootId)) as TaskRow[];

/**
 * A person answers a checkpoint: the clock restarts, and a changed goal is written as a note every attempt of the goal reads. One a limit
 * opened is answered for every task of the goals that count against it.
 */
export function continueCheckpoint(gov: Gov, task: TaskRow, by: string, goal: string | undefined): void {
  const { db } = gov;
  const root = taskOf(db, task.root_id);
  // A changed goal is a direction: every later run of the goal reads it.
  if (goal !== undefined) writeNote(gov, root, directionAuthor(by), null, `Checkpoint: the goal is now: ${goal}`);
  append(db, { type: "task.checkpointed", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { changed: goal !== undefined, title: root.title, attempts: attemptsOf(gov, root) }, actor: SYSTEM });
  startCountAgain(gov, root);
  const waiting = spentNeed(needOf(task)) ? spentIn(gov, budgetRootOf(db, task).id) : db.prepare(`SELECT * FROM tasks WHERE root_id=? AND ${WAITING}`).all(root.id) as TaskRow[];
  for (const held of waiting) resume(gov, held);
}

/** Stops every one of these goals whose checkpoint nobody answered in time, saying why. Returns how many. */
export function expireCheckpoints(gov: Gov, goals: readonly string[], stop: (root: TaskRow) => void): number {
  const now = gov.clock.nowMs();
  let n = 0;
  for (const task of gov.db.prepare(`SELECT t.* FROM ${OF_GOALS} WHERE ${WAITING}`).all(JSON.stringify(goals)) as TaskRow[]) {
    const need = needOf(task);
    if (need?.kind !== "checkpoint" || need.until === null || need.until > now) continue;
    const root = taskOf(gov.db, task.root_id);
    if (root.state === "stopped") continue;
    const reason = `Stopped: nobody answered the checkpoint within ${manifestOf(gov, root.snapshot_digest).limits.checkpoint_timeout}.`;
    writeNote(gov, root, NOTE_FROM_BRAIN, null, reason);
    append(gov.db, { type: "task.checkpoint_expired", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, reason }, actor: SYSTEM });
    stop(root);
    setState(gov, taskOf(gov.db, root.id), "stopped", { result: reason });
    n += 1;
  }
  return n;
}

/**
 * Holds those of these goals that an upload found no room in and that still have work queued, and lets go those that have room again (an
 * admin raised the limit in the file). True when something changed.
 */
export function holdStorage(gov: Gov, goals: readonly string[]): boolean {
  const { db } = gov;
  const named = JSON.stringify(goals);
  let changed = false;
  for (const task of db.prepare(`SELECT t.* FROM ${OF_GOALS} WHERE t.state='needs_you' AND ${FULL}`).all(named) as TaskRow[]) {
    if (storageStop(gov, taskOf(db, task.root_id))) continue;
    resume(gov, taskOf(db, task.id));
    changed = true;
  }
  const queued = db.prepare(`SELECT t.root_id AS root, MIN(t.id) AS task FROM ${OF_GOALS} CROSS JOIN attempts a ON a.task_id = t.id WHERE +a.state='queued' AND ${MODEL_ATTEMPT} AND t.state IN ('ready','running') GROUP BY t.root_id`).all(named) as Array<{ root: string; task: string }>;
  for (const one of queued) {
    const full = storageStop(gov, taskOf(db, one.root));
    if (!full || db.prepare(`SELECT 1 FROM tasks WHERE root_id=? AND ${WAITING} AND ${HOLDS_GOAL}`).get(one.root)) continue;
    setState(gov, taskOf(db, one.task), "needs_you", { need: storageNeed(full) });
    changed = true;
  }
  return changed;
}

/** The words of a checkpoint a used-up limit opens. */
export const spentSummary = (gov: Gov, goal: Goal, hit: Hit): string =>
  `The goal has used ${amount(hit.name, hit.used)} of the ${amount(hit.name, hit.value)} it may use (${hit.name.slice("goal.".length).replace("_", " ")}). Nothing more of it starts until that limit is raised.${latestNote(gov, goal.root)}`;

interface Open { readonly goal: Goal; readonly queued: AttemptRow[]; readonly running: AttemptRow[] }

/**
 * Holds those of these goals that have used up a limit (docs/model.md, "The limits of a goal"), and lets go those that have not any more.
 * When a limit of time is passed, `cut` ends what still runs. One task of a goal that has work waiting needs a person; each goal with a limit
 * is read once. `goals` are all the goals that count against one limit or none (tasks/budget.ts, `GOAL_SCOPE`). True when something changed.
 */
export function holdBudgets(gov: Gov, goals: readonly string[], cut: (attempt: AttemptRow, hit: Hit) => void): boolean {
  const { db } = gov;
  const now = gov.clock.nowMs();
  const named = JSON.stringify(goals);
  const attempts = db.prepare(`SELECT a.*, t.root_id FROM ${OF_GOALS} CROSS JOIN attempts a ON a.task_id = t.id WHERE +a.state IN ${ACTIVE_ATTEMPT} AND ${MODEL_ATTEMPT} ORDER BY a.created_at_ms, a.rowid`).all(named) as Array<AttemptRow & { root_id: string }>;
  const held = db.prepare(`SELECT t.* FROM ${OF_GOALS} WHERE t.state='needs_you' AND ${SPENT}`).all(named) as TaskRow[];
  const known = new Map<string, Goal | null>();
  const open = new Map<string, Open>();
  for (const attempt of attempts) {
    const goal = goalOf(gov, attempt, now, known);
    if (!goal) continue;
    const entry = open.get(goal.root.id) ?? { goal, queued: [], running: [] };
    open.set(goal.root.id, entry);
    (attempt.state === "queued" ? entry.queued : entry.running).push(attempt);
  }
  let changed = false;
  for (const task of held) {
    const goal = goalOf(gov, task, now, known);
    if (goal && exhausted(goal, goal.used)) continue;
    // The limit was raised, or taken away: what it held goes on by itself.
    resume(gov, taskOf(db, task.id));
    changed = true;
  }
  for (const { goal, queued, running } of open.values()) {
    const hit = exhausted(goal, goal.used);
    if (!hit) continue;
    const cutShort: AttemptRow[] = [];
    // A limit of time is passed while attempts run: they are ended. Money and tokens are held at the model gateway, call by call.
    if ((hit.kind === "activeMs" || hit.kind === "elapsedMs") && goal.used[hit.kind] >= goal.limits[hit.kind]) {
      for (const attempt of running) { cut(attempt, hit); cutShort.push(attempt); changed = true; }
    }
    if (spentIn(gov, goal.root.id).length > 0) continue;
    for (const attempt of [...queued, ...cutShort]) {
      const task = taskOf(db, attempt.task_id);
      if (task.state !== "running" && task.state !== "ready") continue;
      setState(gov, task, "needs_you", { need: budgetNeed(hit, spentSummary(gov, goal, hit)) });
      changed = true;
      break;
    }
  }
  return changed;
}
