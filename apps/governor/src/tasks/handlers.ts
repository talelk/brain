import {
  BrainError, GOAL_LIMITS, REPLAY_LIVE_TOOLS, MEGABYTE, type CommandInput, isEmptyOutcome, outcomeOf, type ChainLink, type TaskPlan, type TaskState, type Reconciled, type ArtifactLink, type Attempt, type AttemptEvent, type AttemptFailure, type Check, type JsonValue, type Note, type PullRequest, type PlayFile, type SubtaskSummary, type Task, type TaskSummary, type ToolCall, fieldSchema, SET_UP_INPUT, SET_UP_PLAY } from "@brain/contracts";
import type { Governor } from "../app";
import { tx, type Db } from "../db";
import { log } from "../log";
import type { Ctx, Gov } from "../dispatch";
import { append } from "../events";
import { approvalsWhere } from "../trust/approvals";
import { COST, usageWhere } from "../trust/usage";
import { getWorkspace, manifestOf } from "../workspace/store";
import { accessOf, visibleWorkspaces } from "../access";
import { HEAL, inWords } from "./heal";
import { LEARN } from "./learn";
import { queueOf, queuedOf, steerOf } from "./queue";
import { budgetRootOf, budgetView, capProblem, exhausted, goalOf, limitsOf, type Goal } from "./budget";
import { archiveIdle, closeArchived } from "./archive";
import { continueCheckpoint, spentSummary } from "./checkpoint";
import { forEachItems, readPlan } from "./decide";
import { closeAttempt, personCheck, reviveTask, settle, startPlan, stopTask } from "./orchestrator";
import { outcomeView, verificationsOf } from "./outcome";
import { progressOf } from "./progress";
import { direct, pauseWork } from "./steer";
import { waitBlock, wakeTree } from "./wait";
import { decideReplan } from "./replan";
import { handOver, handoverOf } from "./handover";
import { readGoalHandoff } from "./handoff";
import { megabytes, storageHeld } from "./storage";
import { taskProof } from "../trust/proof";
import { isArchived, lostChanges } from "../trust/retention";
import { UNKNOWN_CALL } from "./reconcile";
import { prepareEvaluation, reportOf, startEvaluation, type Prepared } from "../evaluation/run";
import { isSetUp, onlyAdminSetsUp } from "./setup";
import { ACTIVE_ATTEMPT, agentCapsOf, attemptOf, createFromPlay, doingOf, insertTask, IS_DIRECTION, IS_DISCARDED, isReplay, json, needOf, replayOf, scopeOf, setState, taskIn, taskOf, TERMINAL, writeOutcome, type AttemptRow, type TaskRow } from "./store";
import { schemaProblem } from "@brain/contracts/validate";

/** The commands a person steers work with and the queries of the Work and goal screens (docs/architecture.md sections 4 and 10). */

// A goal's cost is that of its whole tree; a sub-task's is its own. `waiting_for_you` counts the tasks of the tree (itself included) that need a person.
/** Which limit of a goal each part of a raise adds to. */
const RAISED = { spendUsd: "microUsd", tokens: "tokens", activeMinutes: "activeMs", elapsedHours: "elapsedMs" } as const;

/** How many tasks of a task's tree, itself included, wait for a person. */
const WAITING_FOR_YOU = "(WITH RECURSIVE tree(id) AS (SELECT t.id UNION ALL SELECT c.id FROM tasks c JOIN tree ON c.parent_id = tree.id) SELECT COUNT(*) FROM tasks x WHERE x.state = 'needs_you' AND x.id IN (SELECT id FROM tree))";
/**
 * The newest (or oldest) tasks of one workspace that `tasks.list` asks for, read along `tasks_workspace_created` so that a list of every
 * workspace reads only that end of each. A goal with something that waits under it is listed as needing a person, not as running.
 */
const endOf = (way: "DESC" | "ASC"): string => `SELECT t.id, t.created_at_ms AS at, t.rowid AS seq FROM tasks t WHERE t.workspace_id = @workspace AND (@parent IS NULL OR t.parent_id = @parent) AND (@roots = 0 OR t.parent_id IS NULL)
  AND (@parent IS NOT NULL OR t.created_by NOT GLOB 'eval:*:*') AND (@state IS NULL OR CASE @state WHEN 'needs_you' THEN (t.state = 'needs_you' OR ${WAITING_FOR_YOU} > 0) WHEN 'running' THEN (t.state = 'running' AND ${WAITING_FOR_YOU} = 0) ELSE t.state = @state END)
  AND (@before IS NULL OR t.created_at_ms < @before) AND (@search IS NULL OR t.title LIKE @search ESCAPE '\\' OR t.goal LIKE @search ESCAPE '\\') ORDER BY t.created_at_ms ${way}, t.rowid ${way} LIMIT @limit`;
