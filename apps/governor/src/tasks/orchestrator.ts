import { ATTEMPT_COMPLETED_EVENT, BrainError, hasGoalCheck, MAX_ATTEMPTS, SET_UP_AGENT, type Actor, type AttemptFailure, type JsonValue, type LimitHit, type Outcome, type TaskNeed, type VerificationRow, type YieldReason } from "@brain/contracts";
import { PLANNER_STARTER } from "./starters";
import { resourcesOf } from "../attempts/placement";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { expireApprovals } from "../trust/approvals";
import { linkArtifact, putArtifact } from "../trust/artifacts";
import { settleUsage } from "../trust/usage";
import { manifestOf } from "../workspace/store";
import { budgetNeed, budgetRootOf, capProblem, GOAL_SCOPE, oneGoal, waitsForBudget, type Hit } from "./budget";
import { expireCheckpoints, holdBudgets, holdForCheckpoint, holdStorage } from "./checkpoint";
import { closeHealed, healFailed } from "./heal";
import { noteProgress, startCountAgain } from "./progress";
import { judgeSlice, roundSpent, slicesSpent } from "./slices";
import { closeSuperseded } from "./superseded";
import { approvedBy, isSetUp } from "./setup";
import { revertedBy } from "./optimize";
import { leftOutOfCheck } from "./sample";
import { afterCheck, missingMemory, answerFile, blockedReason, claimedFiles, unkeptClaim, afterPersonCheck, afterWork, checkerOf, doers, groupOutcome, promote, readJudgement, readPlan, readVerdict, passes, renderGoal, recoveryOf, judgeGoal, readRows, repeats, unchanged, verificationFindings, ANSWER_TRIES, SKIPPED, type RecoveryHistory, type Verdict, type WorkFacts, type WorkState } from "./decide";
import { advanceReconcile, endCalls, openCalls, redoneOf, resolveUnknown, settledBy } from "./reconcile";
import { attemptOf, carried, failureOf, isReplay, isRunGoal, json, needOf, payloadOf, scopeOf, settingsOf, stepOf, taskOf, TERMINAL, type AttemptRow, type TaskRow, NOTE_FROM_BRAIN, writeNote } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { agentCapsOf, agentsOf, createPlanned, insertTask, queueAttempt, setState, writeOutcome } from "./store";
import { acceptedOfGoal, GOAL_CHECKER, deliverableRows, deliverablesOf, lastCheck, outcomeOfGoal, outcomeView } from "./outcome";
import { verificationOf } from "./verify";
import { checkEnded, openWait, queueWaiting } from "./wait";
import { dropPending, finishDropped, hasSteps, replanEnded, replanHolds, replanOpen, setAsideHeld } from "./replan";
import { directionsAfter } from "./steer";
import { isCase } from "../evaluation/case";
import { replaysOf, settleReplays, verifyExpected } from "../evaluation/run";
import { draftsOf } from "../attempts/drafts";

/**
 * The orchestrator (docs/architecture.md section 5): it reads the facts, asks `decide.ts` what follows, and writes that. `settle` runs
 * inside the transaction of every change to a goal's work, and on a timer for the goals something is due for (tick.ts); `attemptEnded` runs
 * when an attempt reaches its end.
 */

/** How many times a plan that cannot be used is made again before the goal fails. */
const REPLANS = 2;
const PLANNER = "planner";
const NOTHING_CHANGED = "No change of the workspace's files was made. Read the answer, then accept it or say what you want instead.";
const NOT_REVERTED = "The change that made work worse was not taken back. Read the answer, then accept it or change the files yourself.";
/** A goal whose work is that of its sub-tasks: what is checked as a whole. */
const isGroupGoal = (task: TaskRow): boolean => task.parent_id === null && task.agent === null;

const undone = "SELECT 1 FROM task_deps d JOIN tasks t ON t.id = d.waits_for WHERE d.task_id=? AND t.state != 'done' LIMIT 1";
const brokenChild = "SELECT id FROM tasks WHERE parent_id=? AND state IN ('failed','stopped') ORDER BY position LIMIT 1";
const activeAttempts = (gov: Gov, taskId: string, kind?: string): number =>
  (gov.db.prepare(`SELECT COUNT(*) AS n FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND (? IS NULL OR kind=?)`).get(taskId, kind ?? null, kind ?? null) as { n: number }).n;

/** A waiting task: needs a person when a sub-task of it broke, and moves on once everything it waits for is done. True when it changed. */
function advanceWaiting(gov: Gov, task: TaskRow): boolean {
  const { db } = gov;
  // While the plan of its goal is being changed, nothing of it moves on.
  if (task.parent_id !== null && replanOpen(db, task.root_id)) return false;
  if (task.parent_id !== null) {
    const parent = taskOf(db, task.parent_id);
    if (TERMINAL.includes(parent.state) || needOf(parent)?.kind === "confirm-plan") return false;
  }
  const broken = db.prepare(brokenChild).get(task.id) as { id: string } | undefined;
  if (broken) {
    setState(gov, task, "needs_you", { need: { kind: "failed-subtask", taskId: broken.id } });
    return true;
  }
  if (db.prepare(undone).get(task.id)) return false;
  const step = stepOf(gov, task);
  // An evaluation case is no knowledge a step can need: no agent reads it.
  const absent = missingMemory(step?.requires ?? [], manifestOf(gov, task.snapshot_digest).memory.filter((entry) => !isCase(entry)).map((entry) => entry.name));
  if (absent !== undefined) {
    writeNote(gov, task, NOTE_FROM_BRAIN, null, `Skipped ${step?.id}: the workspace has no memory entry "${absent}", which this step requires.`);
    setState(gov, task, "done", { result: SKIPPED });
    return true;
  }
  const scope = scopeOf(db, task);
  const next = promote({ agent: task.agent, when: task.when_expr, forEach: task.for_each }, scope);
  if (next.to === "skipped") setState(gov, task, "done", { result: SKIPPED });
  // A goal still as its Play wrote it gets the results it names filled in; one a person rewrote keeps their words.
  else if (next.to === "ready") setState(gov, task, "ready", step?.goal !== undefined && renderGoal(step.goal, scope, true) === task.goal ? { goal: renderGoal(step.goal, scope) } : {});
  else if (next.to === "running") setState(gov, task, "running");
  else {
    // One copy per item, each waiting for what the step waits for, so it is given the same results and working-copy changes.
    const after = (db.prepare("SELECT waits_for FROM task_deps WHERE task_id=?").all(task.id) as Array<{ waits_for: string }>).map((row) => row.waits_for);
    if (!step) throw new Error(`task ${task.id} has for_each but no step`);
    // More copies than the goal may have: a person decides, by raising the cap or stopping the goal.
    const capped = capProblem(gov, task, next.items.length);
    if (capped) {
      setState(gov, task, "needs_you", { need: budgetNeed(capped, `"${task.title}" would make one task for each of ${next.items.length} items. ${capped.said}. Raise it in brain.toml and continue, or stop the goal.`) });
      return true;
    }
    // Words a person or a change of the plan gave the step stand for every copy, in place of the Play's.
    const words = step.goal !== undefined && renderGoal(step.goal, scope, true) === task.goal ? step.goal : task.goal;
    for (const [index, value] of next.items.entries()) {
      const named = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { readonly [key: string]: JsonValue })["title"] : undefined;
      insertTask(gov, SYSTEM, {
        workspaceId: task.workspace_id, parent: task, snapshotDigest: task.snapshot_digest, title: typeof named === "string" && named.trim() !== "" ? named.slice(0, 200) : `${step.id} ${index + 1}`,
        goal: renderGoal(words, { ...scope, item: value }), agent: step.agent ?? null, state: "waiting", createdBy: task.created_by, position: index, step, item: { index, value }, after,
      });
    }
    setState(gov, task, "running");
  }
  return true;
}

