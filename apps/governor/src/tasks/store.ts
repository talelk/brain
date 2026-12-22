import {
  BrainError, LIMIT_DEFAULTS, type Actor, type AttemptFailure, type AttemptKind, type AttemptState, type Digest, type FailureCause, type JsonValue, type SavePoint, type SnapshotManifest, type StepSpec, type TaskNeed, type TaskState,
  type Yield, type Criterion, type VerificationRow, type VerifyItem, type Outcome, type OutcomeInput, type QueueAction, isEmptyOutcome, outcomeOf, OUTCOME_LINE_CHARS, type Size, type AttemptContext, type AttemptRoute } from "@brain/contracts";
import { createHash, randomBytes } from "node:crypto";
import { beforeCommit, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { dropLinks } from "../trust/artifacts";
import { manifestOf } from "../workspace/store";
import { writeProof } from "../trust/proof";
import { readAhead } from "./routing";
import { learnFrom } from "./learn";
import { watchStrategy } from "./optimize";
import { ACTIVE_ATTEMPT } from "./states";
import type { Allowance } from "./budget";
import type { Progress } from "./progress";
import { type AgentCaps, renderGoal, type PlannedTask, type Scope, type StepSettings } from "./decide";
import { EVALUATION } from "../sql";
import { PERSON_STARTER, PLANNER_STARTER, playStarter, startableBy, startRefusal } from "./starters";

/** Tasks and attempts as rows, and the few writes every part of the work side shares. */
export interface TaskRow {
  readonly id: string; readonly workspace_id: string; readonly parent_id: string | null; readonly root_id: string; readonly position: number;
  readonly title: string; readonly goal: string; readonly agent: string | null; readonly state: TaskState; readonly snapshot_digest: Digest;
  readonly play: string | null; readonly inputs_json: string | null; readonly step_id: string | null; readonly item_index: number | null; readonly item_json: string | null;
  readonly for_each: string | null; readonly when_expr: string | null; readonly review_by: string | null; readonly max_rounds: number; readonly target_score: number | null;
  readonly approve: number; readonly candidates_json: string | null; readonly judge: string | null; readonly round: number;
  readonly result: string | null; readonly output_json: string | null; readonly needs_json: string | null; readonly created_by: string;
  readonly created_at_ms: number; readonly updated_at_ms: number; readonly started_at_ms: number | null; readonly finished_at_ms: number | null; readonly version: number;
  readonly kind_key: string | null;
}
export interface AttemptRow {
  readonly id: string; readonly workspace_id: string; readonly task_id: string; readonly kind: AttemptKind; readonly agent: string; readonly state: AttemptState;
  readonly round: number; readonly candidate: number | null; readonly runner_id: string | null; readonly engine: string | null;
  readonly fence: number; readonly offer_expires_at_ms: number | null; readonly lease_expires_at_ms: number | null; readonly tries: number; readonly available_at_ms: number;
  readonly payload_json: string; readonly result: string | null; readonly output_json: string | null; readonly failure_json: string | null;
  readonly receipt_json: string | null; readonly receipt_signature: string | null; readonly working_copy: Digest | null; readonly base_commits_json: string | null;
  readonly created_at_ms: number; readonly started_at_ms: number | null; readonly finished_at_ms: number | null;
}
/** What an attempt is given beyond its task: the attempts under check or judgement, or the approved call of an `act`. `offered` lists the stored bytes its offer named. */
export interface AttemptPayload {
  readonly review?: readonly string[];
  /** A check that runs verifications instead of asking a model: what a runner is to run, and the files the Governor already looked up. */
  readonly verify?: { readonly items: readonly VerifyItem[]; readonly files: readonly VerificationRow[] };
  /** What was verified of the result under check, for the reviewer. */
  readonly verification?: readonly VerificationRow[];
  /** A check of a whole goal: the criteria it is asked about. */
  readonly goal?: { readonly criteria: readonly Criterion[] };
  /** A check that runs what an evaluation case expects of a replay: evidence for its score, which decides nothing of the goal. */
  readonly expect?: true;
  /** A plan that adds the tasks a check of the goal found missing. */
  readonly followUp?: boolean;
  /** The projects this attempt changed, compared with what each of its runs started from. */
  readonly changed?: readonly string[];
  /** The call of an `act`: an approved one, or one that settles an unknown call (`reconciles`), by making it again or asking its check. */
  readonly act?: { readonly callId: string; readonly approvalId?: string; readonly tool: string; readonly input: JsonValue; readonly operationId?: string; readonly reconciles?: string; readonly how?: "repeat" | "check" };
  /** What was tried before this attempt, and why it was queued (`tasks/decide.ts`, `recoveryOf`). */
  readonly recovery?: Recovering;
  /** When every route of the model refused for quota: the earliest it may be asked again (`attempts/gateway.ts`). */
  readonly limited?: number;
  /** No model it was offered could be reached at its last call (`attempts/gateway.ts`). */
  readonly unreachable?: true;
  /** The failure of this attempt was tried again: it gives nothing of the round up. */
  readonly retried?: boolean;
  readonly offered?: readonly Digest[];
  /** Its offer granted no "*" host to a list that named it, because its goal holds restricted data. */
  readonly narrowed?: boolean;
  /** The commit of each project the attempt pushed to the git store, as of its last push; empty when its work ended with no change. */
  readonly stateCommits?: Readonly<Record<string, string>>;
  /** The latest save point of the attempt; its bytes are dropped (`session`, `outputs`) once the task ends. */
  readonly savepoint?: SavedProgress;
  /** Where the run that was last offered started: the last event held then, and what had been used by then (`attempts/savepoint.ts`). `startedAt`: when its runner acknowledged it. */
  readonly run?: { readonly after: number; readonly tokens: number; readonly microUsd: number; readonly meteredTokens: number; readonly meteredMicroUsd: number; readonly startedAt?: number };
  /** What the runs whose lease was taken back had used, summed; `ms`, how long they ran. */
  readonly lost?: { readonly tokens: number; readonly microUsd: number; readonly ms: number };
  /** What this attempt may use, fixed when it is claimed (`tasks/budget.ts`). */
  readonly allowance?: Allowance;
  /** Its calls answered from an earlier run (`tools/cache.ts`): the time that run answered, by call. */
  readonly reused?: Readonly<Record<string, number>>;
  /** What it was given, as its latest offer was built (`attempts/context.ts`). */
  readonly context?: AttemptContext;
  /** What the runner it was given to holds for it, fixed when it is claimed (`attempts/placement.ts`). */
  readonly reserve?: Size;
  /** The snapshot its latest offer was built on, which its receipt names: its task may move to another while the attempt still runs. */
  readonly snapshot?: Digest;
  /** Which model its agent's `[routing]` gave it, and why, fixed when it is claimed (`tasks/routing.ts`). */
  readonly route?: AttemptRoute;
  /** It is asked to yield (`tasks/steer.ts`): its task was done again, paused or handed over. Its runner is told when it renews its lease. */
  readonly asked?: "redo" | "pause" | "handoff";
  /** Directions were given to the goal while it was under way: its runner is told them when it renews its lease. */
  readonly direct?: true;
  /** The number of the latest direction its offer held, and of the latest one its session said it took. */
  readonly said?: number;
  readonly heard?: number;
  /** A plan that changes the goal's plan (`tasks/replan.ts`): why, the directions it answers, and how often its answer was refused. */
  readonly replan?: { readonly reason: "direction" | "stalled"; readonly directions: readonly number[]; readonly byToken?: boolean; readonly initial?: boolean; readonly summary?: string; readonly refusals?: number };
  /** Why it ended on purpose before its work did, and the replies it counted. */
  readonly yield?: Yield;
  readonly turns?: number;
  /** For a slice: whether it moved the work on (`tasks/slices.ts`). */
  readonly moved?: boolean;
  /** What the attempt left that its goal did not have before (`tasks/progress.ts`). */
  readonly progress?: Progress;
  /** How many of the engine's own tools it called, counted when it ended: the events that say so are forgotten later (scorecards). */
  readonly native?: number;
  /**
   * The wait this queued attempt carries (`tasks/wait.ts`): the work that goes on when it ends, or the check that is run again, with how
   * often it ran, failed in a row, and the time to the run before.
   */
  readonly wait?: { readonly call: string; readonly runs?: number; readonly failures?: number; readonly delay?: number };
}
/**
 * Why an attempt waits to be tried again (`cause`), what was tried already, for a lost runner the number of the save point at the last
 * loss and how many there were, `outages`, how many tries in a row found no model to reach, and `over`, the MB its sandbox ran out of: it is tried once with the next size up.
 */
interface Recovering { readonly cause?: FailureCause; readonly badAnswers?: number; readonly compacted?: boolean; readonly compact?: boolean; readonly savepoint?: number; readonly losses?: number; readonly outages?: number; readonly over?: number }
/** What an attempt that does the same work again is given of the one before: what it is to do, and nothing its run left. */
export function carried(payload: AttemptPayload): AttemptPayload {
  const { stateCommits: _pushed, changed: _changed, offered: _offered, savepoint: _saved, run: _run, lost: _lost, allowance: _allowed, reserve: _reserved, context: _given, reused: _reused, asked: _asked, direct: _direct, said: _said, heard: _heard, yield: _yielded, turns: _turns, moved: _moved, progress: _found, native: _native, recovery: _tried, limited: _limited, unreachable: _unreachable, retried: _retried, wait: _waited, route: _routed, ...rest } = payload;
  return rest;
}
/** A save point as the Governor keeps it: its number within the attempt, when it was recorded and the last event before it. */
export type SavedProgress = SavePoint & { readonly seq: number; readonly at: number; readonly lastEvent: number };

export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString("base64url").replace(/[-_]/gu, "x")}`;
/** The UTC day a moment falls on, `YYYY-MM-DD`: the day spend and standing approvals are counted by. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const TERMINAL: readonly TaskState[] = ["done", "failed", "stopped"];
export { ACTIVE_ATTEMPT };
export const json = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));
/**
 * Whether an attempt calls a model: not an approved call (`act`), and not a check that only runs verifications. What uses none waits for no
 * budget and holds none. `MODEL_ATTEMPT` is the same as a condition on `attempts a`.
 */
export const usesModel = (attempt: Pick<AttemptRow, "kind" | "payload_json">): boolean => attempt.kind !== "act" && payloadOf(attempt as AttemptRow).verify === undefined;
export const MODEL_ATTEMPT = "a.kind != 'act' AND json_type(a.payload_json, '$.verify') IS NULL";

export function taskOf(db: Db, taskId: string): TaskRow {
  const row = db.prepare("SELECT * FROM tasks WHERE id=?").get(taskId) as TaskRow | undefined;
  if (!row) throw new BrainError("NOT_FOUND", "Task not found");
  return row;
}
/** A task of the workspace the caller named; one of another workspace does not exist for them. */
export function taskIn(db: Db, workspaceId: string, taskId: string): TaskRow {
  const row = db.prepare("SELECT * FROM tasks WHERE id=? AND workspace_id=?").get(taskId, workspaceId) as TaskRow | undefined;
  if (!row) throw new BrainError("NOT_FOUND", "Task not found");
  return row;
}
export function attemptOf(db: Db, attemptId: string): AttemptRow {
  const row = db.prepare("SELECT * FROM attempts WHERE id=?").get(attemptId) as AttemptRow | undefined;
  if (!row) throw new BrainError("NOT_FOUND", "Attempt not found");
  return row;
}
export const payloadOf = (attempt: AttemptRow): AttemptPayload => JSON.parse(attempt.payload_json) as AttemptPayload;
export const failureOf = (attempt: AttemptRow): AttemptFailure | null => json<AttemptFailure>(attempt.failure_json);
export const needOf = (task: TaskRow): TaskNeed | null => json<TaskNeed>(task.needs_json);

/**
 * An evaluation (docs/model.md, "Evaluation cases"): `eval:<run>` marks the goal that holds a run's report, `eval:<run>:<case>` every task of a
 * goal that replays a case of it. Nothing of them is real: no effect, no person asked, nothing learned from or told.
 */
export const isReplay = (task: Pick<TaskRow, "created_by">): boolean => task.created_by.startsWith(EVALUATION);
/** The run a task of an evaluation belongs to, and the case it replays (none for the goal of the run itself). */
export function replayOf(task: Pick<TaskRow, "created_by">): { readonly run: string; readonly name?: string } | undefined {
  if (!isReplay(task)) return undefined;
  const [, run = "", name] = task.created_by.split(":");
  return { run, ...(name === undefined ? {} : { name }) };
}
/** Whether a task is the goal that holds the report of a run. */
export const isRunGoal = (task: Pick<TaskRow, "id" | "created_by">): boolean => task.created_by === `${EVALUATION}${task.id}`;
/** What a list says beside the title of a goal Brain named itself: one of an evaluation, or one that looks into or learns from another. */
export const namedByBrain = (task: Pick<TaskRow, "created_by">): { readonly evaluation?: true; readonly made?: true } =>
  (isReplay(task) ? { evaluation: true } : /^(?:heal|learn|revert):/u.test(task.created_by) ? { made: true } : {});

/** Brain writes on a goal's shared board under this name, in any casing; every other note with no attempt is a person's direction. */
export const NOTE_FROM_BRAIN = "Brain";
/** A person's name as the author of a note: never Brain's own, however it is written. */
export const directionAuthor = (name: string): string => (name.trim().toLowerCase() === NOTE_FROM_BRAIN.toLowerCase() ? `${name} (person)` : name);
/** Whether a row of `notes` (as `n`) is a direction a person set aside with the change it asked for (`task.discarded`). */
export const IS_DISCARDED = "EXISTS (SELECT 1 FROM events d, json_each(d.payload_json, '$.directions') j WHERE d.subject = 'task:' || n.root_id AND d.type = 'task.discarded' AND j.value = n.id)";
/** Whether a row of `notes` (as `n`) is a person's direction to its goal. */
export const IS_DIRECTION = `(n.attempt_id IS NULL AND lower(n.author) != '${NOTE_FROM_BRAIN.toLowerCase()}')`;
/** Writes a note on the shared board of the goal a task belongs to. */
export function writeNote(gov: Gov, task: Pick<TaskRow, "workspace_id" | "root_id">, author: string, attemptId: string | null, text: string): number {
  return Number(gov.db.prepare("INSERT INTO notes(workspace_id, root_id, author, attempt_id, text, created_at_ms) VALUES (?,?,?,?,?,?)").run(task.workspace_id, task.root_id, author, attemptId, text, gov.clock.nowMs()).lastInsertRowid);
}

/** The last few things an attempt did, oldest first, as short labels (a tool or call named, the first words it said). */
export function doingOf(db: Db, attemptId: string): QueueAction[] {
  const rows = db.prepare("SELECT kind, body_json AS body, at_ms AS at FROM attempt_events WHERE attempt_id = ? AND kind IN ('tool.call','native.call','text','status') ORDER BY seq DESC LIMIT 12").all(attemptId) as Array<{ kind: string; body: string; at: number }>;
  const out: QueueAction[] = [];
  for (const row of rows) {
    const body = JSON.parse(row.body) as { tool?: string; name?: string; text?: string; channel?: string; detail?: string };
    if (row.kind === "tool.call" && body.tool) out.push({ kind: "tool", label: body.tool, at: row.at });
    else if (row.kind === "native.call" && body.name) out.push({ kind: "native", label: body.name, at: row.at });
    else if (row.kind === "text" && body.channel === "assistant" && body.text?.trim()) out.push({ kind: "text", label: body.text.trim().replace(/\s+/gu, " ").slice(0, 140), at: row.at });
    else if (row.kind === "status" && body.detail) out.push({ kind: "status", label: body.detail.slice(0, 80), at: row.at });
    if (out.length === 5) break;
  }
  return out.reverse();
}

export function settingsOf(task: TaskRow): StepSettings {
  return {
    agent: task.agent, reviewBy: task.review_by, maxRounds: task.max_rounds, targetScore: task.target_score, approve: task.approve === 1,
    candidates: json<number | string[]>(task.candidates_json), judge: task.judge,
  };
}

/** The step of the Play a task was made from, as the task's snapshot holds it. */
export function stepOf(gov: Gov, task: TaskRow): StepSpec | undefined {
  if (task.step_id === null) return undefined;
  const root = task.id === task.root_id ? task : taskOf(gov.db, task.root_id);
  if (root.play !== null) return manifestOf(gov, task.snapshot_digest).plays[root.play]?.step.find((step) => step.id === task.step_id);
  // A replay of one step (evaluation/run.ts) is asked for that step's outputs; what proves it is what its case expects.
  const of = isReplay(root) ? (json<{ replayedStep?: { play: string; id: string } }>(root.inputs_json))?.replayedStep : undefined;
  const found = of?.id === task.step_id ? manifestOf(gov, task.snapshot_digest).plays[of.play]?.step.find((step) => step.id === of.id) : undefined;
  if (!found) return undefined;
  const { verify: _verify, when: _when, for_each: _each, goal: _goal, ...step } = found;
  return step;
}

/** What the templates of a task's step can read: the inputs of its Play, the results of the Play's steps so far, and its own item. */
export function scopeOf(db: Db, task: TaskRow): Scope {
  const root = task.id === task.root_id ? task : taskOf(db, task.root_id);
  const steps: Record<string, { result: string; output: JsonValue | null }> = {};
  for (const row of db.prepare("SELECT step_id, result, output_json FROM tasks WHERE parent_id=? AND step_id IS NOT NULL AND state='done'").all(root.id) as Array<{ step_id: string; result: string | null; output_json: string | null }>) {
    steps[row.step_id] = { result: row.result ?? "", output: json<JsonValue>(row.output_json) };
  }
  const item = json<JsonValue>(task.item_json);
  return { inputs: json<Record<string, JsonValue>>(root.inputs_json) ?? {}, steps, ...(item === null ? {} : { item }) };
}

/** The goals whose tasks or attempts changed since the timer last looked, by database: what no change settled at once is settled at its next tick. */
const changed = new WeakMap<Db, Set<string>>();
export function markDue(db: Db, rootId: string): void {
  const due = changed.get(db);
  if (due) due.add(rootId);
  else changed.set(db, new Set([rootId]));
}
/** The goals marked since the last call; they are forgotten. A goal of a change that was rolled back may be among them, and costs one look. */
export function takeDue(db: Db): string[] {
  const due = [...(changed.get(db) ?? [])];
  changed.delete(db);
  return due;
}

/** JSON with its keys in order, so two values are equal when their text is. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
/**
 * What makes two goals the same (docs/model.md, "When a newer identical task made a waiting one useless"): a goal's Play and inputs, else its
 * words, as a digest on its root. A sub-task has none, and neither has a heal goal or a replay, which supersede nothing and are not superseded.
 */
function kindKeyOf(input: NewTask): string | null {
  if (input.parent !== null || /^(?:heal|eval|revert):/u.test(input.createdBy)) return null;
  // A goal's words on other commits are other work.
  const said = input.play === undefined ? [null, input.goal, ...(input.inputs?.["commits"] ? [input.inputs["commits"]] : [])] : [input.play, input.inputs ?? {}];
  return createHash("sha256").update(canonical(said)).digest("hex");
}

export interface NewTask {
  readonly workspaceId: string; readonly parent: TaskRow | null; readonly snapshotDigest: Digest; readonly title: string; readonly goal: string; readonly agent: string | null;
  readonly state: TaskState; readonly createdBy: string; readonly position?: number; readonly play?: string; readonly inputs?: Readonly<Record<string, JsonValue>>;
  readonly step?: StepSpec; readonly item?: { readonly index: number; readonly value: JsonValue }; readonly after?: readonly string[];
  /** Given when the task is to be named by its own id before it is made. */
  readonly id?: string;
  /** Who hands the agent this work, where that is not plain from the rest (docs/model.md, "An agent"). */
  readonly starter?: string;
}

/** Who a new task's agent is given work by: the starter named, else a heal, learning or revert goal, else the Play of a step, else a person. Undefined for a replay and for Brain's own upkeep. */
function starterOf(db: Db, input: NewTask, actor: Actor): string | undefined {
  const by = /^(heal|learn|revert|eval):/u.exec(input.createdBy)?.[1];
  if (by === "eval") return undefined;
  if (input.starter !== undefined) return input.starter;
  if (by !== undefined) return by;
  if (input.step !== undefined && input.parent !== null) {
    const play = db.prepare("SELECT play FROM tasks WHERE id=?").get(input.parent.root_id) as { play: string | null } | undefined;
    return play?.play ? playStarter(play.play) : undefined;
  }
  return actor.kind === "person" || actor.kind === "token" ? PERSON_STARTER : undefined;
}
/** Inserts a task. A task made from a step carries the step's settings; the copies of a `for_each` step carry them instead of their group. */
export function insertTask(gov: Gov, actor: Actor, input: NewTask): TaskRow {
  const { db } = gov;
  const id = input.id ?? newId("t");
  const now = gov.clock.nowMs();
  const { step, parent } = input;
  const forEach = input.item === undefined ? step?.for_each : undefined;
  const group = forEach !== undefined;
  const starter = !group && input.agent !== null ? starterOf(db, input, actor) : undefined;
  const refused = starter === undefined ? undefined : startRefusal(manifestOf(gov, input.snapshotDigest).agents, input.agent as string, starter);
  if (refused !== undefined) throw new BrainError("CONFLICT", refused);
  const position = input.position ?? (parent ? (db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM tasks WHERE parent_id=?").get(parent.id) as { next: number }).next : 0);
  db.prepare(`INSERT INTO tasks(id, workspace_id, parent_id, root_id, position, title, goal, agent, state, snapshot_digest, play, inputs_json, step_id, item_index, item_json, for_each, when_expr,
      review_by, max_rounds, target_score, approve, candidates_json, judge, created_by, created_at_ms, updated_at_ms, kind_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, input.workspaceId, parent?.id ?? null, parent?.root_id ?? id, position, input.title.replace(/\p{Surrogate}/gu, "\uFFFD"), input.goal, group ? null : input.agent, input.state, input.snapshotDigest,
    input.play ?? null, input.inputs ? JSON.stringify(input.inputs) : null, step?.id ?? null, input.item?.index ?? null, input.item ? JSON.stringify(input.item.value) : null,
    forEach ?? null, input.item === undefined ? (step?.when ?? null) : null,
    group ? null : (step?.review_by ?? null), step?.max_rounds ?? LIMIT_DEFAULTS.max_rounds, group ? null : (step?.target_score ?? null), !group && step?.approve ? 1 : 0,
    !group && step?.candidates !== undefined ? JSON.stringify(step.candidates) : null, group ? null : (step?.judge ?? null), input.createdBy, now, now, kindKeyOf(input),
  );
  markDue(db, parent?.root_id ?? id);
  for (const waitsFor of input.after ?? []) db.prepare("INSERT OR IGNORE INTO task_deps(task_id, waits_for) VALUES (?,?)").run(id, waitsFor);
  append(db, { type: "task.created", workspaceId: input.workspaceId, subject: `task:${id}`, payload: { title: input.title, agent: input.agent, parentId: parent?.id ?? null, play: input.play ?? null, stepId: step?.id ?? null }, actor });
  return taskOf(db, id);
}

