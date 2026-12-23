import { domainDigest, type Actor, type Digest, type Effect, type JsonValue, type OfferAct, type Reconciled, type ReportedOutcome, type ToolOutcome, type UnknownCallOutput, type Wait } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { lookUp } from "../tools/lookup";
import { running } from "../tools/running";
import { finishCall } from "../trust/approvals";
import { manifestOf } from "../workspace/store";
import { attemptOf, isReplay, needOf, payloadOf, taskOf, TERMINAL, type AttemptRow, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { queueAttempt, setState } from "./store";

/**
 * Calls whose outcome is unknown (docs/model.md, "A tool"; docs/architecture.md section 7). A call with an effect is **open** while its end is
 * not known: recorded as unknown, or being carried out by the Governor itself. Nothing more of its task runs until it is settled: made again
 * with the same operation id when its tool is `idempotent`, looked up by the tool's `check` or by Brain itself, or answered by a person.
 */

/** A call that is not known to have ended: unknown, or one the Governor is carrying out. A condition on `tool_calls c`; read calls are never open. */
export const OPEN = `c.effect != 'read' AND ((c.outcome='failed' AND json_extract(c.output_json, '$.unknown')=1) OR (c.outcome IN ('pending','held') AND json_extract(c.output_json, '$.executing') IS NOT NULL))`;
/** How many times an idempotent call is made again before a check or a person is asked. */
const REPEAT_TRIES = 2;

export interface CallRow {
  readonly id: string; readonly workspace_id: string; readonly task_id: string; readonly attempt_id: string; readonly tool: string; readonly effect: Effect;
  readonly input_json: string; readonly input_digest: Digest; readonly output_json: string | null; readonly outcome: ToolOutcome | "pending"; readonly approval_id: string | null;
  readonly created_at_ms: number; readonly finished_at_ms: number | null;
}
export const callOf = (db: Db, id: string): CallRow | undefined => db.prepare("SELECT * FROM tool_calls WHERE id=?").get(id) as CallRow | undefined;
const outputOf = (call: Pick<CallRow, "output_json">): Record<string, JsonValue> => {
  const value = call.output_json === null ? null : (JSON.parse(call.output_json) as JsonValue);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : {};
};
export const isUnknownCall = (call: Pick<CallRow, "outcome" | "output_json">): boolean => call.outcome === "failed" && outputOf(call)["unknown"] === true;
/** `isUnknownCall` said of the row `tool_calls` in SQL. */
export const UNKNOWN_CALL = "outcome = 'failed' AND json_extract(output_json, '$.unknown') = 1";
export const isExecuting = (call: Pick<CallRow, "outcome" | "output_json">): boolean => (call.outcome === "pending" || call.outcome === "held") && outputOf(call)["executing"] !== undefined;

/** The open calls of a task, oldest first. Read through the index on the task, so it costs what the task has called. */
export const openCalls = (db: Db, taskId: string): CallRow[] => db.prepare(`SELECT c.* FROM tool_calls c WHERE c.task_id=? AND ${OPEN} ORDER BY c.rowid`).all(taskId) as CallRow[];

/** The act attempt that is settling a call of the task right now: queued, offered or running. */
const settling = (db: Db, taskId: string): { id: string; tool: string } | undefined =>
  db.prepare(`SELECT id, json_extract(payload_json, '$.act.tool') AS tool FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND kind='act' AND json_extract(payload_json, '$.act.reconciles') IS NOT NULL LIMIT 1`).get(taskId) as { id: string; tool: string } | undefined;

/** The fence of the run that made a call, as its id carries it. */
const fenceOf = (callId: string): number | undefined => { const found = /-f(\d+)-call-\d+$/u.exec(callId); return found ? Number(found[1]) : undefined; };

/**
 * The logical operation a call is part of: the task, the candidate, the tool, its input and how many identical calls of it had succeeded
 * before this one. A call that failed or is unknown keeps the id, so that making it again is the same operation. Nothing is stored.
 */
export function operationIdOf(db: Db, callId: string): string {
  const row = db.prepare("SELECT c.rowid AS at, c.task_id, c.tool, c.input_digest, a.candidate FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id WHERE c.id=?").get(callId) as
    { at: number; task_id: string; tool: string; input_digest: Digest; candidate: number | null };
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id WHERE c.task_id=? AND c.tool=? AND c.input_digest=? AND c.outcome='succeeded' AND a.candidate IS ? AND c.rowid < ?")
    .get(row.task_id, row.tool, row.input_digest, row.candidate, row.at) as { n: number };
  return `op_${domainDigest("brain:operation:v1", [row.task_id, row.candidate, row.tool, row.input_digest, n]).slice("sha256:".length, "sha256:".length + 32)}`;
}

/**
 * Records that a task's work goes on after a change of the plan did it again, or with another agent: what it did outside until now is not
 * done again unasked.
 */
export function markCarried(gov: Gov, task: Pick<TaskRow, "id" | "workspace_id">, type: "task.redone" | "task.handed_over", payload: { readonly [key: string]: JsonValue }, actor: Actor): void {
  const { calls } = gov.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS calls FROM tool_calls WHERE task_id=?").get(task.id) as { calls: number };
  append(gov.db, { type, workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { ...payload, calls }, actor });
}

/** How a task that is done again is told why, in the record's words. */
export const redoWords = (why: string): string => `The plan changed. Do this again: ${why}`;
/** The changes of its plan that had a task done again, oldest first, each with the round it started and why. */
export const redoneOf = (db: Db, taskId: string): Array<{ readonly round: number; readonly words: string }> =>
  (db.prepare("SELECT json_extract(payload_json, '$.round') AS round, json_extract(payload_json, '$.why') AS why FROM events WHERE subject=? AND type='task.redone' ORDER BY seq").all(`task:${taskId}`) as
    Array<{ round: number; why: string }>).map((row) => ({ round: row.round, words: redoWords(row.why) }));

/** What a call is made on besides its input: the work a pull request becomes, or the change it proposes. */
export interface CallContent { readonly stateCommit?: string | undefined; readonly patchDigest?: Digest | undefined }

/**
 * The identical effect that already succeeded and was not yet answered from the record, made before: by a run of this round that was cut
 * short (offered again, failed, stopped, or a call that was unknown and found to have happened), in a round a change of the plan has since
 * done again, or by an agent the task was handed away from. A call on other work than it was made on (`content`) is not the same effect.
 */
export function doneBefore(db: Db, attempt: AttemptRow, call: CallRow, content: CallContent = {}): CallRow | undefined {
  const earlier = db.prepare(`SELECT c.*, c.rowid AS at, a.state AS attempt_state, a.fence AS attempt_fence, a.round AS attempt_round, a.agent AS attempt_agent, p.subject_json AS subject
    FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id LEFT JOIN approvals p ON p.id = c.approval_id
    WHERE c.task_id=? AND c.tool=? AND c.input_digest=? AND c.id != ? AND c.outcome='succeeded' AND c.effect != 'read' AND a.candidate IS ? ORDER BY c.rowid`)
    .all(call.task_id, call.tool, call.input_digest, call.id, attempt.candidate) as Array<CallRow & { at: number; attempt_state: string; attempt_fence: number; attempt_round: number; attempt_agent: string; subject: string | null }>;
  if (earlier.length === 0) return undefined;
  const marks = db.prepare("SELECT type, json_extract(payload_json, '$.calls') AS calls, json_extract(payload_json, '$.round') AS round, json_extract(payload_json, '$.from') AS sender FROM events WHERE subject=? AND type IN ('task.redone','task.handed_over')")
    .all(`task:${call.task_id}`) as Array<{ type: string; calls: number; round: number | null; sender: string | null }>;
  const until = Math.max(0, ...marks.map((mark) => mark.calls));
  const redone = Math.max(0, ...marks.map((mark) => mark.round ?? 0));
  const left = new Set(marks.flatMap((mark) => mark.sender ?? []));
  const sameWork = (subject: string | null): boolean => {
    const made = subject === null ? {} : (JSON.parse(subject) as CallContent);
    return (content.stateCommit === undefined || made.stateCommit === content.stateCommit) && (content.patchDigest === undefined || made.patchDigest === content.patchDigest);
  };
  return earlier.find((one) => {
    const fence = fenceOf(one.id);
    const cut = one.attempt_round === attempt.round && ((fence !== undefined && fence < one.attempt_fence) || one.attempt_state === "failed" || one.attempt_state === "stopped" || outputOf(one)["reconciled"] !== undefined);
    // Work under way when it was done again or handed away may still make a call after the mark: its round or its agent says so.
    const carried = (one.at <= until || one.attempt_round < redone || (left.has(one.attempt_agent) && one.attempt_agent !== attempt.agent)) && sameWork(one.subject);
    return (cut || carried) && !db.prepare("SELECT 1 FROM tool_calls WHERE task_id=? AND json_extract(output_json, '$.replayed.callId')=?").get(call.task_id, one.id);
  });
}
/** Whether an identical call of this task was answered from the record: the next one is a second time, which a person decides. */
export const replayedBefore = (db: Db, call: CallRow): boolean =>
  db.prepare("SELECT 1 FROM tool_calls WHERE task_id=? AND tool=? AND input_digest=? AND id != ? AND json_type(output_json, '$.replayed') IS NOT NULL").get(call.task_id, call.tool, call.input_digest, call.id) !== undefined;

/** The open call identical to this one, other than itself (`except`): while there is one, the effect is not made again. */
export const openTwin = (db: Db, taskId: string, tool: string, inputDigest: Digest, except: string): CallRow | undefined =>
  db.prepare(`SELECT c.* FROM tool_calls c WHERE c.task_id=? AND c.tool=? AND c.input_digest=? AND c.id != ? AND ${OPEN} ORDER BY c.rowid LIMIT 1`).get(taskId, tool, inputDigest, except) as CallRow | undefined;
/** Whether a tool says that making the same call again does nothing more. */
export const isIdempotent = (gov: Gov, task: TaskRow, tool: string): boolean => manifestOf(gov, task.snapshot_digest).tools[tool]?.idempotent === true;

/** What a runner reports of a call, as the record keeps it: `unknown` is a failed call that says so, for a call with an effect. */
export function reported(effect: Effect, outcome: ReportedOutcome, output: JsonValue): { outcome: ToolOutcome; output: JsonValue } {
  if (outcome !== "unknown") return { outcome, output };
  const said = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { error?: unknown }).error : output;
  const error = typeof said === "string" && said !== "" ? said : "Whether this call happened is not known.";
  return { outcome: "failed", output: (effect === "read" ? { error } : { unknown: true, error }) satisfies UnknownCallOutput | { error: string } as JsonValue };
}