/** A task that groups sub-tasks follows them; a task whose own sub-task broke comes back once it is retried or removed. True when it changed. */
function followSubtasks(gov: Gov, task: TaskRow): boolean {
  const need = needOf(task);
  if (task.state === "needs_you" && need?.kind !== "failed-subtask") return false;
  // Nor is a goal judged done, or checked, while its plan is being changed.
  if (replanOpen(gov.db, task.root_id)) return false;
  if (task.agent !== null) {
    if (task.state !== "needs_you" || gov.db.prepare(brokenChild).get(task.id)) return false;
    setState(gov, task, "waiting");
    return true;
  }
  const children = gov.db.prepare("SELECT id, state, result FROM tasks WHERE parent_id=? ORDER BY position").all(task.id) as Array<{ id: string; state: TaskRow["state"]; result: string | null }>;
  if (children.length === 0 && activeAttempts(gov, task.id) > 0) return false;
  const outcome = groupOutcome(children, task.for_each !== null);
  if (outcome.state === "done" && advanceReconcile(gov, task)) return false;
  if (outcome.state === "done" && isReplay(task)) {
    const expected = verifyExpected(gov, task);
    if (expected !== "over") return expected === "queued";
  }
  if (outcome.state === "done") {
    const contract = task.parent_id === null ? outcomeOfGoal(gov.db, task.id) : null;
    if (contract && hasGoalCheck(contract)) return checkGoal(gov, task, contract, outcome.result);
    setState(gov, task, "done", { result: outcome.result });
  }
  else if (outcome.state === "needs_you" && (need?.kind !== "failed-subtask" || need.taskId !== outcome.need.taskId)) setState(gov, task, "needs_you", { need: outcome.need });
  else if (outcome.state === "running" && task.state === "needs_you") setState(gov, task, "running");
  else return false;
  return true;
}

/**
 * A goal whose tasks are all done and whose outcome says what must hold is checked as a whole before it is done: its deliverables by code,
 * then its criteria by the checker, over the results its tasks were accepted with. True when something changed.
 */
function checkGoal(gov: Gov, task: TaskRow, contract: Outcome, result: string): boolean {
  if (lastCheck(gov.db, task.id, task.round)?.pass === 1) {
    setState(gov, task, "done", { result });
    return true;
  }
  if (activeAttempts(gov, task.id) > 0) {
    // A sub-task that broke was tried again while the check still waited to run.
    if (task.state !== "needs_you") return false;
    setState(gov, task, "running");
    return true;
  }
  const goal = setState(gov, task, "running", { result });
  const accepted = acceptedOfGoal(gov.db, goal.id);
  const rows = deliverableRows(deliverablesOf(gov.db, contract, accepted));
  const missing = rows.filter((row) => !row.pass);
  if (missing.length > 0) {
    const findings = verificationFindings(rows);
    recordBrainCheck(gov, goal, { attemptId: null, pass: false, findings, rows });
    afterGoalFail(gov, goal, { pass: false, score: 0, findings }, unchanged);
  } else if (contract.acceptance.length === 0) {
    recordBrainCheck(gov, goal, { attemptId: null, pass: true, findings: verificationFindings(rows), rows });
    finish(gov, goal);
  } else {
    // Never by an agent that did any of the work it would judge.
    const agents = agentsOf(manifestOf(gov, goal.snapshot_digest));
    const produced = accepted.some((id) => attemptOf(gov.db, id).agent === GOAL_CHECKER);
    if (!agents.has(GOAL_CHECKER) || produced) needsPerson(gov, goal, { kind: "check", findings: "" });
    else queueAttempt(gov, { task: goal, kind: "check", agent: GOAL_CHECKER, payload: { review: accepted, goal: { criteria: contract.acceptance }, ...(rows.length > 0 ? { verification: rows } : {}) } });
  }
  return true;
}

/** A goal that did not meet its outcome gets tasks for what is missing, until its rounds are used up or the check says the same again. */
function afterGoalFail(gov: Gov, goal: TaskRow, verdict: Verdict, same: (previous: string | undefined, current: string) => boolean): void {
  // A replay is scored on what it did: no work is planned to make up for it.
  const decision = afterCheck({ maxRounds: isReplay(goal) ? goal.round : goal.max_rounds, targetScore: null, approve: false, round: goal.round }, { ...verdict, pass: false }, previousFindings(gov, goal.id), same);
  if (decision.next === "needs") needsPerson(gov, goal, decision.need);
  else if (decision.next === "again" && !followUp(gov, goal, decision.round)) needsPerson(gov, goal, { kind: "check", findings: `${verdict.findings}\n\nThis workspace has no planner agent, so no task was added for it.` });
}

/** Queues the planner to add the tasks that close what a check of the goal found; false when the workspace has none. */
function followUp(gov: Gov, goal: TaskRow, round: number, actor?: Actor): boolean {
  if (!manifestOf(gov, goal.snapshot_digest).agents[PLANNER]) return false;
  queueAttempt(gov, { task: setState(gov, goal, "running", { round }, actor), kind: "plan", agent: PLANNER, payload: { followUp: true } });
  return true;
}

/** A yield that hands the work back as it is: it goes on from its save point, as no new try. */
const givenBack = (reason: YieldReason | undefined): boolean => reason === "drain" || reason === "steer" || reason === "pause";

/** Queues the work of every ready task that has none queued. How many run at once, and in which order, is decided when a runner claims (tasks/queue.ts). */
function startReady(gov: Gov, ready: readonly TaskRow[]): void {
  const latest = gov.db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind='work' AND round=? AND candidate IS ? ORDER BY rowid DESC LIMIT 1");
  for (const task of ready) {
    if (activeAttempts(gov, task.id) > 0 || replanHolds(gov.db, task) || holdForCheckpoint(gov, task)) continue;
    const settings = settingsOf(task);
    // A task that waits for something outside is queued for when its wait ends, or as the check that looks for it.
    const wait = openWait(gov.db, task.id);
    if (wait) {
      queueWaiting(gov, task, wait);
      continue;
    }
    const doing = doers(settings).map((agent, index) => {
      const candidate = settings.candidates === null ? null : index;
      return { agent, candidate, last: latest.get(task.id, task.round, candidate) as AttemptRow | undefined };
    });
    // Of several candidates, those whose work waits to go on are queued alone: the others have come to their end.
    const goingOn = settings.candidates !== null && doing.some((one) => one.last?.state === "held");
    for (const { agent, candidate, last } of doing) {
      if (goingOn && last?.state !== "held") continue;
      // Work given back (a stopping runner, a direction, a pause), or held by a budget, is no new try: it keeps the count of the one it goes on from, and what was tried.
      const on = last && ((last.state === "held" && givenBack(payloadOf(last).yield?.reason)) || (last.state !== "succeeded" && waitsForBudget(failureOf(last)))) ? last : undefined;
      const recovery = on && payloadOf(on).recovery;
      queueAttempt(gov, { task, kind: "work", agent, candidate, tries: on?.tries ?? 0, ...(recovery ? { payload: { recovery } } : {}) });
    }
    // Work queued on a task with a call still unknown (one tried again by a person) waits while that is settled.
    advanceReconcile(gov, taskOf(gov.db, task.id));
  }
}

/** The tasks of one goal that have not ended, oldest first, read along `tasks_root`. */
const openTasks = (gov: Gov, rootId: string): TaskRow[] =>
  gov.db.prepare("SELECT * FROM tasks WHERE root_id=? AND state IN ('waiting','ready','running','needs_you') ORDER BY +rowid").all(rootId) as TaskRow[];