/** Moves a task to a state, with why it needs a person or what it resulted in, and records it. */
export function setState(gov: Gov, task: TaskRow, state: TaskState, change: { readonly need?: TaskNeed; readonly result?: string; readonly output?: JsonValue | null; readonly round?: number; readonly goal?: string } = {}, actor?: Actor): TaskRow {
  const now = gov.clock.nowMs();
  const need = state === "needs_you" ? (change.need ?? null) : null;
  gov.db.prepare(`UPDATE tasks SET state=?, needs_json=?, result=COALESCE(?, result), output_json=CASE WHEN ? THEN ? ELSE output_json END, round=?, goal=?, updated_at_ms=?,
      finished_at_ms=?, version=version+1 WHERE id=?`).run(
    state, need ? JSON.stringify(need) : null, change.result ?? null, change.result !== undefined ? 1 : 0, change.output === undefined || change.output === null ? null : JSON.stringify(change.output),
    change.round ?? task.round, change.goal ?? task.goal, now, TERMINAL.includes(state) ? now : null, task.id,
  );
  markDue(gov.db, task.root_id);
  if (TERMINAL.includes(state)) {
    dropSessions(gov, task.id);
    cancelWaits(gov.db, task.id);
  }
  if ((state === "done" || state === "failed") && state !== task.state) noteFixOutcome(gov, task, state);
  // Work a fix revived that needs a person because its check failed has not been helped by it either.
  else if (need?.kind === "check" && gov.db.prepare("SELECT 1 FROM checks WHERE task_id=? AND pass=0 AND created_at_ms >= ? LIMIT 1").get(task.id, fixesOf(gov.db, task.id).at(-1)?.at ?? Number.MAX_SAFE_INTEGER)) noteFixOutcome(gov, task, "failed", true);
  // A goal that succeeds may be worth writing down (tasks/learn.ts): looked at once the transaction that ends it has said all there is to say.
  if (state === "done" && state !== task.state && task.parent_id === null) beforeCommit(gov.db, `learn:${task.id}`, () => learnFrom(gov, task.id));
  // A goal that ended may be the one a watched change waited for (tasks/optimize.ts), once everything of its ending is said.
  if ((state === "done" || state === "failed") && state !== task.state && task.parent_id === null) beforeCommit(gov.db, `watch:${task.workspace_id}`, () => watchStrategy(gov, task.id));
  // A goal that ends leaves its proof, written once the transaction that ends it has said all there is to say.
  // The goal of an evaluation does no work: its report, which the audit log holds, is what it leaves.
  if (TERMINAL.includes(state) && task.parent_id === null && !isRunGoal(task)) beforeCommit(gov.db, `proof:${task.id}`, () => writeProof(gov, task.id));
  if (state !== task.state || (need !== null && JSON.stringify(need) !== task.needs_json)) {
    append(gov.db, {
      type: `task.${state}`, workspaceId: task.workspace_id, subject: `task:${task.id}`,
      payload: { from: task.state, title: task.title, root: task.parent_id === null, ...(need ? { need: need as unknown as JsonValue } : {}), ...(change.round !== undefined ? { round: change.round } : {}), ...(isReplay(task) ? { evaluation: true } : {}) },
      actor: actor ?? { kind: "system", id: "governor" },
    });
  }
  return taskOf(gov.db, task.id);
}