/** Records that whether a call happened is not known. */
export const markUnknown = (gov: Gov, callId: string, why: string): void =>
  finishCall(gov, callId, "failed", { unknown: true, error: `Whether this call happened is not known: ${why}` } satisfies UnknownCallOutput as unknown as JsonValue);

/**
 * Ends the calls an attempt leaves unfinished: when its runner completes it (`completed`, or `suspended` when it ends to wait), when the
 * Governor ends it (`closed`), or when it is taken back from a lost runner to be offered again (`released`). A call the runner may have
 * started (a call with an effect that was approved, or the call of an `act` that ran) is unknown; one that could not have started did not
 * happen. A call the runner said it holds for a person stays held only while its attempt is suspended: approved and then left by an attempt
 * that ends any other way, it was not made, and it is asked for again. The Governor knows of the calls it carries out itself. A read call
 * has no effect: it is only closed once its attempt ends. The call of an `act` put back in the queue waits for it.
 */
export function endCalls(gov: Gov, attempt: AttemptRow, why: string, how: "completed" | "suspended" | "closed" | "released"): void {
  const { db } = gov;
  const act = payloadOf(attempt).act;
  // Pending approvals have expired by now, so a call still held is one a person approved.
  const rows = db.prepare("SELECT c.*, p.state AS approval FROM tool_calls c LEFT JOIN approvals p ON p.id = c.approval_id WHERE (c.attempt_id=? AND (c.outcome='pending' OR (c.outcome='held' AND ?))) OR (c.id=? AND c.outcome IN ('pending','held')) ORDER BY c.rowid")
    .all(attempt.id, how === "suspended" ? 0 : 1, act?.callId ?? "") as Array<CallRow & { approval: string | null }>;
  if (rows.length === 0) return;
  const task = taskOf(db, attempt.task_id);
  // No call of a replay is ever made, so none is ever unknown.
  if (isReplay(task)) {
    for (const call of rows) finishCall(gov, call.id, "failed", { error: "The attempt ended before the call was answered. This is a replay: nothing was made." });
    return;
  }
  const manifest = manifestOf(gov, task.snapshot_digest);
  for (const call of rows) {
    const mine = act?.callId === call.id;
    if (mine && how === "released") continue;
    if (call.effect === "read") {
      if (how !== "released") finishCall(gov, call.id, "failed", { error: "The attempt ended before the call finished" });
      continue;
    }
    const notMade = (): void => finishCall(gov, call.id, "failed", { error: `The call was not made: ${why}.` });
    if (call.outcome === "held" && !mine && !isExecuting(call)) {
      finishCall(gov, call.id, "failed", { lapsed: true, error: `The call was approved but not made: ${why}. Ask for it again if the work still needs it.` });
    } else if (manifest.tools[call.tool]?.runs === "brain") {
      // The Governor carries it out: one it is still carrying out ends by itself.
      if (running.has(db, call.id)) continue;
      if (isExecuting(call)) markUnknown(gov, call.id, `Brain stopped while it carried it out. ${why}.`);
      else notMade();
    } else if (mine) {
      // An `act` that ran may have made its call; one repeating an unknown call leaves it unknown whatever it did.
      // A runner that completes says by its events whether it came to the call; one that is gone may have lost them.
      const started = attempt.state === "running" && (how === "closed" || db.prepare("SELECT 1 FROM attempt_events WHERE attempt_id=? AND kind='tool.call' AND json_extract(body_json, '$.callId')=?").get(attempt.id, call.id) !== undefined);
      if (started || act?.how === "repeat") markUnknown(gov, call.id, `${why}.`);
      else notMade();
    } else if (call.approval === "approved") markUnknown(gov, call.id, `it was approved and its runner never said how it ended. ${why}.`);
    else notMade();
  }
}