/** Brings one goal's tasks to rest: promotes what can start, makes the copies of `for_each` steps, follows sub-tasks up to their parents, and queues work. */
function restGoal(gov: Gov, rootId: string): void {
  let open = openTasks(gov, rootId);
  for (let pass = 0; pass < 10_000 && open.length > 0; pass += 1) {
    let changed = false;
    // Sub-tasks are older than what waits for them and younger than their parent: deepest first lets one pass carry a result all the way up.
    for (const { id } of [...open].reverse()) {
      const task = taskOf(gov.db, id);
      if (task.state === "waiting") changed = advanceWaiting(gov, task) || changed;
      else if (task.state === "needs_you" || (task.state === "running" && task.agent === null)) changed = followSubtasks(gov, task) || changed;
    }
    if (!changed) break;
    open = openTasks(gov, rootId);
  }
  startReady(gov, openTasks(gov, rootId).filter((task) => task.state === "ready" && task.agent !== null));
}
const rest = (gov: Gov, goals: readonly string[]): void => { for (const goal of goals) restGoal(gov, goal); };

/** The goal whose limits a goal counts against, and every goal that counts against them with it: what a change of one of them can move. */
function goalsWith(gov: Gov, rootId: string): string[] {
  const budget = budgetRootOf(gov.db, taskOf(gov.db, rootId));
  return (gov.db.prepare(`${GOAL_SCOPE} SELECT id FROM goals`).all(oneGoal(budget.id)) as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Brings one goal to rest after something of it changed, with the goals that count against the same limits (those that look into it, replay
 * for it or try its proposals, and the one it looks into), and closes the older identical goals its results made useless. It reads those goals
 * alone, never the workspace's other work. Returns the goals it looked at.
 */
export function settle(gov: Gov, rootId: string): readonly string[] {
  const workspaceId = taskOf(gov.db, rootId).workspace_id;
  let goals = goalsWith(gov, rootId);
  rest(gov, goals);
  const expired = expireCheckpoints(gov, goals, (root) => void stopTask(gov, root, SYSTEM));
  if (closeSuperseded(gov, workspaceId, goals, stopTask) + closeHealed(gov, goals, stopTask) + expired > 0) rest(gov, goals);
  const held = holdBudgets(gov, goals, (attempt, hit) => cutByGoal(gov, attempt, hit));
  if (holdStorage(gov, goals) || held) rest(gov, goals);
  // A replay asks no person and its run is scored once all of it has ended; each answer may bring a next one.
  for (let pass = 0; pass < 100 && settleReplays(gov, goals, stopTask, (goal) => startPlan(gov, goal)); pass += 1) {
    goals = goalsWith(gov, rootId);
    rest(gov, goals);
  }
  return goals;
}

/**
 * Queues the work of an attempt again, as no new try: its runner was stopping, or a limit of its goal ended it. The task's work goes through
 * `startReady`, so that a checkpoint can hold it; anything else, and one of several candidates, is queued at once.
 */
function goOn(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  // One that was waiting for a person to approve a call waits no more: the approval expired with the attempt.
  if (attempt.kind === "work" && attempt.candidate === null) { if (task.state === "running" || needOf(task)?.kind === "approval") setState(gov, task, "ready"); return; }
  const { recovery } = payloadOf(attempt);
  queueAttempt(gov, { task, kind: attempt.kind, agent: attempt.agent, candidate: attempt.candidate, payload: { ...carried(payloadOf(attempt)), ...(recovery ? { recovery } : {}) }, tries: attempt.tries });
}

/** Ends an attempt that ran on past a limit of time of its goal, and queues its work to go on once the goal may use more. */
function cutByGoal(gov: Gov, attempt: AttemptRow, hit: Hit): void {
  const failure: AttemptFailure = { reason: "limit", cause: "budget", detail: `The goal reached its limit of ${hit.name.slice("goal.".length).replace("_", " ")}`, infrastructure: false, limit: { name: hit.name, value: hit.value, used: hit.used } };
  closeAttempt(gov, attempt, "stopped", failure);
  goOn(gov, taskOf(gov.db, attempt.task_id), attempt);
  advanceReconcile(gov, taskOf(gov.db, attempt.task_id));
}

/**
 * Fails a task because a limit of its agent, or of its slices, is used up before its work came to an end; the limit is kept on the attempt.
 * A call left unknown is settled first.
 */
function spend(gov: Gov, task: TaskRow, attempt: AttemptRow, limit: LimitHit): void {
  if (advanceReconcile(gov, task)) return;
  const detail = limit.name === "slices" ? `The work was cut into ${limit.value} slices and had not come to an end.` : `The agent ${attempt.agent} used all it may use in this round before its work was done.`;
  const failure: AttemptFailure = { reason: "limit", detail, infrastructure: false, limit };
  gov.db.prepare("UPDATE attempts SET failure_json=? WHERE id=?").run(JSON.stringify(failure), attempt.id);
  setState(gov, task, "failed", { result: detail });
}

// --- when an attempt ends ---

const needsPerson = (gov: Gov, task: TaskRow, why: TaskNeed): void => void setState(gov, task, "needs_you", { need: why });

/** The latest work attempt of the round, per candidate, and what the task's own calls left open. */
function workFacts(gov: Gov, task: TaskRow): { facts: WorkFacts; latest: AttemptRow[] } {
  const { db } = gov;
  const byCandidate = new Map<number, AttemptRow>();
  for (const attempt of db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind='work' AND round=? ORDER BY rowid").all(task.id, task.round) as AttemptRow[]) if (!handedAway(task, attempt)) byCandidate.set(attempt.candidate ?? 0, attempt);
  const latest = [...byCandidate.values()];
  const state = (attempt: AttemptRow): WorkState => (attempt.state === "queued" || attempt.state === "offered" || attempt.state === "running" ? "active" : attempt.state);
  const question = db.prepare("SELECT json_extract(input_json, '$.question') AS question FROM tool_calls WHERE task_id=? AND tool='task.ask' AND json_extract(output_json, '$.status')='waiting' ORDER BY rowid DESC LIMIT 1").get(task.id) as { question: string } | undefined;
  const pending = db.prepare("SELECT id FROM approvals WHERE task_id=? AND state='pending' ORDER BY rowid LIMIT 1").get(task.id) as { id: string } | undefined;
  return {
    latest,
    facts: {
      attempts: latest.map((attempt) => ({ id: attempt.id, state: state(attempt), detail: failureOf(attempt)?.detail ?? "" })),
      question: question?.question ?? null, openSubtasks: db.prepare(undone).get(task.id) !== undefined, waiting: openWait(db, task.id) !== undefined, pendingApproval: pending?.id ?? null, acting: activeAttempts(gov, task.id, "act") > 0,
    },
  };
}

/** Ends a checked task. A call its check left unknown is settled first, and the result checked again. */
function finish(gov: Gov, task: TaskRow): void {
  if (!advanceReconcile(gov, task)) setState(gov, task, "done");
}

/** A checked result: done, or a person's sign-off first. */
function passed(gov: Gov, task: TaskRow): void {
  if (task.approve === 1) needsPerson(gov, task, { kind: "sign-off" });
  else finish(gov, task);
}

function recordCheck(gov: Gov, task: TaskRow, check: { by: { kind: "agent" | "person"; id: string }; attemptId: string | null; pass: boolean; score: number | null; findings: string }, actor: Actor, verified?: { readonly rows: readonly VerificationRow[]; readonly attempt?: string }): number {
  const checkId = Number(gov.db.prepare("INSERT INTO checks(task_id, round, by_kind, by_id, attempt_id, pass, score, findings, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(task.id, task.round, check.by.kind, check.by.id, check.attemptId, check.pass ? 1 : 0, check.score, check.findings, gov.clock.nowMs()).lastInsertRowid);
  // What was verified is named here and what it printed is not: that stays with the attempt that ran it.
  const proof = verified && verified.rows.length > 0 ? { checkId, verification: verified.rows.map(({ tail: _tail, ...row }) => row), ...(verified.attempt ? { verifyAttempt: verified.attempt } : {}) } : {};
  append(gov.db, { type: "task.checked", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { round: task.round, by: check.by, attemptId: check.attemptId, pass: check.pass, score: check.score, ...proof }, actor });
  return checkId;
}

/** A check Brain makes by code. It is recorded as Brain's, never as the agent whose work it looked at or whose sandbox it ran in. */
function recordBrainCheck(gov: Gov, task: TaskRow, check: { attemptId: string | null; pass: boolean; findings: string; rows?: readonly VerificationRow[]; ranBy?: string }): void {
  recordCheck(gov, task, { by: { kind: "agent", id: "brain" }, attemptId: check.attemptId, pass: check.pass, score: check.pass ? null : 0, findings: check.findings },
    { kind: "agent", id: "brain", ...(check.attemptId ? { attemptId: check.attemptId } : {}) }, check.rows ? { rows: check.rows, ...(check.ranBy ? { attempt: check.ranBy } : {}) } : undefined);
}

/**
 * Takes an attempt's result as the task's and has it checked, in this order: what code sees in the report and among the files kept, the
 * step's and its projects' verifications run on the work, then someone other than the agent that produced it.
 */
function check(gov: Gov, task: TaskRow, work: AttemptRow): void {
  const settings = settingsOf(task);
  const held = setState(gov, task, "running", { result: work.result ?? "", output: json<JsonValue>(work.output_json) });
  // A set-up's change an admin approved and Brain made is checked by that approval: they judged exactly what it changes.
  const admin = approvedBy(gov.db, task);
  if (admin !== undefined) {
    recordCheck(gov, held, { by: { kind: "person", id: admin }, attemptId: work.id, pass: true, score: null, findings: "Approved the change, which Brain made." }, { kind: "person", id: admin });
    return passed(gov, held);
  }
  // One that changed nothing is read by the admin who asked: no model can say whether nothing was the right answer to their words.
  if (task.agent === SET_UP_AGENT && isSetUp(gov.db, task)) return needsPerson(gov, held, { kind: "check", cause: "unchanged", findings: NOTHING_CHANGED });
  // A revert that was not made is a person's to look at: work got worse and nothing took it back.
  if (revertedBy(taskOf(gov.db, task.root_id)) !== undefined) return needsPerson(gov, held, { kind: "check", cause: "unchanged", findings: NOT_REVERTED });
  const wanted = verificationOf(gov, held, work);
  const verifies = wanted.files.length + wanted.items.length > 0;
  // Of several candidates a judge already kept this one; that judgement is its check unless the step also names a reviewer or something to verify.
  if (settings.candidates !== null && settings.reviewBy === null && !verifies) return passed(gov, held);
  const wrong = reportProblem(gov, task, work);
  if (wrong !== undefined) return refuseReport(gov, held, work, wrong);
  if (!verifies) return review(gov, held, work);
  // What only a run can show is run when every file asked for is there: a missing one fails the round without a runner.
  if (wanted.items.length > 0 && wanted.files.every((row) => row.pass)) return void queueAttempt(gov, { task: held, kind: "check", agent: work.agent, payload: { review: [work.id], verify: wanted } });
  afterVerification(gov, held, work, wanted.files);
}

/** Queues the reviewer of a result: the step's, else the `checker` agent, never the one that produced it; with neither, a person. */
function review(gov: Gov, task: TaskRow, work: AttemptRow, verification?: readonly VerificationRow[]): void {
  const by = checkerOf(settingsOf(task), work.agent, agentsOf(manifestOf(gov, task.snapshot_digest)));
  if (by === null) return needsPerson(gov, task, { kind: "check", findings: "" });
  const percent = leftOutOfCheck(gov, task);
  if (percent === undefined) return void queueAttempt(gov, { task, kind: "check", agent: by, payload: { review: [work.id], ...(verification ? { verification } : {}) } });
  // The step's sample leaves this result out of the reviewer's judgement: it is done with what code checked of it, and the record says so.
  append(gov.db, { type: "task.sampled", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { round: task.round, percent, title: task.title, attemptId: work.id }, actor: { kind: "agent", id: "brain", attemptId: work.id } });
  passed(gov, task);
}

/**
 * What follows once a work attempt was verified. Brain's check fails the round with no reviewer asked. When it passes it is the check only of
 * a step that says its own `verify` and names no reviewer (or of the candidate a judge kept): a project's commands are what the agent's own
 * tree answers, so work they alone verified still goes to a reviewer, who is given what was verified.
 */
function afterVerification(gov: Gov, task: TaskRow, work: AttemptRow, rows: readonly VerificationRow[], ranBy?: string): void {
  const pass = rows.every((row) => row.pass);
  const findings = verificationFindings(rows);
  recordBrainCheck(gov, task, { attemptId: work.id, pass, findings, rows, ...(ranBy ? { ranBy } : {}) });
  if (!pass) decideAfterCheck(gov, task, { pass: false, score: 0, findings }, unchanged);
  else if (settingsOf(task).reviewBy === null && (Boolean(stepOf(gov, task)?.verify?.length) || settingsOf(task).candidates !== null)) passed(gov, task);
  else review(gov, task, work, rows);
}

/** The work failed for good: where another run would not help, a person looks at it; else the task fails. */
function giveUp(gov: Gov, task: TaskRow, attempt: AttemptRow | undefined, detail: string): void {
  const failure = attempt ? failureOf(attempt) : null;
  const recovery = failure && attempt ? recoveryOf(failure.cause, attempt, historyOf(gov, failure, attempt)) : undefined;
  if (recovery?.action !== "person" || settingsOf(task).candidates !== null) return void setState(gov, task, "failed", { result: detail });
  const findings = recovery.why === "conflict" ? `The work could not start: ${detail}. Nothing of this task ran. Send it back once the changes it waits for are made to merge (or give it an agent that can edit files), or stop the goal.`
    : badAnswer(detail, attempt?.result ?? "");
  needsPerson(gov, task, { kind: "check", findings, cause: recovery.why });
}

/** What a person reads of an answer that was not in the form asked for: what was wrong with the last one, and the answer itself. */
function badAnswer(detail: string, answer: string): string {
  // The runner says the form asked for before what is wrong with it; a person needs the second.
  const wrong = detail.slice(detail.lastIndexOf("}): ") < 0 ? 0 : detail.lastIndexOf("}): ") + 4);
  const quoted = answer.trim() === "" ? "" : `\n\nThe last answer:\n\n${answer.trim().slice(0, 4000).split("\n").map((line) => `> ${line}`).join("\n")}`;
  return `The agent was asked ${ANSWER_TRIES} times and never answered in the form asked for. The last time: ${wrong}. Pass it as it is, or send it back with what to change.${quoted}`;
}

function afterWorkEnded(gov: Gov, task: TaskRow): void {
  // A task held at a checkpoint goes on when a person answers it.
  if (needOf(task)?.kind === "checkpoint") return;
  // Nothing of a task goes on to its check or its end while a call of it is unknown.
  if (advanceReconcile(gov, task)) return;
  const dropped = dropPending(gov.db, task.id);
  if (dropped !== undefined) return finishDropped(gov, task, dropped);
  const { facts, latest } = workFacts(gov, task);
  const decision = afterWork(settingsOf(task), facts);
  if (decision.next === "wait") return;
  if (decision.next === "needs") needsPerson(gov, task, decision.need);
  else if (decision.next === "subtasks") setState(gov, task, "waiting");
  else if (decision.next === "again") {
    // Work that goes on has what is left of its agent's limits for the round; with nothing left it ends here.
    const spent = latest.filter((attempt) => attempt.state === "held").map((attempt) => ({ attempt, limit: roundSpent(gov, task, attempt) ?? slicesSpent(gov, attempt) })).find((one) => one.limit !== null);
    if (spent) spend(gov, task, spent.attempt, spent.limit!);
    else setState(gov, task, "ready");
  }
  else if (decision.next === "failed") giveUp(gov, task, latest.find((attempt) => attempt.state === "failed") as AttemptRow | undefined, decision.detail);
  else if (decision.next === "judge") queueAttempt(gov, { task: setState(gov, task, "running"), kind: "judge", agent: decision.by, payload: { review: decision.attemptIds } });
  else check(gov, task, latest.find((attempt) => attempt.id === decision.attemptId) as AttemptRow);
}

/** What Brain can tell of an attempt's report without asking anyone: it said it is blocked, or it says it saved a file that was not kept. */
function reportProblem(gov: Gov, task: TaskRow, work: AttemptRow): string | undefined {
  const blocked = blockedReason(work.result ?? "");
  if (blocked !== undefined) return `The agent said it cannot do this task as it is set up: ${blocked}`;
  const claims = claimedFiles(work.result ?? "");
  if (claims.length === 0 && claimedFiles(work.result ?? "", true).length === 0) return undefined;
  const kept = new Set((gov.db.prepare("SELECT name FROM artifact_links WHERE attempt_id=? AND kind='output'").all(work.id) as Array<{ name: string }>).map((row) => row.name));
  const manifest = manifestOf(gov, task.snapshot_digest);
  // An agent that cannot write files has only its answer to save: Brain keeps the answer as the one /out file it was to be.
  const name = manifest.agents[work.agent]?.native === "all" ? undefined : answerFile(work.result ?? "", task.goal);
  if (name !== undefined && !kept.has(name)) {
    linkArtifact(gov.db, { digest: putArtifact(gov, new TextEncoder().encode(work.result ?? "")), workspaceId: task.workspace_id, taskId: task.id, attemptId: work.id, name, kind: "output", mediaType: name.endsWith(".md") ? "text/markdown" : "text/plain" }, gov.clock.nowMs());
    kept.add(name);
  }
  return unkeptClaim(claims, kept, manifest.projects.map((project) => project.name));
}

/** The check Brain makes itself: a report that is wrong in a way code can see goes back as a failed round, with the reason, and no reviewer is asked. */
function refuseReport(gov: Gov, task: TaskRow, work: AttemptRow, findings: string): void {
  recordBrainCheck(gov, task, { attemptId: work.id, pass: false, findings });
  decideAfterCheck(gov, task, { pass: false, score: 0, findings });
}

/**
 * The findings of the failed agent check before the last one, which is recorded already: a verdict that repeats it ends the rounds. A check
 * of work a change of the plan has since had done again was of other work, and is not compared.
 */
const previousFindings = (gov: Gov, taskId: string): string | undefined =>
  (gov.db.prepare("SELECT findings FROM checks WHERE task_id=? AND pass=0 AND by_kind='agent' AND round >= ? ORDER BY id DESC LIMIT 1 OFFSET 1")
    .get(taskId, redoneOf(gov.db, taskId).at(-1)?.round ?? 0) as { findings: string } | undefined)?.findings;

function decideAfterCheck(gov: Gov, task: TaskRow, verdict: Verdict, same: (previous: string | undefined, current: string) => boolean = repeats): void {
  const decision = afterCheck({ ...settingsOf(task), round: task.round }, verdict, previousFindings(gov, task.id), same);
  if (decision.next === "done") finish(gov, task);
  else if (decision.next === "needs") needsPerson(gov, task, decision.need);
  else setState(gov, task, "ready", { round: decision.round });
}

/** A check that ran a step's verifications: its rows decide, as Brain's check. */
function afterVerifyEnded(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  const { verify, review: reviewed } = payloadOf(attempt);
  if (attempt.state !== "succeeded") return needsPerson(gov, task, { kind: "check", findings: `The verification did not run: ${failureOf(attempt)?.detail ?? attempt.state}` });
  const rows = readRows(verify!.items, json<JsonValue>(attempt.output_json));
  afterVerification(gov, task, attemptOf(gov.db, reviewed![0] as string), [...verify!.files, ...rows], attempt.id);
}

const unread = (attempt: AttemptRow): string => (attempt.state === "succeeded" ? "The checker's answer could not be read as {pass, score, findings}." : `The check did not run: ${failureOf(attempt)?.detail ?? attempt.state}`);

/** The checker's judgement of a whole goal: done, or tasks for what is missing. */
function afterGoalCheckEnded(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  const answer = attempt.state === "succeeded" ? readVerdict(attempt.result ?? "", json<JsonValue>(attempt.output_json)) : undefined;
  if (!answer) return needsPerson(gov, task, { kind: "check", findings: unread(attempt) });
  const verdict = judgeGoal(answer, payloadOf(attempt).goal?.criteria ?? []);
  recordCheck(gov, task, { by: { kind: "agent", id: attempt.agent }, attemptId: null, pass: verdict.pass, score: verdict.score, findings: verdict.findings }, { kind: "agent", id: attempt.agent, attemptId: attempt.id });
  if (verdict.pass) finish(gov, task);
  else afterGoalFail(gov, task, verdict, repeats);
}

function afterCheckEnded(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  const payload = payloadOf(attempt);
  // What a case expects of a replay is evidence for its score: the goal goes on by following its tasks, whatever it came to.
  if (payload.expect) return;
  if (payload.verify) return afterVerifyEnded(gov, task, attempt);
  if (payload.goal) return afterGoalCheckEnded(gov, task, attempt);
  const verdict = attempt.state === "succeeded" ? readVerdict(attempt.result ?? "", json<JsonValue>(attempt.output_json)) : undefined;
  if (!verdict) return needsPerson(gov, task, { kind: "check", findings: unread(attempt) });
  // A task's check judges the task: the goal's criteria are judged when the goal is checked, whatever a task's checker says of them.
  const judged: Verdict = { pass: verdict.pass, score: verdict.score, findings: verdict.findings };
  const pass = passes(judged, task.target_score);
  recordCheck(gov, task, { by: { kind: "agent", id: attempt.agent }, attemptId: payload.review?.[0] ?? null, pass, score: judged.score, findings: judged.findings }, { kind: "agent", id: attempt.agent, attemptId: attempt.id });
  decideAfterCheck(gov, task, judged);
}

function afterJudgeEnded(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  const attemptIds = payloadOf(attempt).review ?? [];
  const judgement = attempt.state === "succeeded" ? readJudgement(attempt.result ?? "", json<JsonValue>(attempt.output_json), attemptIds) : undefined;
  if (!judgement) return needsPerson(gov, task, { kind: "judge", attemptIds });
  recordCheck(gov, task, { by: { kind: "agent", id: attempt.agent }, attemptId: judgement.keep, pass: true, score: null, findings: judgement.findings }, { kind: "agent", id: attempt.agent, attemptId: attempt.id });
  check(gov, task, attemptOf(gov.db, judgement.keep));
}

function afterPlanEnded(gov: Gov, task: TaskRow, attempt: AttemptRow): void {
  if (payloadOf(attempt).replan) return replanEnded(gov, task, attempt);
  const more = payloadOf(attempt).followUp === true;
  /** A goal whose work is done never fails because no more of it could be planned: a person looks at what the check found. */
  const giveUpPlan = (why: string): void => {
    if (!more) return void setState(gov, task, "failed", { result: why });
    const found = (gov.db.prepare("SELECT findings FROM checks WHERE task_id=? AND pass=0 ORDER BY id DESC LIMIT 1").get(task.id) as { findings: string } | undefined)?.findings;
    needsPerson(gov, task, { kind: "check", findings: `${found ?? ""}\n\nNo task was added for it. ${why}`.trim() });
  };
  if (attempt.state !== "succeeded") return giveUpPlan(`The plan could not be made: ${failureOf(attempt)?.detail ?? attempt.state}`);
  const manifest = manifestOf(gov, task.snapshot_digest);
  const read = readPlan(attempt.result ?? "", json<JsonValue>(attempt.output_json), agentCapsOf(manifest, PLANNER_STARTER), Object.keys(manifest.tools));
  // A plan with more tasks than the goal may have is one that cannot be used.
  const capped = "problem" in read ? null : capProblem(gov, task, read.tasks.length);
  const plan = capped ? { problem: capped.said } : read;
  if ("problem" in plan) {
    // A plan that cannot be used is made again, with the reason, before the goal fails: the planner can fix what a person would only be told.
    const made = (gov.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE task_id=? AND kind='plan' AND round=? AND state='succeeded'").get(task.id, task.round) as { n: number }).n;
    if (made <= REPLANS) {
      gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.refused', ?) WHERE id=?").run(plan.problem, attempt.id);
      return void queueAttempt(gov, { task, kind: "plan", agent: attempt.agent, payload: carried(payloadOf(attempt)) });
    }
    return giveUpPlan(`The plan could not be used: ${plan.problem}`);
  }
  const planner: Actor = { kind: "agent", id: attempt.agent, attemptId: attempt.id };
  // What done means, as the person or the Play said it, stands; the planner's is taken where nobody said.
  if (!more && plan.outcome && !outcomeOfGoal(gov.db, task.id)) writeOutcome(gov, planner, task, plan.outcome);
  const since = more ? (gov.db.prepare("SELECT id FROM tasks WHERE parent_id=? ORDER BY position").all(task.id) as Array<{ id: string }>).map((row) => row.id) : [];
  createPlanned(gov, planner, task, plan.tasks, since);
  if (plan.summary !== "" || plan.moved.length > 0) writeNote(gov, task, attempt.agent, attempt.id, `Plan: ${plan.summary}${plan.moved.length > 0 ? ` Agents changed to fit what they can do: ${plan.moved.join("; ")}.` : ""}`);
  if (manifest.limits.confirm_plans === "auto") setState(gov, task, "running");
  else needsPerson(gov, task, { kind: "confirm-plan" });
}

/** What the record says of a failed attempt, for the table of recovery (`recoveryOf`). */
const historyOf = (gov: Gov, failure: AttemptFailure, attempt: AttemptRow): RecoveryHistory => {
  const payload = payloadOf(attempt);
  // The gateway noted when the model may be asked again; else what the engine said of it.
  const noted = payload.limited === undefined ? undefined : payload.limited - (attempt.finished_at_ms ?? payload.limited);
  return { infrastructure: failure.infrastructure, retryAfterMs: noted ?? failure.retryAfterMs, badAnswers: payload.recovery?.badAnswers ?? 0, compacted: payload.recovery?.compacted === true, unreachable: payload.unreachable === true, outages: payload.recovery?.outages ?? 0, ...(failure.cause === "memory" ? { grown: payload.recovery?.over !== undefined, canGrow: couldGrow(gov, attempt, failure.limit?.value ?? 0) } : {}) };
};
/** Whether the runner that held an attempt gives a sandbox more than the `over` MB it ran out of. */
function couldGrow(gov: Gov, attempt: AttemptRow, over: number): boolean {
  const row = gov.db.prepare("SELECT resources_json AS resources FROM runners WHERE id=?").get(attempt.runner_id) as { resources: string } | undefined;
  const runner = row && resourcesOf(row.resources);
  return Boolean(runner) && Math.min(runner!.sandbox.memoryMb, runner!.memoryMb) > over;
}

/**
 * Recovers an attempt that failed, by the table of `recoveryOf`: tried again later, queued to wait for its budget, or left to the end of its
 * kind (a person, or a failed task). True when the work goes on by itself.
 */
function recover(gov: Gov, task: TaskRow, attempt: AttemptRow, failure: AttemptFailure): boolean {
  const recovery = recoveryOf(failure.cause, attempt, historyOf(gov, failure, attempt));
  if (recovery.action === "wait") {
    goOn(gov, task, attempt);
    return true;
  }
  if (recovery.action === "retry") {
    // Work that had asked to wait does not run again before its wait is over.
    if (attempt.kind === "work" && openWait(gov.db, task.id)) {
      gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.retried', json('true')) WHERE id=?").run(attempt.id);
      setState(gov, task, "ready");
      return true;
    }
    const before = payloadOf(attempt).recovery;
    const bad = (before?.badAnswers ?? 0) + (failure.cause === "bad-answer" ? 1 : 0);
    // A sandbox that ran out of memory stays one size up for the rest of the round.
    const over = failure.cause === "memory" ? failure.limit?.value : before?.over;
    const kept = { ...(failure.cause ? { cause: failure.cause } : {}), ...(bad > 0 ? { badAnswers: bad } : {}), ...(recovery.compact || before?.compacted ? { compacted: true } : {}), ...(recovery.compact ? { compact: true } : {}), ...(over === undefined ? {} : { over }), ...(failure.cause === "endpoint" && payloadOf(attempt).unreachable ? { outages: (before?.outages ?? 0) + 1 } : {}) };
    // A failure that is tried again gives nothing up: what the round used still counts.
    gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.retried', json('true')) WHERE id=?").run(attempt.id);
    // What this attempt pushed and saved stays on it: the retry finds it there, until it pushes and saves its own.
    queueAttempt(gov, { task, kind: attempt.kind, agent: attempt.agent, candidate: attempt.candidate, payload: { ...carried(payloadOf(attempt)), ...(Object.keys(kept).length > 0 ? { recovery: kept } : {}) }, tries: recovery.tries, delayMs: recovery.delayMs });
    if (attempt.kind === "work") setState(gov, task, "ready");
    return true;
  }
  // Work tried as many times as allowed says which limit ended it.
  if (recovery.action === "fail" && recovery.spent && failure.limit === undefined) {
    const stopped = { ...failure, limit: { name: "attempts" as const, value: MAX_ATTEMPTS, used: attempt.tries + 1 } };
    gov.db.prepare("UPDATE attempts SET failure_json=? WHERE id=?").run(JSON.stringify(stopped), attempt.id);
  }
  return false;
}

/** Whether work ran to its end without a direction that was given while it ran: neither its offer nor its session held the latest one. */
function unheard(gov: Gov, task: TaskRow, attempt: AttemptRow): boolean {
  const { direct, said, heard } = payloadOf(attempt);
  return direct === true && directionsAfter(gov, task.root_id, Math.max(said ?? 0, heard ?? 0)).length > 0;
}

/** Whether a direction of an API token waits for a person to allow it before one agent's work goes on. */
const awaitsAllowing = (gov: Gov, task: TaskRow): boolean => { const need = needOf(task); return need?.kind === "confirm-plan" && need.replan !== undefined && !hasSteps(gov.db, task.id); };

/** Whether work was done by an agent its task no longer belongs to: it was handed to another, and what the earlier one came to decides nothing. */
const handedAway = (task: TaskRow, attempt: AttemptRow): boolean => attempt.kind === "work" && task.agent !== null && task.candidates_json === null && attempt.agent !== task.agent;

/** Called in the transaction that gave an attempt its final state: recovers a failure, lets work that yielded go on, or moves the task on. */
export function attemptEnded(gov: Gov, attemptId: string): void {
  draftsOf(gov.db).settle(attemptId);
  const attempt = attemptOf(gov.db, attemptId);
  const task = taskOf(gov.db, attempt.task_id);
  // A check of a wait ran: code reads its answer, and nothing else of the task moves unless the wait is over.
  if (attempt.kind === "act" && payloadOf(attempt).wait) {
    if (!TERMINAL.includes(task.state)) checkEnded(gov, attempt);
    return void settle(gov, task.root_id);
  }
  noteProgress(gov, attemptId);
  const yielded = attempt.state === "held" ? payloadOf(attempt).yield?.reason : undefined;
  // An attempt of a round the task has left (a change of the plan did it again), or one that ended while a person is asked to allow a
  // direction, decides nothing: the task goes on from where it is.
  if (attempt.kind !== "act" && (attempt.round < task.round || awaitsAllowing(gov, task))) return void settle(gov, task.root_id);
  if (!TERMINAL.includes(task.state) && handedAway(task, attempt)) {
    // The new agent goes on, once any call of unknown outcome is settled.
    if (!advanceReconcile(gov, task) && (task.state === "running" || task.state === "needs_you")) setState(gov, task, "ready");
    return void settle(gov, task.root_id);
  }
  // The goal of an evaluation has no work of its own, only the tests of tools: one that fails to run is tried again, and the run's score reads the rest.
  if (isRunGoal(task)) {
    const failure = attempt.state === "failed" ? failureOf(attempt) : null;
    if (failure && !TERMINAL.includes(task.state)) recover(gov, task, attempt, failure);
    return void settle(gov, task.root_id);
  }
  if (!TERMINAL.includes(task.state) && payloadOf(attempt).act?.reconciles !== undefined) {
    settledBy(gov, attempt);
    continueAfter(gov, task.id);
  } else if (!TERMINAL.includes(task.state)) {
    const failure = attempt.state === "failed" && attempt.kind !== "act" ? failureOf(attempt) : null;
    // Work that ran to its end after a direction was given never read it: it goes on with it, and only then is its result taken.
    if ((yielded === "drain" && attempt.kind !== "work") || (attempt.kind === "work" && attempt.state === "succeeded" && unheard(gov, task, attempt))) goOn(gov, task, attempt);
    else {
      const slice = yielded === "slice" ? judgeSlice(gov, task, attempt) : null;
      // An approved call is never repeated on its own: whether it happened is settled apart (tasks/reconcile.ts).
      if (slice?.next === "stalled") needsPerson(gov, task, { kind: "checkpoint", reason: "stalled", summary: slice.summary, until: null });
      else if (slice?.next === "capped") spend(gov, task, attempt, slice.limit);
      else if (failure && recover(gov, task, attempt, failure)) { /* it goes on */ }
      else if (attempt.kind === "work" || attempt.kind === "act") afterWorkEnded(gov, task);
      else if (attempt.kind === "check") afterCheckEnded(gov, task, attempt);
      else if (attempt.kind === "judge") afterJudgeEnded(gov, task, attempt);
      else afterPlanEnded(gov, task, attempt);
    }
    advanceReconcile(gov, taskOf(gov.db, task.id));
    // A task that has just failed, with no attempt left, is looked into.
    const ended = taskOf(gov.db, task.id);
    if (ended.state === "failed") healFailed(gov, ended);
  }
  settle(gov, task.root_id);
}

/**
 * A task goes on once a call of it was settled: to the next one that is unknown, else to what follows its latest attempt. An attempt that
 * waits in the queue starts by itself.
 */
export function continueAfter(gov: Gov, taskId: string): void {
  let task = taskOf(gov.db, taskId);
  if (TERMINAL.includes(task.state) || advanceReconcile(gov, task)) return;
  const dropped = dropPending(gov.db, task.id);
  if (dropped !== undefined) {
    finishDropped(gov, task, dropped);
    return void settle(gov, task.root_id);
  }
  const queued = gov.db.prepare(`SELECT kind FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} LIMIT 1`).get(task.id) as { kind: string } | undefined;
  if (needOf(task)?.kind === "reconcile") task = setState(gov, task, queued?.kind === "work" ? "ready" : "running");
  if (!queued && task.state === "running" && task.agent !== null) {
    const last = gov.db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind != 'act' ORDER BY rowid DESC LIMIT 1").get(task.id) as AttemptRow | undefined;
    // Work a budget ended while a call of it was unknown goes on as any ready work: a checkpoint or the daily cap holds it until there is room.
    if (last?.kind === "work" && (handedAway(task, last) || (last.state !== "succeeded" && waitsForBudget(failureOf(last))))) setState(gov, task, "ready");
    else if (last?.kind === "plan") afterPlanEnded(gov, task, last);
    else if (last) afterWorkEnded(gov, task);
    const ended = taskOf(gov.db, task.id);
    if (ended.state === "failed") healFailed(gov, ended);
  }
  settle(gov, task.root_id);
}

/** Ends an attempt from the Governor's side (its runner is gone, or its task was stopped), with no receipt. */
export function closeAttempt(gov: Gov, attempt: AttemptRow, state: "failed" | "stopped", failure: AttemptFailure): void {
  const now = gov.clock.nowMs();
  gov.db.prepare("UPDATE attempts SET state=?, failure_json=?, finished_at_ms=?, lease_expires_at_ms=NULL, offer_expires_at_ms=NULL WHERE id=?").run(state, JSON.stringify(failure), now, attempt.id);
  // Its runner reports the turns when it completes it, which it cannot any more: its latest save point says what it had taken.
  gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.turns', json_extract(payload_json, '$.savepoint.usage.turns')) WHERE id=? AND json_type(payload_json, '$.savepoint.usage.turns') IS NOT NULL").run(attempt.id);
  settleUsage(gov, attempt.id);
  expireApprovals(gov, { attemptId: attempt.id }, failure.detail);
  endCalls(gov, attempt, failure.detail, "closed");
  noteProgress(gov, attempt.id);
  append(gov.db, { type: ATTEMPT_COMPLETED_EVENT, workspaceId: attempt.workspace_id, subject: `attempt:${attempt.id}`, payload: { taskId: attempt.task_id, outcome: state, failure: failure as unknown as JsonValue }, actor: SYSTEM });
}

// --- what a person does to a task ---

/** Stops a task and everything under it: its attempts end, its pending approvals expire. Returns how many tasks stopped. */
export function stopTask(gov: Gov, task: TaskRow, actor: Actor): number {
  const { db } = gov;
  if (task.parent_id === null) setAsideHeld(gov, task, actor);
  // Stopping an evaluation stops its replays, which are goals of their own.
  const replays = isRunGoal(task) ? replaysOf(gov, task.id).filter((goal) => !TERMINAL.includes(goal.state)).reduce((sum, goal) => sum + stopTask(gov, goal, actor), 0) : 0;
  const tree = db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
    SELECT t.* FROM tree CROSS JOIN tasks t ON t.id = tree.id WHERE t.state NOT IN ('done','failed','stopped') ORDER BY t.rowid`).all(task.id) as TaskRow[];
  for (const open of tree) {
    for (const attempt of db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT}`).all(open.id) as AttemptRow[]) {
      closeAttempt(gov, attempt, "stopped", { reason: "stopped", detail: "The task was stopped", infrastructure: false });
    }
    expireApprovals(gov, { taskId: open.id }, "The task was stopped");
    setState(gov, open, "stopped", {}, actor);
  }
  return tree.length + replays;
}

/** Brings a failed or stopped task back: its own work is queued again, and so is that of every sub-task that failed or stopped with it. */
export function reviveTask(gov: Gov, task: TaskRow, actor: Actor): void {
  const children = gov.db.prepare("SELECT * FROM tasks WHERE parent_id=? ORDER BY position").all(task.id) as TaskRow[];
  for (const child of children) if (child.state === "failed" || child.state === "stopped") reviveTask(gov, child, actor);
  if (task.state !== "failed" && task.state !== "stopped") return;
  // What it ended with is not what it has now: the record keeps it, with the proof of that end.
  gov.db.prepare("UPDATE tasks SET result=NULL, output_json=NULL WHERE id=?").run(task.id);
  if (task.parent_id === null) startCountAgain(gov, task);
  if (task.agent !== null || (task.for_each !== null && children.length === 0)) setState(gov, task, "waiting", {}, actor);
  // A plan stopped before anyone confirmed it waits to be confirmed again: bringing a goal back approves nothing.
  else if (children.length > 0 && unconfirmed(gov, task)) setState(gov, task, "needs_you", { need: { kind: "confirm-plan" } }, actor);
  else if (children.length > 0) setState(gov, task, "running", {}, actor);
  else startPlan(gov, setState(gov, task, "running", {}, actor));
}

/** Whether the last thing a goal did before it ended was to wait for its plan to be confirmed. */
function unconfirmed(gov: Gov, task: TaskRow): boolean {
  // A change of a plan that waited is not a first plan: it is asked again only where it was.
  const last = gov.db.prepare("SELECT type, CASE WHEN json_type(payload_json, '$.need.replan') IS NULL OR json_extract(payload_json, '$.need.replan.initial') THEN json_extract(payload_json, '$.need.kind') END AS need FROM events WHERE subject=? AND type IN ('task.running','task.needs_you','task.done','task.failed') ORDER BY seq DESC LIMIT 1")
    .get(`task:${task.id}`) as { type: string; need: string | null } | undefined;
  return last?.need === "confirm-plan" && manifestOf(gov, task.snapshot_digest).limits.confirm_plans !== "auto";
}

/** Queues the planner for a goal given without a Play. */
export function startPlan(gov: Gov, root: TaskRow): void {
  if (!manifestOf(gov, root.snapshot_digest).agents["planner"]) throw new BrainError("CONFLICT", "This workspace has no planner agent: start a Play, or add the base pack");
  queueAttempt(gov, { task: root, kind: "plan", agent: "planner" });
}

/** A person's check, sign-off or choice among candidates, or their word on whether an unknown call happened. */
export function personCheck(gov: Gov, task: TaskRow, input: { pass: boolean; findings: string; keep?: string | undefined }, actor: Actor, name = "a person"): void {
  const need = needOf(task);
  const decision = afterPersonCheck({ round: task.round, needs: need }, input);
  if ("refused" in decision) throw new BrainError("CONFLICT", decision.refused);
  if (decision.next === "reconciled") {
    const findings = input.findings.trim();
    if (!resolveUnknown(gov, decision.callId, { happened: decision.happened, by: "person", name, ...(findings ? { findings } : {}) }, undefined, actor)) throw new BrainError("CONFLICT", "This call is settled already");
    return continueAfter(gov, task.id);
  }
  if (need?.kind === "check" && isGroupGoal(task)) return personCheckedGoal(gov, task, input, actor);
  const kept = decision.next === "done" && decision.attemptId !== undefined ? attemptOf(gov.db, decision.attemptId) : undefined;
  const checked = kept?.id ?? (gov.db.prepare("SELECT attempt_id AS id FROM checks WHERE task_id=? AND round=? ORDER BY id DESC LIMIT 1").get(task.id, task.round) as { id: string | null } | undefined)?.id
    ?? workFacts(gov, task).latest.find((attempt) => attempt.state === "succeeded")?.id ?? null;
  const unproven = input.pass && unverified(gov, task);
  const checkId = recordCheck(gov, task, { by: { kind: "person", id: actor.id }, attemptId: checked, pass: input.pass, score: null, findings: input.findings }, actor);
  // Accepted over what code could not prove: done, never verified, and the record says so.
  if (unproven) append(gov.db, { type: "task.waived", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { checkId, title: task.title, criteria: [], deliverables: [] }, actor });
  if (decision.next === "again") return void setState(gov, task, "ready", { round: decision.round }, actor);
  // A failed answer a person accepts is the result; a call still unknown is settled first, and the result then checked again.
  const accepted = kept ?? (need?.kind === "check" && need.cause !== undefined ? gov.db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind='work' AND round=? ORDER BY rowid DESC LIMIT 1").get(task.id, task.round) as AttemptRow | undefined : undefined);
  if (openCalls(gov.db, task.id).length > 0) {
    setState(gov, task, "running", {}, actor);
    return void advanceReconcile(gov, taskOf(gov.db, task.id));
  }
  setState(gov, task, "done", accepted ? { result: accepted.result ?? "", output: json<JsonValue>(accepted.output_json) } : {}, actor);
}

/** Whether what code was to prove of this round's work did not pass, or its verification never ran. */
function unverified(gov: Gov, task: TaskRow): boolean {
  const brain = gov.db.prepare("SELECT pass FROM checks WHERE task_id=? AND round=? AND by_kind='agent' AND by_id='brain' ORDER BY id DESC LIMIT 1").get(task.id, task.round) as { pass: number } | undefined;
  if (brain?.pass === 0) return true;
  const ran = gov.db.prepare("SELECT state FROM attempts WHERE task_id=? AND round=? AND kind='check' AND json_type(payload_json, '$.verify') IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(task.id, task.round) as { state: string } | undefined;
  return ran !== undefined && ran.state !== "succeeded";
}

/**
 * A person's word on a goal that was checked as a whole. Accepting it is final; accepting one a check had not passed, or whose check never
 * gave an answer, waives what was not shown to hold, and the record says which. A goal nothing could check is judged by the person. Sending
 * it back has the planner add tasks for their findings.
 */
function personCheckedGoal(gov: Gov, goal: TaskRow, input: { pass: boolean; findings: string }, actor: Actor): void {
  // The latest check, of whatever round: a plan that could add nothing leaves the failed one a round behind.
  const last = (gov.db.prepare("SELECT pass FROM checks WHERE task_id=? ORDER BY id DESC LIMIT 1").get(goal.id) as { pass: number } | undefined)?.pass;
  const failed = last === 0 || (last !== 1 && gov.db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='check' AND json_type(payload_json, '$.goal') IS NOT NULL LIMIT 1").get(goal.id) !== undefined);
  const view = outcomeView(gov.db, goal);
  const checkId = recordCheck(gov, goal, { by: { kind: "person", id: actor.id }, attemptId: null, pass: input.pass, score: null, findings: input.findings }, actor);
  if (!input.pass) {
    if (!followUp(gov, goal, goal.round + 1, actor)) throw new BrainError("CONFLICT", "This workspace has no planner agent to add tasks: accept the goal or stop it");
    return;
  }
  if (failed) {
    const criteria = (view?.acceptance ?? []).filter((criterion) => criterion.state !== "met" && criterion.state !== "na").map((criterion) => criterion.text);
    const deliverables = (view?.deliverables ?? []).filter((entry) => entry.file === null).map((entry) => entry.path);
    append(gov.db, { type: "task.waived", workspaceId: goal.workspace_id, subject: `task:${goal.id}`, payload: { checkId, title: goal.title, criteria, deliverables }, actor });
  }
  finish(gov, setState(gov, goal, "running", {}, actor));
}