export const NEWEST = endOf("DESC");
export const OLDEST = endOf("ASC");
/** Whether a task, or one it is under, is paused: the latest \`task.steered\` of each, read along \`events_subject\` (as \`steerOf\` reads it). */
const PAUSED = "EXISTS (WITH RECURSIVE up(id, parent) AS (SELECT t.id, t.parent_id UNION ALL SELECT p.id, p.parent_id FROM tasks p JOIN up ON p.id = up.parent) SELECT 1 FROM up WHERE (SELECT json_extract(e.payload_json, '$.paused') FROM events e WHERE e.subject = 'task:' || up.id AND e.type = 'task.steered' ORDER BY e.seq DESC LIMIT 1) = 1)";
/** Whether a person accepted a task of this round although its check had not passed: done, never verified. Read along `events_subject`. */
const waivedOf = (task: string): string => `EXISTS (SELECT 1 FROM events e JOIN checks w ON w.id = json_extract(e.payload_json, '$.checkId') AND w.round = ${task}.round WHERE e.subject = 'task:' || ${task}.id AND e.type = 'task.waived')`;
const SUMMARY = `SELECT t.*, r.title AS goal_title, r.play AS root_play, COALESCE(u.name, k.name) AS created_by_name,
  (SELECT f.title FROM tasks f WHERE t.created_by LIKE 'heal:%' AND f.id = substr(t.created_by, 6)) AS heals_title,
  (SELECT f.root_id FROM tasks f WHERE t.created_by LIKE 'heal:%' AND f.id = substr(t.created_by, 6)) AS heals_root,
  (SELECT f.step_id FROM tasks f WHERE t.created_by LIKE 'heal:%' AND f.id = substr(t.created_by, 6)) AS heals_step,
  (SELECT f.title FROM tasks f WHERE t.created_by LIKE 'learn:%' AND f.id = substr(t.created_by, 7)) AS learns_title,
  (SELECT json_patch(e.payload_json, json_object('at', e.created_at_ms)) FROM events e WHERE e.subject = 'task:' || t.id AND e.type = 'task.superseded' ORDER BY e.seq DESC LIMIT 1) AS superseded,
  CASE WHEN t.parent_id IS NULL THEN (SELECT COALESCE(SUM(${COST}), 0) FROM usage u JOIN tasks x ON x.id = u.task_id WHERE x.root_id = t.id)
  ELSE (SELECT COALESCE(SUM(${COST}), 0) FROM usage u WHERE u.task_id = t.id) END AS micro_usd,
  ${WAITING_FOR_YOU} AS waiting_for_you,
  (t.state = 'done' AND ${waivedOf("t")}) AS waived,
  (t.state NOT IN ('done','failed','stopped') AND ${PAUSED}) AS paused
  FROM tasks t JOIN tasks r ON r.id = t.root_id LEFT JOIN "user" u ON u.id = t.created_by LEFT JOIN api_tokens k ON t.created_by = 'token:' || k.id`;
type SummaryRow = TaskRow & { readonly micro_usd: number; readonly goal_title: string; readonly root_play: string | null; readonly created_by_name: string | null; readonly waiting_for_you: number; readonly superseded: string | null; readonly heals_title: string | null; readonly heals_root: string | null; readonly heals_step: string | null; readonly learns_title: string | null; readonly waived: number; readonly paused: number };
const supersededOf = (text: string): NonNullable<TaskSummary["supersededBy"]> => {
  const event = JSON.parse(text) as { by: string; byRoot: string; byState: "done" | "check"; hours: number; at: number };
  return { taskId: event.by, rootId: event.byRoot, state: event.byState, hours: event.hours, at: event.at };
};
const summary = (row: SummaryRow): TaskSummary => ({
  id: row.id, workspaceId: row.workspace_id, parentId: row.parent_id, rootId: row.root_id, title: row.title, goalTitle: row.goal_title, agent: row.agent, state: row.state, needs: needOf(row),
  play: row.root_play, stepId: row.step_id, round: row.round, microUsd: row.micro_usd, createdAt: row.created_at_ms, updatedAt: row.updated_at_ms, finishedAt: row.finished_at_ms,
  ...(row.created_by_name !== null ? { createdByName: row.created_by_name } : {}), waitingForYou: row.waiting_for_you,
  ...(row.superseded !== null && row.state === "stopped" ? { supersededBy: supersededOf(row.superseded) } : {}),
  ...(row.waived === 1 ? { waived: true as const } : {}), paused: row.paused === 1,
  ...(isReplay(row) ? { evaluation: row.created_by === `eval:${row.root_id}` ? "run" as const : "case" as const } : {}),
  ...(row.heals_title !== null ? { heals: { id: row.created_by.slice(HEAL.length), rootId: row.heals_root as string, title: inWords(row.heals_title, row.heals_step) } } : {}),
  ...(row.learns_title !== null ? { learns: { id: row.created_by.slice(LEARN.length), title: row.learns_title } } : {}),
});
export const summaries = (db: Db, where: string, ...values: unknown[]): TaskSummary[] => (db.prepare(`${SUMMARY} WHERE ${where}`).all(...values) as SummaryRow[]).map(summary);
/** The latest goal Brain started for a task, by what started it. */
const startedFor = (db: Db, createdBy: string): { taskId: string; state: Task["state"] } | null =>
  (db.prepare("SELECT id AS taskId, state FROM tasks INDEXED BY tasks_created_by WHERE created_by=? AND parent_id IS NULL ORDER BY rowid DESC LIMIT 1").get(createdBy) as { taskId: string; state: Task["state"] } | undefined) ?? null;
const waitsFor = (db: Db, taskId: string): string[] => (db.prepare("SELECT waits_for FROM task_deps WHERE task_id=?").all(taskId) as Array<{ waits_for: string }>).map((dep) => dep.waits_for);

/** A task and everything under it, as a condition on a task id column. */
const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tasks t JOIN tree ON t.parent_id = tree.id)";
/** `text` cut to `max` characters at a word, with an ellipsis, when it is longer. */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
const titleOf = (goal: string): string => shorten((goal.split("\n").find((line) => line.trim() !== "") ?? goal).trim(), 80);
/** The title of a goal started from a Play: the Play's title and, when it has one, the start of its first text input. */
function playTitle(play: PlayFile, inputs: Readonly<Record<string, JsonValue>>): string {
  const first = Object.entries(play.inputs).filter(([, spec]) => spec.type === "string").map(([name]) => inputs[name]).find((value): value is string => typeof value === "string" && value.trim() !== "");
  const line = (first ?? "").split("\n").find((text) => text.trim() !== "")?.trim().replace(/\s+/gu, " ") ?? "";
  return line === "" ? play.title : `${play.title}: ${shorten(line, 40)}`;
}
const like = (text: string): string => `%${text.replace(/[\\%_]/gu, "\\$&")}%`;

/** The chain of each goal: one link per task of it that does work of its own (no sub-task), verified when its round's last check passed and nothing of it was waived. */
export function linksOf(db: Db, rootIds: readonly string[]): ReadonlyMap<string, ChainLink[]> {
  const rows = db.prepare(`SELECT s.root_id AS root, s.state, CASE WHEN s.state = 'done' AND NOT ${waivedOf("s")} THEN (SELECT c.pass FROM checks c WHERE c.task_id = s.id AND c.round = s.round ORDER BY c.id DESC LIMIT 1) END AS passed
    FROM tasks s WHERE s.root_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = s.id) ORDER BY s.rowid`).all(JSON.stringify(rootIds)) as Array<{ root: string; state: TaskState; passed: number | null }>;
  const links = new Map<string, ChainLink[]>();
  for (const row of rows) links.set(row.root, [...(links.get(row.root) ?? []), row.passed === 1 ? "verified" : row.state]);
  return links;
}