/** Settles an unknown call: it happened or it did not, and who found out. A call that is not unknown is left as it is. */
export function resolveUnknown(gov: Gov, callId: string, found: Omit<Reconciled, "at">, result: JsonValue | undefined, actor: Actor): boolean {
  const call = callOf(gov.db, callId);
  if (!call || !isUnknownCall(call)) return false;
  const reconciled: Reconciled = { ...found, at: gov.clock.nowMs() };
  const said = found.findings ? ` ${found.findings}` : "";
  const output = found.happened
    ? { reconciled, ...(result === undefined ? {} : { result }) }
    : { reconciled, error: `It did not happen. It is safe to ask for it again.${said}` };
  gov.db.prepare("UPDATE tool_calls SET outcome=?, output_json=?, finished_at_ms=? WHERE id=? AND outcome='failed' AND json_extract(output_json, '$.unknown')=1")
    .run(found.happened ? "succeeded" : "failed", JSON.stringify(output), reconciled.at, callId);
  append(gov.db, { type: "tool.called", workspaceId: call.workspace_id, subject: `task:${call.task_id}`, payload: { callId, tool: call.tool, effect: call.effect, inputDigest: call.input_digest, outcome: found.happened ? "succeeded" : "failed", reconciled: { ...reconciled } }, actor });
  return true;
}