/** The event on a healed task that says an approved fix was applied to it: `{approvalId, heal, commit}`. */
export const FIX_APPLIED = "fix.applied";
export interface AppliedFix { readonly approvalId: string; readonly heal: string; readonly commit: string; readonly at: number; /** How the task ended when it ran again, once that is known. */ readonly outcome?: "verified" | "failed" }

/** The fixes applied to a task, oldest first, each with how the task ended after it. Read along `events_subject`. */
export function fixesOf(db: Db, taskId: string): AppliedFix[] {
  const rows = db.prepare(`SELECT payload_json AS payload, created_at_ms AS at FROM events WHERE subject=? AND type='${FIX_APPLIED}' ORDER BY seq`).all(`task:${taskId}`) as Array<{ payload: string; at: number }>;
  return rows.map((row) => {
    const applied = JSON.parse(row.payload) as { approvalId: string; heal: string; commit: string };
    const ended = db.prepare("SELECT type FROM events WHERE subject=? AND type IN ('fix.verified','fix.failed') ORDER BY seq DESC LIMIT 1").get(`approval:${applied.approvalId}`) as { type: string } | undefined;
    return { ...applied, at: row.at, ...(ended ? { outcome: ended.type === "fix.verified" ? "verified" as const : "failed" as const } : {}) };
  });
}