/** Each goal of a list with its chain; a sub-task has none. */
function withLinks(db: Db, tasks: readonly TaskSummary[]): TaskSummary[] {
  const links = linksOf(db, tasks.filter((task) => task.parentId === null).map((task) => task.id));
  return tasks.map((task) => { const chain = links.get(task.id); return task.parentId === null && chain ? { ...task, links: chain } : task; });
}

/** The workspaces a list is read from: the one named, which the caller must see, else every active one they see. */
function listed(ctx: Ctx, workspaceId: string | undefined): string[] {
  if (!ctx.user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
  if (workspaceId === undefined) return visibleWorkspaces(ctx.gov, ctx.user.id).filter((workspace) => workspace.status === "active").map((workspace) => workspace.id);
  if (!accessOf(ctx.gov, ctx.user.id, workspaceId)) throw new BrainError("NOT_FOUND", "Workspace not found");
  return [workspaceId];
}
const notStarted = (db: Db, task: TaskRow): boolean => (task.state === "waiting" || task.state === "ready") && !db.prepare("SELECT 1 FROM attempts WHERE task_id=? LIMIT 1").get(task.id) && !db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(task.id);

function agentKnown(ctx: Ctx, parent: TaskRow, agent: string): void {
  if (!manifestOf(ctx.gov, parent.snapshot_digest).agents[agent]) throw new BrainError("INVALID_INPUT", `There is no agent ${agent}`, [{ path: "agent", message: "not an agent of the workspace as this task was created on it" }]);
}
/** Sets what a sub-task waits for: other sub-tasks of the same parent. That none waits for itself, through the others, is checked once the whole edit is made. */
function setAfter(db: Db, parent: TaskRow, taskId: string, after: readonly string[]): void {
  for (const id of after) {
    if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND parent_id=?").get(id, parent.id)) throw new BrainError("INVALID_INPUT", `${id} is not a sub-task of this task`, [{ path: "after", message: "names a task that is not a sub-task of the same task" }]);
  }
  db.prepare("DELETE FROM task_deps WHERE task_id=?").run(taskId);
  for (const id of after) db.prepare("INSERT INTO task_deps(task_id, waits_for) VALUES (?,?)").run(taskId, id);
}
function assertAcyclic(db: Db, parent: TaskRow): void {
  const children = db.prepare("SELECT id, title FROM tasks WHERE parent_id=?").all(parent.id) as Array<{ id: string; title: string }>;
  const settled = new Set<string>();
  const visit = (id: string, path: readonly string[]): void => {
    if (path.includes(id)) throw new BrainError("INVALID_INPUT", "Sub-tasks cannot wait for each other in a circle", [{ path: "after", message: `${children.find((child) => child.id === id)?.title ?? id} would wait for itself` }]);
    if (settled.has(id)) return;
    for (const next of waitsFor(db, id)) visit(next, [...path, id]);
    settled.add(id);
  };
  for (const child of children) visit(child.id, []);
}

/**
 * Answers a checkpoint for want of storage: an admin adds enough for what was refused, or the limit was raised in the file already. A raise
 * too small is refused whole.
 */
function raiseStorage(ctx: Ctx, root: TaskRow, raise: Readonly<Record<string, unknown>>): void {
  const mb = raise["storageMb"] as number | undefined;
  if (Object.keys(raise).some((key) => key !== "storageMb")) throw new BrainError("INVALID_INPUT", "Only storage is raised at this checkpoint");
  if (mb !== undefined && ctx.role !== "admin") throw new BrainError("FORBIDDEN", "Only an admin can raise what a goal may keep");
  const full = storageHeld(ctx.gov, root);
  if (full) {
    const short = full.used + full.bytes - full.limit - (mb ?? 0) * MEGABYTE;
    if (short > 0) throw new BrainError("CONFLICT", `The goal has no room yet for a file of ${megabytes(full.bytes)}: add at least ${Math.ceil((full.used + full.bytes - full.limit) / MEGABYTE)} MB, or raise goal_storage_mb in brain.toml`);
  }
  if (mb !== undefined) append(ctx.db, { type: "task.budget_raised", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { storageMb: mb, title: root.title }, actor: ctx.actor });
}

type CallRow = { id: string; attempt_id: string; tool: string; effect: ToolCall["effect"]; input_json: string; output_json: string | null; outcome: ToolCall["outcome"]; approval_id: string | null; created_at_ms: number; finished_at_ms: number | null };

/** The calls of a task and what is under it as a view asks for them: all of them, or only how many and those whose outcome is unknown. */
function callsOf(gov: Gov, task: TaskRow, view: "summary" | "full"): { calls: ToolCall[]; count: number; unknown: ToolCall[] } {
  const { db } = gov;
  const inTree = `IN (${TREE} SELECT id FROM tree)`;
  const rows = db.prepare(`SELECT * FROM tool_calls WHERE task_id ${inTree}${view === "summary" ? ` AND ${UNKNOWN_CALL}` : ""} ORDER BY rowid`).all(task.id) as CallRow[];
  /** The calls an `act` made again to settle them: their result says how it went. */
  const repeated = new Set((db.prepare(`SELECT json_extract(payload_json, '$.act.reconciles') AS id FROM attempts WHERE task_id ${inTree} AND kind='act' AND json_extract(payload_json, '$.act.how')='repeat'`).all(task.id) as Array<{ id: string }>).map((one) => one.id));
  const { tools } = manifestOf(gov, task.snapshot_digest);
  const replay = replayOf(task)?.name !== undefined;
  const shown = rows.map((c): ToolCall => {
    const output = c.outcome === "pending" ? null : json<{ unknown?: unknown; reconciled?: Reconciled; replayed?: unknown }>(c.output_json);
    const unknown = c.outcome === "failed" && output?.unknown === true;
    const reconciled = output?.reconciled ?? (repeated.has(c.id) && c.outcome === "succeeded" ? { happened: true, by: "repeat" as const, at: c.finished_at_ms ?? c.created_at_ms } : undefined);
    const compensate = tools[c.tool]?.compensate;
    return {
      id: c.id, attemptId: c.attempt_id, tool: c.tool, effect: c.effect, input: JSON.parse(c.input_json) as JsonValue, output: output as JsonValue, outcome: c.outcome, approvalId: c.approval_id, at: c.created_at_ms,
      ...(replay && !REPLAY_LIVE_TOOLS.includes(c.tool) ? { mocked: true as const } : {}),
      ...(unknown ? { unknown: true as const } : {}), ...(output?.replayed === undefined ? {} : { replayed: true as const }), ...(reconciled ? { reconciled } : {}), ...(compensate === undefined ? {} : { compensate }),
    };
  });
  const unknown = shown.filter((call) => call.unknown === true);
  if (view === "full") return { calls: shown, count: shown.length, unknown };
  return { calls: [], count: (db.prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE task_id ${inTree}`).get(task.id) as { n: number }).n, unknown };
}

/** What the planner said of the goal in its latest plan that was used; null when it was never planned. */
function planOf(gov: Gov, task: TaskRow): TaskPlan | null {
  const attempt = gov.db.prepare("SELECT result, output_json FROM attempts WHERE task_id=? AND kind='plan' AND state='succeeded' AND json_type(payload_json, '$.refused') IS NULL AND json_type(payload_json, '$.replan') IS NULL ORDER BY rowid DESC LIMIT 1").get(task.id) as { result: string | null; output_json: string | null } | undefined;
  if (!attempt) return null;
  const manifest = manifestOf(gov, task.snapshot_digest);
  const plan = readPlan(attempt.result ?? "", json<JsonValue>(attempt.output_json), agentCapsOf(manifest), Object.keys(manifest.tools));
  return "problem" in plan ? null : { summary: plan.summary, moved: plan.moved };
}

/** A goal a person (or a token) asks for: a Play with its inputs, or words the planner plans. */
function createGoal(ctx: Ctx, input: CommandInput<"task.create">): TaskRow {
  if (input.play === SET_UP_PLAY) onlyAdminSetsUp(ctx.role ?? undefined, ctx.actor.id);
  const workspace = getWorkspace(ctx.db, input.workspaceId);
  const createdBy = ctx.actor.id;
  const given = input.outcome ? outcomeOf(input.outcome) : undefined;
  const outcome = given && !isEmptyOutcome(given) ? given : undefined;
  if (input.play !== undefined) {
    const manifest = manifestOf(ctx.gov, workspace.snapshotDigest);
    const play = manifest.plays[input.play];
    if (!play) throw new BrainError("NOT_FOUND", `The workspace has no Play ${input.play}`);
    const max = manifest.limits.max_subtasks;
    if (max > 0 && play.step.length > max) throw new BrainError("INVALID_INPUT", `${input.play} has ${play.step.length} steps, and a goal has at most ${max} sub-tasks (max_subtasks in brain.toml)`);
    const problem = schemaProblem(fieldSchema(play.inputs, "inputs"), input.inputs as JsonValue);
    if (problem) throw new BrainError("INVALID_INPUT", `The inputs of ${input.play} are not valid: ${problem}`, [{ path: "inputs", message: problem }]);
    // A set-up's own words are what was asked, whoever started it: the person compares the proposal with them.
    const asked = input.play === SET_UP_PLAY ? (input.inputs as Record<string, JsonValue>)[SET_UP_INPUT] : undefined;
    return createFromPlay(ctx.gov, ctx.actor, { workspaceId: workspace.id, snapshotDigest: workspace.snapshotDigest, play: input.play, inputs: input.inputs as Record<string, JsonValue>, title: input.title ?? playTitle(play, input.inputs as Record<string, JsonValue>), goal: input.goal ?? (typeof asked === "string" && asked.trim() !== "" ? asked : undefined), createdBy, outcome });
  }
  const goal = input.goal as string;
  const root = insertTask(ctx.gov, ctx.actor, { workspaceId: workspace.id, parent: null, snapshotDigest: workspace.snapshotDigest, title: input.title ?? titleOf(goal), goal, agent: null, state: "running", createdBy });
  if (outcome) writeOutcome(ctx.gov, ctx.actor, root, outcome);
  startPlan(ctx.gov, root);
  return root;
}

export function registerTasks(governor: Governor): void {
  const { gov } = governor;
  const { registry } = gov;
  // Besides after every change, the orchestrator runs on a timer: a limit that was raised, or a day that began, lets waiting work start, a goal can pass a limit of time while its attempts run, and a wait for a person can reach the age at which a newer identical goal closes it.
  governor.every(15_000, () => {
    // One workspace at a time, each in its own transaction: one that cannot settle must not hold back the others.
    for (const { id } of gov.db.prepare("SELECT DISTINCT workspace_id AS id FROM tasks WHERE state IN ('waiting','ready','running','needs_you')").all() as Array<{ id: string }>) {
      try { tx(gov.db, () => settle(gov, id)); }
      catch (error) { log("error", "task.settle_failed", { workspaceId: id, error: String(error) }); }
    }
  });

  // Once an hour, the goals nothing happened to for too long are archived (tasks/archive.ts).
  governor.every(3_600_000, () => void archiveIdle(gov));

  /** A replay is answered by nobody and changed by nobody: it is run again. A person may stop it, or have it give way. */
  const real = (task: TaskRow): TaskRow => {
    if (isReplay(task)) throw new BrainError("CONFLICT", "This task is part of an evaluation: run the evaluation again instead. It can only be stopped");
    return task;
  };
  registry.command<"task.create", Prepared | undefined>("task.create", {
    async prepare(ctx, input) {
      if (!input.evaluate) return undefined;
      // A test spends money and what it finds gates releases: it is an admin's to start.
      if (ctx.role !== "admin") throw new BrainError("FORBIDDEN", "Only an admin can start an evaluation");
      return prepareEvaluation(ctx.gov, getWorkspace(ctx.db, input.workspaceId), input.evaluate);
    },
    run(ctx, input, prepared) {
      const goal = prepared ? startEvaluation(ctx.gov, ctx.actor, input.workspaceId, prepared, (replay) => startPlan(ctx.gov, replay)) : createGoal(ctx, input);
      settle(ctx.gov, input.workspaceId);
      return { taskId: goal.id };
    },
  });

  /** What directs a set-up goal directs what is written to the workspace's files: it is an admin's, as starting one is. */
  const directing = (ctx: Ctx, task: TaskRow): TaskRow => {
    if (isSetUp(ctx.db, task)) onlyAdminSetsUp(ctx.role ?? undefined, ctx.actor.id);
    return real(task);
  };
  registry.command("task.confirm", (ctx, input) => {
    const task = directing(ctx, taskIn(ctx.db, input.workspaceId, input.taskId));
    const need = needOf(task);
    if (need?.kind !== "confirm-plan") throw new BrainError("CONFLICT", "This task has no plan waiting to be confirmed");
    // The decision is for what the person was shown: a change asked for since then replaced it.
    if (input.proposal !== need.proposal) throw new BrainError("STALE_VERSION", "The change is not the one you were shown: read the goal again");
    if (input.discard && !need.replan) throw new BrainError("CONFLICT", "This is the goal's first plan, with no change to set aside: change it, or stop the goal");
    if (need.replan) decideReplan(ctx.gov, task, need.replan, input.discard === true, ctx.user?.name ?? "a person", ctx.actor);
    else setState(ctx.gov, task, "running", {}, ctx.actor);
    settle(ctx.gov, input.workspaceId);
    return {};
  });

  registry.command("task.edit", (ctx, input) => {
    const { db } = ctx;
    const parent = directing(ctx, taskIn(db, input.workspaceId, input.taskId));
    /** A change that gives a task under way to another agent: it names the sub-task, or the goal itself when that is one agent's work. */
    const handed = input.changes.flatMap((change) => {
      if (change.op !== "change" || change.agent === undefined) return [];
      const row = db.prepare("SELECT * FROM tasks WHERE id=? AND (parent_id=? OR id=?)").get(change.id, parent.id, parent.id) as TaskRow | undefined;
      if (!row || notStarted(db, row)) return [];
      if (change.title !== undefined || change.goal !== undefined || change.after !== undefined) throw new BrainError("CONFLICT", `"${row.title}" has already started: only its agent can change`);
      return [{ change, row, agent: change.agent }];
    });
    for (const one of handed) handOver(ctx.gov, taskOf(db, one.row.id), one.agent, ctx.user?.name ?? "a person", ctx.actor);
    const changes = input.changes.filter((change) => !handed.some((one) => one.change === change));
    if (changes.length === 0) {
      settle(ctx.gov, input.workspaceId);
      return {};
    }
    if (parent.agent !== null || TERMINAL.includes(parent.state)) throw new BrainError("CONFLICT", "Sub-tasks can be changed on a task that groups them and has not ended");
    const child = (id: string): TaskRow => {
      const row = db.prepare("SELECT * FROM tasks WHERE id=? AND parent_id=?").get(id, parent.id) as TaskRow | undefined;
      if (!row) throw new BrainError("NOT_FOUND", `${id} is not a sub-task of this task`);
      if (!notStarted(db, row)) throw new BrainError("CONFLICT", `"${row.title}" has already started`);
      return row;
    };
    // What done means is the goal's own, changed whatever its sub-tasks are doing. A check of the goal that was asked about the old one is stopped, and one that waits for a person is made again.
    for (const change of changes) {
      if (change.op !== "outcome") continue;
      if (parent.parent_id !== null) throw new BrainError("CONFLICT", "What done means is said of a goal, not of a sub-task");
      writeOutcome(ctx.gov, ctx.actor, parent, outcomeOf(change.outcome));
      for (const attempt of db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND json_type(payload_json, '$.goal') IS NOT NULL`).all(parent.id) as AttemptRow[]) {
        closeAttempt(ctx.gov, attempt, "stopped", { reason: "stopped", detail: "What done means was changed", infrastructure: false });
      }
      if (needOf(parent)?.kind === "check") setState(ctx.gov, parent, "running", {}, ctx.actor);
    }
    // The changes are one edit, whatever their order: removals first, then changes and additions, and the result is checked as it stands.
    for (const change of changes) {
      if (change.op !== "remove") continue;
      const row = child(change.id);
      db.prepare("DELETE FROM tasks WHERE id=?").run(row.id);
      append(db, { type: "task.removed", workspaceId: parent.workspace_id, subject: `task:${row.id}`, payload: { title: row.title, parentId: parent.id }, actor: ctx.actor });
    }
    const adds = changes.filter((change) => change.op === "add").length;
    const capped = adds > 0 ? capProblem(ctx.gov, parent, adds) : null;
    if (capped) throw new BrainError("INVALID_INPUT", capped.said, [{ path: "changes", message: capped.said }]);
    for (const change of changes) {
      if (change.op === "add") {
        agentKnown(ctx, parent, change.agent);
        const added = insertTask(ctx.gov, ctx.actor, { workspaceId: parent.workspace_id, parent, snapshotDigest: parent.snapshot_digest, title: change.title, goal: change.goal, agent: change.agent, state: "waiting", createdBy: ctx.actor.id });
        setAfter(db, parent, added.id, change.after);
      } else if (change.op === "change") {
        const row = child(change.id);
        if (change.agent !== undefined) agentKnown(ctx, parent, change.agent);
        if (change.after !== undefined) setAfter(db, parent, row.id, change.after);
        db.prepare("UPDATE tasks SET title=?, goal=?, agent=?, state='waiting', updated_at_ms=?, version=version+1 WHERE id=?").run(change.title ?? row.title, change.goal ?? row.goal, row.agent === null ? null : (change.agent ?? row.agent), ctx.now(), row.id);
        append(db, { type: "task.edited", workspaceId: parent.workspace_id, subject: `task:${row.id}`, payload: { title: change.title ?? null, agent: change.agent ?? null, after: change.after ?? null, goal: change.goal !== undefined }, actor: ctx.actor });
      }
    }
    assertAcyclic(db, parent);
    settle(ctx.gov, input.workspaceId);
    return {};
  });

  registry.command("task.stop", (ctx, input) => {
    const task = taskIn(ctx.db, input.workspaceId, input.taskId);
    // Stopping an archived goal closes it for good. That lets retention forget what it holds, so it is a person's word.
    if (task.parent_id === null && isArchived(ctx.db, task.id)) {
      if (ctx.actor.kind !== "person") throw new BrainError("FORBIDDEN", "Only a person closes an archived goal for good");
      closeArchived(ctx.gov, task, ctx.actor);
    } else if (TERMINAL.includes(task.state)) throw new BrainError("CONFLICT", `This task is already ${task.state}`);
    else stopTask(ctx.gov, task, ctx.actor);
    settle(ctx.gov, input.workspaceId);
    return {};
  });
  registry.command("task.checkpoint", (ctx, input) => {
    const task = directing(ctx, taskIn(ctx.db, input.workspaceId, input.taskId));
    const need = needOf(task);
    if (need?.kind !== "checkpoint") throw new BrainError("CONFLICT", "This task has no checkpoint waiting");
    const raise = Object.fromEntries(Object.entries(input.raise ?? {}).filter(([, value]) => value !== undefined));
    const root = budgetRootOf(ctx.db, task);
    if (need.reason === "budget" && need.limit === "storage") raiseStorage(ctx, taskOf(ctx.db, task.root_id), raise);
    else if (Object.keys(raise).length > 0) {
      if (need.reason !== "budget" || !(GOAL_LIMITS as readonly string[]).includes(need.limit ?? "")) throw new BrainError("INVALID_INPUT", "Limits are raised at a checkpoint that a used-up limit of the goal opened");
      if ("spendUsd" in raise && ctx.role !== "admin") throw new BrainError("FORBIDDEN", "Only an admin can raise what a goal may spend");
      if ("storageMb" in raise) throw new BrainError("INVALID_INPUT", "Storage is raised at a checkpoint that a full storage opened", [{ path: "raise.storageMb", message: "this checkpoint is not for storage" }]);
      const limits = limitsOf(ctx.gov, root);
      const none = (Object.keys(raise) as Array<keyof typeof RAISED>).find((key) => (limits?.[RAISED[key]] ?? 0) === 0);
      if (none) throw new BrainError("INVALID_INPUT", "This goal has no such limit to raise", [{ path: `raise.${none}`, message: "the goal has no limit of this kind" }]);
      append(ctx.db, { type: "task.budget_raised", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { ...raise, title: root.title }, actor: ctx.actor });
    }
    // Continuing with the limit still used up would hold the goal again at once: it is said instead.
    if (need.reason === "budget" && need.limit !== "storage") {
      const goal = goalOf(ctx.gov, task, ctx.now(), new Map());
      const hit = goal && (GOAL_LIMITS as readonly string[]).includes(need.limit ?? "") ? exhausted(goal, goal.used) : null;
      if (hit) throw new BrainError("CONFLICT", `${spentSummary(ctx.gov, goal as Goal, hit)}`);
      const capped = need.limit === "goal.max_subtasks" || need.limit === "goal.max_depth" ? capProblem(ctx.gov, task, forEachItems(task.for_each ?? "", scopeOf(ctx.db, task)).length) : null;
      if (capped) throw new BrainError("CONFLICT", `${capped.said}. Raise it in brain.toml first.`);
    }
    continueCheckpoint(ctx.gov, task, ctx.user?.name ?? "a person", input.goal);
    settle(ctx.gov, input.workspaceId);
    return {};
  });
  registry.command("task.steer", (ctx, input) => {
    const task = taskIn(ctx.db, input.workspaceId, input.taskId);
    const steers = input.priority !== undefined || input.paused !== undefined;
    if (input.instruction !== undefined) directing(ctx, task);
    else if (input.wake !== undefined) real(task);
    if ((steers || input.instruction !== undefined || input.wake !== undefined) && TERMINAL.includes(task.state)) throw new BrainError("CONFLICT", `This task is already ${task.state}`);
    if (input.instruction !== undefined && task.parent_id !== null) throw new BrainError("INVALID_INPUT", "A direction is given to a goal, not to a sub-task", [{ path: "instruction", message: "name the goal" }]);
    // Keeping its proof is said of a goal, ended or not.
    if (input.keep !== undefined) {
      if (task.parent_id !== null) throw new BrainError("INVALID_INPUT", "A proof is kept of a goal, not of a sub-task", [{ path: "keep", message: "name the goal" }]);
      if (input.keep && taskProof(ctx.gov, task)?.forgotten) throw new BrainError("CONFLICT", "The proof of this goal was forgotten already: the audit log keeps its digest");
      append(ctx.db, { type: "task.kept", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { keep: input.keep, title: task.title }, actor: ctx.actor });
    }
    if (input.wake) {
      if (wakeTree(ctx.gov, task.id, "person", ctx.actor) === 0) throw new BrainError("CONFLICT", "Nothing of this task waits for something outside Brain");
      settle(ctx.gov, input.workspaceId);
    }
    if (input.instruction !== undefined) direct(ctx.gov, task, input.instruction, ctx.user?.name ?? "a person", ctx.actor);
    if (steers) {
      const now = steerOf(ctx.db, task);
      // The task's own record: the priority it is to have and whether it waits; what the call leaves out stays as it is.
      append(ctx.db, { type: "task.steered", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { priority: input.priority ?? now.priority, paused: input.paused ?? now.paused, title: task.title }, actor: ctx.actor });
      if (input.paused !== undefined) pauseWork(ctx.db, task, input.paused);
    }
    return {};
  });
  registry.command("workspace.stopAll", (ctx, input) => {
    const roots = ctx.db.prepare("SELECT * FROM tasks WHERE workspace_id=? AND parent_id IS NULL AND state NOT IN ('done','failed','stopped')").all(input.workspaceId) as TaskRow[];
    for (const root of roots) stopTask(ctx.gov, root, ctx.actor);
    return { stopped: roots.length };
  });

  registry.command("task.retry", (ctx, input) => {
    const task = directing(ctx, taskIn(ctx.db, input.workspaceId, input.taskId));
    if (task.state !== "failed" && task.state !== "stopped" && needOf(task)?.kind !== "failed-subtask") throw new BrainError("CONFLICT", "Only a task that failed or was stopped, or whose sub-task did, can be tried again");
    // Done steps stay done, so a goal whose saved changes are gone would go on without them.
    if (lostChanges(ctx.db, task.root_id)) throw new BrainError("CONFLICT", "This goal cannot be tried again: its saved changes to the projects were forgotten, as the workspace's retention says. Start it again as a new goal");
    reviveTask(ctx.gov, task, ctx.actor);
    settle(ctx.gov, input.workspaceId);
    return {};
  });

  registry.command("task.check", (ctx, input) => {
    personCheck(ctx.gov, directing(ctx, taskIn(ctx.db, input.workspaceId, input.taskId)), input, ctx.actor, ctx.user?.name);
    settle(ctx.gov, input.workspaceId);
    return {};
  });

  registry.command("task.answer", (ctx, input) => {
    const task = directing(ctx, taskIn(ctx.db, input.workspaceId, input.taskId));
    if (needOf(task)?.kind !== "answer") throw new BrainError("CONFLICT", "This task has no question waiting for an answer");
    // The answer is kept with the question the agent asked; the next attempt of the task is given both.
    ctx.db.prepare("UPDATE tool_calls SET output_json=? WHERE task_id=? AND tool='task.ask' AND json_extract(output_json, '$.status')='waiting'").run(JSON.stringify({ status: "answered", answer: input.answer, by: ctx.user?.name ?? "a person", at: ctx.now() }), task.id);
    append(ctx.db, { type: "task.answered", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { answer: input.answer }, actor: ctx.actor });
    setState(ctx.gov, task, "ready", {}, ctx.actor);
    settle(ctx.gov, input.workspaceId);
    return {};
  });

  // --- queries ---

  registry.query("queue", (ctx, input) => {
    if (!ctx.user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    return queueOf(ctx.gov, ctx.user, input.workspaceId);
  });

  registry.query("tasks.list", (ctx, input) => {
    const oldest = input.order === "oldest";
    const first = ctx.db.prepare(oldest ? OLDEST : NEWEST);
    const way = oldest ? 1 : -1;
    const wanted = { parent: input.parentId ?? null, roots: input.rootsOnly ? 1 : 0, state: input.state ?? null, before: input.before ?? null, search: input.search === undefined ? null : like(input.search), limit: input.limit };
    // That end of each workspace, then that end of those: only the rows that are answered are summed up.
    const ids = listed(ctx, input.workspaceId).flatMap((workspace) => first.all({ ...wanted, workspace }) as Array<{ id: string; at: number; seq: number }>)
      .sort((a, b) => way * (a.at - b.at || a.seq - b.seq)).slice(0, input.limit).map((row) => row.id);
    const answered = summaries(ctx.db, "t.id IN (SELECT value FROM json_each(?)) ORDER BY t.created_at_ms DESC, t.rowid DESC", JSON.stringify(ids));
    const tasks = oldest ? [...answered].reverse() : answered;
    return { tasks: withLinks(ctx.db, tasks) };
  });

  registry.query("task.get", (ctx, input): Task => {
    const { db } = ctx;
    const row = db.prepare(`${SUMMARY} WHERE t.id=? AND t.workspace_id=?`).get(input.taskId, input.workspaceId) as SummaryRow | undefined;
    if (!row) throw new BrainError("NOT_FOUND", "Task not found");
    const inTree = `IN (${TREE} SELECT id FROM tree)`;
    const { models } = manifestOf(ctx.gov, row.snapshot_digest);
    /** What a queued attempt waits for outside Brain; read only for the queued ones, which are few. */
    const outsideOf = (attempt: { id: string; state: Attempt["state"] }): Pick<Attempt, "wait"> => {
      const wait = attempt.state === "queued" ? waitBlock(db, attemptOf(db, attempt.id), ctx.now()) : null;
      return wait ? { wait } : {};
    };
    const attempts = (db.prepare(`SELECT a.*, json_type(a.payload_json, '$.replan') IS NOT NULL AS replans, json_type(a.payload_json, '$.verify') IS NOT NULL AS verifies, json_extract(a.payload_json, '$.savepoint.at') AS saved_at_ms, json_extract(a.payload_json, '$.yield.reason') AS yielded, r.name AS runner, u.model, u.input_tokens, u.output_tokens, u.cached_input_tokens, ${COST} AS micro_usd FROM attempts a LEFT JOIN runners r ON r.id = a.runner_id LEFT JOIN usage u ON u.attempt_id = a.id
      WHERE a.task_id ${inTree} ORDER BY a.rowid`).all(row.id) as Array<{ id: string; task_id: string; kind: Attempt["kind"]; agent: string; state: Attempt["state"]; round: number; runner: string | null; engine: string | null; model: string | null;
      result: string | null; failure_json: string | null; input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; micro_usd: number | null; created_at_ms: number; started_at_ms: number | null; finished_at_ms: number | null; saved_at_ms: number | null; yielded: Attempt["yield"]; verifies: number; replans: number }>)
      .map((a): Attempt => ({
        priced: (a.micro_usd ?? 0) > 0 || (a.input_tokens ?? 0) + (a.output_tokens ?? 0) === 0 || models.some((model) => model.name === a.model && (model.input_usd_per_mtok ?? model.output_usd_per_mtok) !== undefined),
        id: a.id, taskId: a.task_id, kind: a.kind, agent: a.agent, state: a.state, round: a.round, runner: a.runner, engine: a.engine, model: a.model, result: a.result, failure: json<AttemptFailure>(a.failure_json),
        usage: { microUsd: a.micro_usd ?? 0, inputTokens: a.input_tokens ?? 0, outputTokens: a.output_tokens ?? 0, cachedInputTokens: a.cached_input_tokens ?? 0 }, createdAt: a.created_at_ms, startedAt: a.started_at_ms, finishedAt: a.finished_at_ms, savepointAt: a.saved_at_ms, yield: a.yielded, ...(a.verifies === 1 ? { verify: true as const } : {}), ...(a.replans === 1 ? { replan: true as const } : {}),
        ...(a.state === "running" ? { doing: doingOf(db, a.id) } : {}), ...outsideOf(a),
      }));
    const checks = (db.prepare(`SELECT c.*, u.name FROM checks c LEFT JOIN "user" u ON u.id = c.by_id AND c.by_kind='person' WHERE c.task_id ${inTree} ORDER BY c.id`).all(row.id) as
      Array<{ id: number; task_id: string; round: number; by_kind: "agent" | "person"; by_id: string; name: string | null; pass: number; score: number | null; findings: string; created_at_ms: number }>)
      .map((c): Check => ({ id: c.id, taskId: c.task_id, round: c.round, by: { kind: c.by_kind, id: c.by_id, name: c.name ?? (c.by_kind === "agent" && c.by_id === "brain" ? "Brain" : c.by_id) }, pass: c.pass === 1, score: c.score, findings: c.findings, at: c.created_at_ms }));
    const verified = new Map(checks.some((check) => check.by.id === "brain") ? verificationsOf(db, row.id).map((one) => [one.checkId, one.rows] as const) : []);
    const { calls: toolCalls, count: toolCallCount, unknown: unknownCalls } = callsOf(ctx.gov, row, input.view);
    const evaluation = replayOf(row);
    return {
      report: evaluation ? reportOf(ctx.gov, taskOf(db, evaluation.run)) : null,
      ...summary(row), goal: row.goal, result: row.result, output: json<JsonValue>(row.output_json), snapshotDigest: row.snapshot_digest, createdBy: row.created_by,
      waitsFor: waitsFor(db, row.id),
      steer: (({ priority, paused }) => ({ priority, paused }))(steerOf(db, row)), queued: queuedOf(ctx.gov, row.id),
      settings: { reviewBy: row.review_by, maxRounds: row.max_rounds, targetScore: row.target_score, approve: row.approve === 1, when: row.when_expr, candidates: json<number | string[]>(row.candidates_json), judge: row.judge },
      subtasks: (db.prepare(`${SUMMARY} WHERE t.id ${inTree} AND t.id != ? ORDER BY t.rowid`).all(row.id, row.id) as SummaryRow[]).map((sub): SubtaskSummary => ({ ...summary(sub), goal: sub.goal, waitsFor: waitsFor(db, sub.id) })),
      attempts, checks: checks.map((check) => { const verification = verified.get(check.id); return verification ? { ...check, verification } : check; }), toolCalls, toolCallCount, unknownCalls,
      plan: row.parent_id === null ? planOf(ctx.gov, row) : null,
      approvals: approvalsWhere(ctx.gov, `a.task_id ${inTree} ORDER BY a.rowid`, row.id),
      notes: (db.prepare(`SELECT n.id, COALESCE((SELECT task_id FROM attempts WHERE id = n.attempt_id), n.root_id) AS taskId, n.author, n.text, n.created_at_ms AS at, ${IS_DIRECTION} AS direction, ${IS_DISCARDED} AS discarded FROM notes n WHERE n.root_id=? ORDER BY n.id`).all(row.root_id) as Array<Omit<Note, "direction" | "discarded"> & { direction: number; discarded: number }>)
        .map(({ direction, discarded, ...note }): Note => ({ ...note, ...(direction === 1 ? { direction: true as const } : {}), ...(discarded === 1 ? { discarded: true as const } : {}) })),
      artifacts: db.prepare(`SELECT l.digest, l.name, l.kind, l.media_type AS mediaType, a.bytes, l.attempt_id AS attemptId FROM artifact_links l JOIN artifacts a ON a.digest = l.digest WHERE l.task_id ${inTree} AND l.kind NOT IN ('session','proof','proven') ORDER BY l.id`).all(row.id) as ArtifactLink[],
      pullRequests: db.prepare(`SELECT task_id AS taskId, project, branch, url, number, state, created_at_ms AS at FROM pull_requests WHERE task_id ${inTree} ORDER BY id`).all(row.id) as PullRequest[],
      usage: usageWhere(db, `u.task_id ${inTree}`, row.id), version: row.version,
      budget: budgetView(goalOf(ctx.gov, row, ctx.now(), new Map())),
      outcome: row.parent_id === null ? outcomeView(db, row) : null,
      progress: row.parent_id === null ? progressOf(ctx.gov, row) : null,
      proof: taskProof(ctx.gov, row),
      handoff: row.parent_id === null && input.view === "full" ? readGoalHandoff(ctx.gov, row) : null,
      handover: handoverOf(ctx.gov, row),
      heal: startedFor(db, `${HEAL}${row.id}`),
      learned: row.parent_id === null ? startedFor(db, `${LEARN}${row.id}`) : null,
    };
  });

  registry.query("task.events", (ctx, input) => {
    taskIn(ctx.db, input.workspaceId, input.taskId);
    if (!ctx.db.prepare(`SELECT 1 FROM attempts WHERE id=? AND task_id IN (${TREE} SELECT id FROM tree)`).get(input.attemptId, input.taskId)) throw new BrainError("NOT_FOUND", "Attempt not found");
    const rows = ctx.db.prepare("SELECT seq, at_ms AS at, body_json FROM attempt_events WHERE attempt_id=? AND seq>? ORDER BY seq LIMIT ?").all(input.attemptId, input.after, input.limit) as Array<{ seq: number; at: number; body_json: string }>;
    return { events: rows.map((row) => ({ ...(JSON.parse(row.body_json) as object), seq: row.seq, at: row.at }) as AttemptEvent) };
  });
}