/** Queues the `act` attempt that settles a call: the same call again (`repeat`), or the call of the tool's `check`. */
function queueSettling(gov: Gov, task: TaskRow, call: CallRow, how: "repeat" | "check", act: Omit<OfferAct, "operationId">): void {
  const attempt = attemptOf(gov.db, call.attempt_id);
  queueAttempt(gov, { task, kind: "act", agent: attempt.agent, candidate: attempt.candidate, payload: { act: { ...act, reconciles: call.id, how, operationId: operationIdOf(gov.db, call.id) } } });
}

/**
 * Takes the next step of settling a task's open calls, one at a time, oldest first. True while one is open: nothing of the task may
 * go on to its check or its end then. An idempotent call is made again; else its `check` is asked, or Brain looks at the other side
 * (a pull request, a change of the workspace's files); else a person is asked.
 */
export function advanceReconcile(gov: Gov, task: TaskRow): boolean {
  const { db } = gov;
  if (TERMINAL.includes(task.state)) return false;
  if (settling(db, task.id)) return true;
  const open = openCalls(db, task.id);
  if (open.length === 0) return false;
  // While an attempt of the task is with a runner, what it is doing is not yet over.
  if (db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND state IN ('offered','running') AND kind != 'act' LIMIT 1").get(task.id)) return true;
  const call = open.find(isUnknownCall);
  if (!call) return true;
  const manifest = manifestOf(gov, task.snapshot_digest);
  const tool = manifest.tools[call.tool];
  const input = JSON.parse(call.input_json) as JsonValue;
  if (tool?.runs === "brain") {
    // Brain can look for a pull request or for its own commit itself; what it posted to a channel it cannot see.
    if ((call.tool === "git.open-pr" || call.tool === "workspace.fix") && outputOf(call)["unfound"] !== true) { lookUp(gov, call.id); return true; }
  } else if (tool) {
    const tried = db.prepare("SELECT json_extract(payload_json, '$.act.how') AS how FROM attempts WHERE task_id=? AND kind='act' AND json_extract(payload_json, '$.act.reconciles')=? ORDER BY rowid").all(task.id, call.id) as Array<{ how: "repeat" | "check" }>;
    if (tool.idempotent === true && call.approval_id !== null && tried.filter((one) => one.how === "repeat").length < REPEAT_TRIES) {
      // The same call, approved as it was: its row waits for the answer again.
      db.prepare("UPDATE tool_calls SET outcome='pending', output_json=NULL, finished_at_ms=NULL WHERE id=? AND outcome='failed' AND json_extract(output_json, '$.unknown')=1").run(call.id);
      append(db, { type: "tool.repeated", workspaceId: call.workspace_id, subject: `task:${task.id}`, payload: { callId: call.id, tool: call.tool }, actor: SYSTEM });
      queueSettling(gov, task, call, "repeat", { callId: call.id, approvalId: call.approval_id, tool: call.tool, input });
      return true;
    }
    if (tool.check !== undefined && manifest.tools[tool.check] && tried.at(-1)?.how !== "check") {
      queueSettling(gov, task, call, "check", { callId: `${call.id}~check${tried.length + 1}`, tool: tool.check, input });
      return true;
    }
  }
  const need = needOf(task);
  // A task that already waits for a person keeps its question, and this one is asked after it. A question that is over, or the call asked
  // about before, gives way.
  const over = need === null || need.kind === "failed-subtask" || (need.kind === "reconcile" && need.callId !== call.id) || (need.kind === "approval" && !db.prepare("SELECT 1 FROM approvals WHERE id=? AND state='pending'").get(need.approvalId));
  if (task.state !== "needs_you" || over) {
    setState(gov, task, "needs_you", { need: { kind: "reconcile", callId: call.id, tool: call.tool, since: call.finished_at_ms ?? call.created_at_ms } });
  }
  return true;
}

/** What the `act` that settled a call came to: a check that answered says whether it happened. A repeat records its own result. */
export function settledBy(gov: Gov, attempt: AttemptRow): void {
  const act = payloadOf(attempt).act;
  if (act?.how !== "check" || act.reconciles === undefined || attempt.state !== "succeeded" || attempt.output_json === null) return;
  const report = JSON.parse(attempt.output_json) as { outcome?: unknown; output?: JsonValue };
  const answer = report.outcome === "succeeded" ? checkAnswer(report.output) : undefined;
  if (typeof answer?.done !== "boolean") return;
  resolveUnknown(gov, act.reconciles, { happened: answer.done, by: "check", name: act.tool }, answer.result, { kind: "agent", id: attempt.agent, attemptId: attempt.id });
}

/** What a check answered: its result, or for a host command the JSON its text holds. */
function checkAnswer(output: JsonValue | undefined): { done?: unknown; result?: JsonValue } | undefined {
  if (typeof output !== "string") return output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { done?: unknown; result?: JsonValue }) : undefined;
  try { return checkAnswer(JSON.parse(output) as JsonValue); } catch { return undefined; }
}