/**
 * When a task a fix was applied to ends, how it ended is recorded on the fix's approval (`fix.verified|fix.failed`), once. A failure only the
 * infrastructure caused, and a result a person passed over a failed check, say nothing of the fix.
 */
function noteFixOutcome(gov: Gov, task: TaskRow, state: "done" | "failed", byCheck = false): void {
  const { db } = gov;
  const fix = fixesOf(db, task.id).at(-1);
  if (!fix || fix.outcome !== undefined) return;
  if (state === "done" && db.prepare("SELECT 1 FROM events WHERE subject=? AND type IN ('task.waived','task.sampled') AND created_at_ms>=? LIMIT 1").get(`task:${task.id}`, fix.at)) return;
  // A check that failed says something of the fix, whatever else the infrastructure did.
  if (state === "failed" && !byCheck) {
    const failures = (db.prepare("SELECT failure_json AS failure FROM attempts WHERE task_id=? AND created_at_ms>=? AND failure_json IS NOT NULL").all(task.id, fix.at) as Array<{ failure: string }>).map((row) => JSON.parse(row.failure) as AttemptFailure);
    if (failures.length > 0 && failures.every((failure) => failure.infrastructure)) return;
  }
  append(db, {
    type: state === "done" ? "fix.verified" : "fix.failed", workspaceId: task.workspace_id, subject: `approval:${fix.approvalId}`,
    payload: { taskId: task.id, heal: fix.heal, commit: fix.commit }, actor: { kind: "system", id: "governor" },
  });
}

