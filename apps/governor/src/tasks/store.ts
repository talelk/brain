import {
  BrainError, LIMIT_DEFAULTS, type Actor, type AttemptFailure, type AttemptKind, type Digest, type JsonValue, type SnapshotManifest, type StepSpec, type TaskNeed, type TaskState, type Outcome, type OutcomeInput, isEmptyOutcome, outcomeOf, OUTCOME_LINE_CHARS } from "@brain/contracts";
import { createHash } from "node:crypto";
import { newId } from "../ids";
import { beforeCommit, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { dropLinks } from "../trust/artifacts";
import { manifestOf } from "../workspace/store";
import { writeProof } from "../trust/proof";
import { readAhead } from "./routing";
import { learnFrom } from "./learn";
import { watchStrategy } from "./optimize";
import { fixesOf, isReplay, isRunGoal, markDue, taskOf, TERMINAL, type AttemptPayload, type TaskRow } from "./rows";
import { type AgentCaps, renderGoal, type PlannedTask, type Scope } from "./decide";
import { PERSON_STARTER, PLANNER_STARTER, playStarter, startableBy, startRefusal } from "./starters";

/** The few changes of tasks and attempts that every part of the work side makes (their rows are `tasks/rows.ts`). */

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