/**
 * For each of these tasks that holds a call not known to have ended, or an act that settles one, the tool of the oldest: read for all of them
 * at once, along the indexes of a task's calls and attempts.
 */
export function openToolsOf(db: Db, taskIds: readonly string[]): ReadonlyMap<string, string> {
  const named = JSON.stringify(taskIds);
  const rows = db.prepare(`SELECT task, tool FROM (
      SELECT c.task_id AS task, c.tool, 0 AS rank, c.rowid AS at FROM json_each(@tasks) j CROSS JOIN tool_calls c ON c.task_id = j.value WHERE ${OPEN}
      UNION ALL SELECT a.task_id, json_extract(a.payload_json, '$.act.tool'), 1, a.rowid FROM json_each(@tasks) j CROSS JOIN attempts a ON a.task_id = j.value
        WHERE +a.state IN ${ACTIVE_ATTEMPT} AND a.kind='act' AND json_extract(a.payload_json, '$.act.reconciles') IS NOT NULL)
    ORDER BY rank, at`).all({ tasks: named }) as Array<{ task: string; tool: string }>;
  const tools = new Map<string, string>();
  for (const { task, tool } of rows) if (!tools.has(task)) tools.set(task, tool);
  return tools;
}

/**
 * Why a queued attempt of a task waits for an unknown call: nothing of the task but the act that settles it runs while one is open, and an
 * approved call waits while an identical one is open. `open` is what `openToolsOf` says of the task.
 */
export function reconcileWait(gov: Gov, attempt: AttemptRow, task: Pick<TaskRow, "id">, open: string | undefined): Wait | null {
  const { db } = gov;
  const act = payloadOf(attempt).act;
  if (open === undefined || act?.reconciles !== undefined) return null;
  if (!act) return { kind: "reconcile", tool: open };
  const own = callOf(db, act.callId);
  const twin = own && openTwin(db, task.id, own.tool, own.input_digest, own.id);
  return twin ? { kind: "reconcile", tool: twin.tool } : null;
}