/** A task that ended, was done again or went to another agent waits for nothing outside any more (`tasks/wait.ts`). */
export const cancelWaits = (db: Db, taskId: string): void =>
  void db.prepare("UPDATE tool_calls SET output_json=json_set(output_json, '$.status', 'cancelled') WHERE task_id=? AND tool='task.wait' AND outcome='succeeded' AND json_extract(output_json, '$.status') = 'waiting'").run(taskId);

/** A task that ended keeps no engine session and no saved copy of `/out`: only that its attempts had saved, and when. */
function dropSessions(gov: Gov, taskId: string): void {
  dropLinks(gov, gov.db.prepare("SELECT id, digest FROM artifact_links WHERE task_id=? AND kind IN ('session','context')").all(taskId) as Array<{ id: number; digest: Digest }>);
  gov.db.prepare("UPDATE attempts SET payload_json=json_remove(payload_json, '$.savepoint.session', '$.savepoint.outputs') WHERE task_id=? AND json_type(payload_json, '$.savepoint') IS NOT NULL").run(taskId);
}

export interface NewAttempt { readonly task: TaskRow; readonly kind: AttemptKind; readonly agent: string; readonly candidate?: number | null; readonly payload?: AttemptPayload; readonly tries?: number; readonly delayMs?: number }
export function queueAttempt(gov: Gov, input: NewAttempt): string {
  const id = newId("a");
  const now = gov.clock.nowMs();
  const { task } = input;
  gov.db.prepare("INSERT INTO attempts(id, workspace_id, task_id, kind, agent, state, round, candidate, tries, available_at_ms, payload_json, created_at_ms) VALUES (?,?,?,?,?,'queued',?,?,?,?,?,?)")
    .run(id, task.workspace_id, task.id, input.kind, input.agent, task.round, input.candidate ?? null, input.tries ?? 0, now + (input.delayMs ?? 0), JSON.stringify(input.payload ?? {}), now);
  markDue(gov.db, task.root_id);
  if (input.kind === "plan") readAhead(gov, task.workspace_id);
  append(gov.db, { type: "attempt.queued", workspaceId: task.workspace_id, subject: `attempt:${id}`, payload: { taskId: task.id, kind: input.kind, agent: input.agent, round: task.round }, actor: { kind: "system", id: "governor" } });
  return id;
}

// --- a Play, or a plan, to tasks ---

/** Says what a goal's outcome is from now on (docs/model.md, "What done means"); an empty one takes it away. It has no column (tasks/outcome.ts). */
export function writeOutcome(gov: Gov, actor: Actor, root: Pick<TaskRow, "id" | "workspace_id" | "title">, outcome: Outcome): void {
  append(gov.db, { type: "task.outcome", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, ...outcome } as unknown as JsonValue, actor });
}

/** A Play's `[outcome]` with its inputs filled in; null when nothing of it is left. */
function playOutcome(declared: OutcomeInput, scope: Scope): Outcome | null {
  const filled = (lines: readonly string[]): string[] => lines.map((line) => renderGoal(line, scope).slice(0, OUTCOME_LINE_CHARS));
  const outcome = outcomeOf({ acceptance: filled(declared.acceptance), constraints: filled(declared.constraints), deliverables: filled(declared.deliverables) });
  return isEmptyOutcome(outcome) ? null : outcome;
}

/** The agents a snapshot holds. */
export const agentsOf = (manifest: SnapshotManifest): ReadonlySet<string> => new Set(Object.keys(manifest.agents));
/** The agents of a workspace, each with what it can do. */
export const agentCapsOf = (manifest: SnapshotManifest, starter?: string): ReadonlyMap<string, AgentCaps> => new Map((starter === undefined ? Object.entries(manifest.agents) : startableBy(manifest.agents, starter)).map(([name, agent]) => [name, { tools: agent.tools, writes: agent.native === "all" }]));

/** The root task of a Play and one sub-task per step, each waiting for the steps it names in `after`. An outcome given with it replaces the Play's. */
export function createFromPlay(gov: Gov, actor: Actor, input: { workspaceId: string; snapshotDigest: Digest; play: string; inputs: Readonly<Record<string, JsonValue>>; title?: string | undefined; goal?: string | undefined; createdBy: string; outcome?: Outcome | undefined }): TaskRow {
  const play = manifestOf(gov, input.snapshotDigest).plays[input.play];
  if (!play) throw new BrainError("NOT_FOUND", `The workspace has no Play ${input.play}`);
  const root = insertTask(gov, actor, {
    workspaceId: input.workspaceId, parent: null, snapshotDigest: input.snapshotDigest, title: input.title ?? play.title, goal: input.goal ?? (play.description || play.title), agent: null,
    state: "running", createdBy: input.createdBy, play: input.play, inputs: input.inputs,
  });
  const scope: Scope = { inputs: input.inputs, steps: {} };
  const outcome = input.outcome ?? (play.outcome ? playOutcome(play.outcome, scope) : null);
  if (outcome) writeOutcome(gov, actor, root, outcome);
  const byStep = new Map<string, string>();
  for (const [position, step] of play.step.entries()) {
    const agent = step.agent ?? (Array.isArray(step.candidates) ? (step.candidates[0] ?? null) : null);
    const task = insertTask(gov, actor, {
      workspaceId: input.workspaceId, parent: root, snapshotDigest: input.snapshotDigest, title: step.id, goal: renderGoal(step.goal ?? root.goal, scope, true), agent, state: "waiting",
      createdBy: input.createdBy, position, step, after: step.after.map((id) => byStep.get(id) as string),
    });
    byStep.set(step.id, task.id);
  }
  return root;
}

/**
 * The sub-tasks a plan proposes, under the task that asked for the plan. `after` names titles of the same plan. A follow-up plan's tasks also
 * wait for the tasks `since`, so that they start from what those did.
 */
export function createPlanned(gov: Gov, actor: Actor, parent: TaskRow, tasks: readonly PlannedTask[], since: readonly string[] = []): void {
  const byTitle = new Map<string, string>();
  for (const planned of tasks) {
    const task = insertTask(gov, actor, {
      workspaceId: parent.workspace_id, parent, snapshotDigest: parent.snapshot_digest, title: planned.title, goal: planned.goal, agent: planned.agent, state: "waiting",
      createdBy: parent.created_by, after: [...since, ...planned.after.map((title) => byTitle.get(title) as string)], starter: PLANNER_STARTER,
    });
    byTitle.set(planned.title, task.id);
  }
}
