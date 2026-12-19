import {
  approvalSubjectDigest, boundedEventValue, roleAtLeast, BrainError, domainDigest, effectOf, OPTIMIZE_PLAY, type Actor, type AnsweredCall, type Approval, type ApprovalState, type ApprovalSubject, type BrainFile, type Digest, type Effect, type JsonValue, type SnapshotManifest, type ToolOutcome,
} from "@brain/contracts";
import type { Governor } from "../app";
import { tx } from "../db";
import { log } from "../log";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { attemptEnded, stopTask } from "../tasks/orchestrator";
import { revertedBy } from "../tasks/optimize";
import { isSetUp, revisionsLeft } from "../tasks/setup";
import { attemptOf, needOf, newId, payloadOf, queueAttempt, setState, taskOf, utcDay, type AttemptRow, type TaskRow } from "../tasks/store";
import { manifestOf } from "../workspace/store";
import { suggestionFor } from "./suggest";
import { proposalEvaluation, stopProposal } from "../evaluation/proposal";
import { callOf, doneBefore, isIdempotent, isUnknownCall, openTwin, replayedBefore, resolveUnknown, type CallRow } from "../tasks/reconcile";

/**
 * Approvals (docs/architecture.md section 7). A call with an effect is bound to a subject: the tool and its definition, the input, the task
 * and its snapshot. A standing approval of `brain.toml` covers it at once; otherwise a person decides, on exactly the subject they were shown.
 */
const PENDING_FOR_MS = 7 * 86_400_000;
const APPROVAL_STATES: readonly ApprovalState[] = ["pending", "approved", "rejected", "expired"];

/**
 * What a call carries besides its input: the diff to read, the state commit whose tree a pull request becomes, the commit it is made on when
 * one is known, and what a change of the workspace's files adds, changes and removes.
 */
export interface PullRequestChange extends Pick<ApprovalSubject, "preview" | "unexplained" | "expected" | "replaces" | "safe" | "before"> { readonly patchDigest?: Digest | undefined; readonly stateCommit?: string | undefined; readonly baseCommit?: string | undefined }

/** The tool as agents and runners know it: the translations only people read are not part of what an approval binds. */
function toolWithoutTranslations(tool: SnapshotManifest["tools"][string] | undefined): JsonValue {
  if (!tool) return null;
  const { translations: _translations, ...rest } = tool;
  return rest as unknown as JsonValue;
}

/** What an approver is shown and what their decision is bound to. */
export function approvalSubject(manifest: SnapshotManifest, call: { tool: string; input: JsonValue; taskId: string; snapshotDigest: Digest } & PullRequestChange): ApprovalSubject {
  return {
    tool: call.tool, toolDigest: domainDigest("brain:tool:v1", toolWithoutTranslations(manifest.tools[call.tool])), input: call.input, inputDigest: domainDigest("brain:tool-input:v1", call.input),
    taskId: call.taskId, snapshotDigest: call.snapshotDigest, ...(call.patchDigest !== undefined ? { patchDigest: call.patchDigest } : {}), ...(call.stateCommit !== undefined ? { stateCommit: call.stateCommit } : {}), ...(call.baseCommit !== undefined ? { baseCommit: call.baseCommit } : {}),
    ...(call.preview !== undefined ? { preview: call.preview, unexplained: call.unexplained ?? [] } : {}),
    ...(call.expected !== undefined ? { expected: call.expected } : {}), ...(call.replaces !== undefined ? { replaces: call.replaces } : {}),
    ...(call.safe ? { safe: true as const } : {}), ...(call.before !== undefined ? { before: call.before } : {}),
  };
}

/**
 * Whether a standing approval covers a call: the call names at least one target (a string among its inputs), every string it names is a
 * listed target, the day's uses are under `per_day`, and `until` has not passed (`today` and `until` are `YYYY-MM-DD`).
 */
export function standingCovers(standing: BrainFile["approvals"][string] | undefined, input: JsonValue, usedToday: number, today: string): boolean {
  if (!standing || input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const named = Object.values(input).filter((value): value is string => typeof value === "string");
  return named.length > 0 && named.every((value) => standing.targets.includes(value)) && usedToday < standing.per_day && today <= standing.until;
}

// --- recorded calls ---

/** The row of a call: the attempt's own call id, except in an `act` attempt, which carries the id of the call it was approved to run. */
export const callRowId = (attempt: AttemptRow, callId: string): string => (payloadOf(attempt).act?.callId === callId ? callId : `${attempt.id}:${callId}`);

const inputDigestOf = (input: JsonValue): Digest => domainDigest("brain:tool-input:v1", input);

/**
 * A call id names one call. Refuses a tool or an input other than those on record under it, so that no approval and no answer given for one
 * call is ever used for another. A call the runner's event reported first, with a long input cut to size, takes the whole input here.
 */
export function assertSameCall(gov: Gov, id: string, call: { tool: string; input: JsonValue }): void {
  const known = gov.db.prepare("SELECT tool, input_digest, outcome, approval_id FROM tool_calls WHERE id=?").get(id) as { tool: string; input_digest: Digest; outcome: string; approval_id: string | null } | undefined;
  if (!known) return;
  const digest = inputDigestOf(call.input);
  if (known.tool === call.tool && known.input_digest === digest) return;
  if (known.tool === call.tool && known.outcome === "pending" && known.approval_id === null && known.input_digest === inputDigestOf(boundedEventValue(call.input))) {
    gov.db.prepare("UPDATE tool_calls SET input_json=?, input_digest=? WHERE id=?").run(JSON.stringify(call.input), digest, id);
    return;
  }
  throw new BrainError("CONFLICT", "This call id already names another call");
}

export function openCall(gov: Gov, attempt: AttemptRow, callId: string, call: { tool: string; effect: Effect; input: JsonValue }): string {
  const id = callRowId(attempt, callId);
  // The record holds the effect the call has, whatever an older snapshot or a report says: recovery reads it.
  const effect = effectOf(call.tool, call.effect);
  gov.db.prepare("INSERT OR IGNORE INTO tool_calls(id, workspace_id, task_id, attempt_id, tool, effect, input_json, input_digest, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, attempt.workspace_id, attempt.task_id, attempt.id, call.tool, effect, JSON.stringify(call.input), inputDigestOf(call.input), gov.clock.nowMs());
  return id;
}
/** Records how a call ended, once. A call that was held is finished later, by the attempt that carries it out. */
export function finishCall(gov: Gov, id: string, outcome: ToolOutcome, output: JsonValue): void {
  const done = gov.db.prepare("UPDATE tool_calls SET outcome=?, output_json=?, finished_at_ms=? WHERE id=? AND outcome IN ('pending','held')").run(outcome, JSON.stringify(output), gov.clock.nowMs(), id);
  if (done.changes === 0) return;
  const call = callOf(gov.db, id) as CallRow;
  const actor = { kind: "agent" as const, id: attemptOf(gov.db, call.attempt_id).agent, attemptId: call.attempt_id };
  append(gov.db, { type: "tool.called", workspaceId: call.workspace_id, subject: `task:${call.task_id}`, payload: { callId: id, tool: call.tool, effect: call.effect, inputDigest: call.input_digest, outcome, ...(isUnknownCall(call) ? { unknown: true } : {}) }, actor });
  if (outcome !== "succeeded" || call.effect === "read" || !isIdempotent(gov, taskOf(gov.db, call.task_id), call.tool)) return;
  // Making an idempotent call again settles the identical calls before it: they are one operation, and it is done.
  for (let twin = openTwin(gov.db, call.task_id, call.tool, call.input_digest, id); twin && isUnknownCall(twin); twin = openTwin(gov.db, call.task_id, call.tool, call.input_digest, id)) {
    resolveUnknown(gov, twin.id, { happened: true, by: "repeat" }, JSON.parse(JSON.stringify(output)) as JsonValue, actor);
  }
}

// --- asking and deciding ---

/**
 * What changes when an approval of a workspace created since `sinceMs` is decided, its active folder changes or a secret of its own is set
 * (a target that is a secret's value is offered nothing): the approvals read from the index `approvals_workspace_state` alone (no row, so
 * no input however large), for the answers kept until it changes (suggest.ts, accept.ts).
 */
export function decidedRevision(gov: Gov, workspaceId: string, sinceMs: number): string {
  const row = gov.db.prepare(`SELECT (SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) FROM approvals INDEXED BY approvals_workspace_state WHERE workspace_id=? AND state IN ('approved', 'rejected') AND created_at_ms>=?) AS decided,
    (SELECT active_snapshot FROM workspaces WHERE id=?) AS snapshot, (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at_ms), 0) FROM secrets WHERE workspace_id=?) AS secrets`)
    .get(workspaceId, sinceMs, workspaceId, workspaceId) as { decided: string; snapshot: string; secrets: string };
  return `${row.decided}\u0000${row.snapshot}\u0000${row.secrets}`;
}

/** What `decided_by` holds for an approval Brain's rule decided (docs/model.md, "What Brain accepts by itself"). */
export const BY_RULE = "rule";
export interface ApprovalRow {
  readonly id: string; readonly workspace_id: string; readonly task_id: string; readonly attempt_id: string; readonly tool: string; readonly effect: Effect; readonly subject_json: string;
  readonly subject_digest: Digest; readonly state: ApprovalState; readonly standing: number; readonly expires_at_ms: number | null; readonly decided_by: string | null;
  readonly decided_at_ms: number | null; readonly reason: string | null; readonly created_at_ms: number; readonly version: number;
}
export interface CallDecision { readonly rowId: string; readonly state: ApprovalState; readonly approvalId?: string; readonly reason?: string; readonly subject?: ApprovalSubject; /** The call is answered from the record: nothing is run. */ readonly answered?: AnsweredCall }

/** The answer of a call Brain answers itself, kept as its output: an identical call is unknown (`refused`), or the effect is done (`replayed`). */
function answerFromRecord(gov: Gov, rowId: string, output: { readonly [key: string]: JsonValue }, said: string): CallDecision {
  finishCall(gov, rowId, "rejected", output);
  return { rowId, state: "rejected", reason: said, answered: { outcome: "rejected", output } };
}

/**
 * Whether a call may run now. A `read` call may. A call with an effect is approved at once when a standing approval covers it; otherwise
 * an approval is pending and the task needs a person. Asking again for the same call answers what was decided. While an identical effect is
 * unknown it is not made again (unless its tool is idempotent), and one an earlier, cut-short run of this round already made is answered
 * from the record once: asked again after that, a person decides. A call that cannot succeed is refused by `ready` and asks nobody.
 */
export function authorizeCall(gov: Gov, attempt: AttemptRow, call: { callId: string; tool: string; effect: Effect; input: JsonValue } & PullRequestChange, /** Throws when Brain knows the call cannot succeed: asked before anyone is, and before a standing approval is used. */ ready?: () => void): CallDecision {
  const { db } = gov;
  const rowId = callRowId(attempt, call.callId);
  assertSameCall(gov, rowId, call);
  const known = callOf(db, rowId);
  if (known?.approval_id) {
    const approval = db.prepare("SELECT * FROM approvals WHERE id=?").get(known.approval_id) as ApprovalRow;
    return { rowId, state: approval.state, approvalId: approval.id, subject: JSON.parse(approval.subject_json) as ApprovalSubject, ...(approval.reason ? { reason: approval.reason } : {}) };
  }
  openCall(gov, attempt, call.callId, call);
  const effect = effectOf(call.tool, call.effect);
  if (effect === "read") return { rowId, state: "approved" };
  const row = callOf(db, rowId) as CallRow;
  // Answered from the record before, and asked again under the same id.
  if (row.outcome !== "pending" && row.outcome !== "held") return { rowId, state: "rejected", answered: { outcome: row.outcome, output: JSON.parse(row.output_json ?? "null") as JsonValue } };
  const task = taskOf(db, attempt.task_id);
  const twin = openTwin(db, task.id, row.tool, row.input_digest, rowId);
  if (twin && !isIdempotent(gov, task, call.tool)) {
    const said = "An identical call was made and whether it happened is not known yet, so this one is not made. Do not repeat it or look for another way: Brain finds out before anything more of this task runs.";
    return answerFromRecord(gov, rowId, { refused: twin.id, error: said }, said);
  }
  const done = doneBefore(db, attempt, row, { stateCommit: call.stateCommit, patchDigest: call.patchDigest });
  if (done) {
    const at = new Date(done.finished_at_ms ?? done.created_at_ms).toISOString();
    const note = `Already done at ${at} by an earlier run of this work, so nothing was run. This is its answer. Ask again only to do it a second time: a person is asked first.`;
    return answerFromRecord(gov, rowId, { replayed: { callId: done.id, at: done.finished_at_ms }, note, result: JSON.parse(done.output_json ?? "null") as JsonValue }, note);
  }
  ready?.();
  const manifest = manifestOf(gov, task.snapshot_digest);
  const subject = approvalSubject(manifest, { tool: call.tool, input: call.input, taskId: task.id, snapshotDigest: task.snapshot_digest, patchDigest: call.patchDigest, stateCommit: call.stateCommit, baseCommit: call.baseCommit, ...(call.preview ? { preview: call.preview, unexplained: call.unexplained ?? [] } : {}), ...(call.expected ? { expected: call.expected } : {}), ...(call.replaces ? { replaces: call.replaces } : {}), ...(call.safe ? { safe: true as const } : {}), ...(call.before ? { before: call.before } : {}) });
  const now = gov.clock.nowMs();
  const today = utcDay(now);
  const used = (db.prepare("SELECT count FROM standing_uses WHERE workspace_id=? AND tool=? AND day=?").get(task.workspace_id, call.tool, today) as { count: number } | undefined)?.count ?? 0;
  // A second time of an effect that was answered from the record is a person's to allow, whatever stands.
  // A change of the workspace's files is tried and then decided by a person, whatever stands.
  const standing = call.tool !== "workspace.fix" && !replayedBefore(db, row) && standingCovers(manifest.approvals[call.tool], call.input, used, today);
  const id = newId("ap");
  db.prepare("INSERT INTO approvals(id, workspace_id, task_id, attempt_id, tool, effect, subject_json, subject_digest, state, standing, expires_at_ms, decided_at_ms, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, task.workspace_id, task.id, attempt.id, call.tool, effect, JSON.stringify(subject), approvalSubjectDigest(subject as unknown as JsonValue), standing ? "approved" : "pending", standing ? 1 : 0, standing ? null : now + PENDING_FOR_MS, standing ? now : null, now);
  db.prepare("UPDATE tool_calls SET approval_id=? WHERE id=?").run(id, rowId);
  const actor = { kind: "agent" as const, id: attempt.agent, attemptId: attempt.id };
  if (standing) {
    db.prepare("INSERT INTO standing_uses(workspace_id, tool, day, count) VALUES (?,?,?,1) ON CONFLICT(workspace_id, tool, day) DO UPDATE SET count=count+1").run(task.workspace_id, call.tool, today);
    append(db, { type: "approval.standing", workspaceId: task.workspace_id, subject: `approval:${id}`, payload: { taskId: task.id, tool: call.tool, subjectDigest: approvalSubjectDigest(subject as unknown as JsonValue), use: used + 1 }, actor });
    return { rowId, state: "approved", approvalId: id, subject };
  }
  append(db, { type: "approval.requested", workspaceId: task.workspace_id, subject: `approval:${id}`, payload: { taskId: task.id, tool: call.tool, subjectDigest: approvalSubjectDigest(subject as unknown as JsonValue) }, actor });
  if (task.state === "running") setState(gov, task, "needs_you", { need: { kind: "approval", approvalId: id } });
  return { rowId, state: "pending", approvalId: id, subject };
}

/** After an approval of a running attempt was decided: the task shows the next one that is pending, or runs again. */
function showNext(gov: Gov, task: TaskRow): void {
  if (needOf(task)?.kind !== "approval") return;
  const next = gov.db.prepare("SELECT id FROM approvals WHERE task_id=? AND state='pending' ORDER BY rowid LIMIT 1").get(task.id) as { id: string } | undefined;
  if (next) setState(gov, task, "needs_you", { need: { kind: "approval", approvalId: next.id } });
  else setState(gov, task, "running");
}

/** Why an approval that ran out of time is expired; any other reason means Brain withdrew the question itself. */
export const NOBODY_DECIDED = "Nobody decided in time";
/** Pending approvals that will not be decided any more (the attempt ended otherwise, the task stopped, nobody decided in time): the call did not happen. */
export function expireApprovals(gov: Gov, of: { attemptId: string } | { taskId: string } | { dueAt: number; approvalId?: string }, reason: string): void {
  const { db } = gov;
  const rows = ("attemptId" in of ? db.prepare("SELECT * FROM approvals WHERE attempt_id=? AND state='pending'").all(of.attemptId)
    : "taskId" in of ? db.prepare("SELECT * FROM approvals WHERE task_id=? AND state='pending'").all(of.taskId)
      : db.prepare("SELECT * FROM approvals WHERE state='pending' AND expires_at_ms<=? AND (? IS NULL OR id=?)").all(of.dueAt, of.approvalId ?? null, of.approvalId ?? null)) as ApprovalRow[];
  for (const row of rows) {
    db.prepare("UPDATE approvals SET state='expired', reason=?, decided_at_ms=?, version=version+1 WHERE id=?").run(reason, gov.clock.nowMs(), row.id);
    db.prepare("UPDATE tool_calls SET outcome='rejected', output_json=?, finished_at_ms=? WHERE approval_id=? AND outcome IN ('pending','held')").run(JSON.stringify({ error: reason }), gov.clock.nowMs(), row.id);
    append(db, { type: "approval.expired", workspaceId: row.workspace_id, subject: `approval:${row.id}`, payload: { taskId: row.task_id, reason }, actor: SYSTEM });
    if (row.tool === "workspace.fix") stopProposal(gov, row.id, SYSTEM);
    // Decided by time: the task that waited for it moves on, as after a rejection.
    if (!("dueAt" in of)) continue;
    if (attemptOf(db, row.attempt_id).state === "held") attemptEnded(gov, row.attempt_id);
    else showNext(gov, taskOf(db, row.task_id));
  }
}

const VIEW = `SELECT a.*, t.title AS task_title, t.root_id AS root_task_id, r.title AS goal_title, x.agent AS agent, u.name AS decided_name FROM approvals a JOIN tasks t ON t.id = a.task_id JOIN tasks r ON r.id = t.root_id JOIN attempts x ON x.id = a.attempt_id LEFT JOIN "user" u ON u.id = a.decided_by`;
type ViewRow = ApprovalRow & { readonly task_title: string; readonly root_task_id: string; readonly goal_title: string; readonly agent: string; readonly decided_name: string | null };
/** How a change of the workspace's files did on past work, what may still be asked of a set-up's, and how the task it healed ended once it was applied. */
function ofFix(gov: Gov, row: ViewRow): Pick<Approval, "evaluation" | "fixed" | "setup" | "tuning" | "applied"> {
  if (row.tool !== "workspace.fix") return {};
  const root = taskOf(gov.db, row.root_task_id);
  const tuning = root.play === OPTIMIZE_PLAY ? "optimize" as const : revertedBy(root) !== undefined ? "revert" as const : undefined;
  const ended = gov.db.prepare("SELECT type, created_at_ms AS at FROM events WHERE subject=? AND type IN ('fix.verified','fix.failed') ORDER BY seq DESC LIMIT 1").get(`approval:${row.id}`) as { type: string; at: number } | undefined;
  // Along `tool_calls_approval`: the change an approval allowed was made once its call went through.
  const made = row.state === "approved" ? gov.db.prepare("SELECT finished_at_ms AS at FROM tool_calls WHERE approval_id=? AND outcome='succeeded' LIMIT 1").get(row.id) as { at: number } | undefined : undefined;
  return {
    ...(made ? { applied: { at: made.at } } : {}),
    evaluation: proposalEvaluation(gov, row.id), ...(tuning ? { tuning } : {}), ...(ended ? { fixed: { outcome: ended.type === "fix.verified" ? "verified" as const : "failed" as const, at: ended.at } } : {}),
    ...(isSetUp(gov.db, { root_id: row.root_task_id }) ? { setup: { revisionsLeft: revisionsLeft(gov.db, row.task_id) } } : {}),
  };
}
const view = (row: ViewRow): Omit<Approval, "evaluation" | "fixed" | "setup" | "tuning" | "applied"> => ({
  id: row.id, workspaceId: row.workspace_id, taskId: row.task_id, taskTitle: row.task_title, rootTaskId: row.root_task_id, goalTitle: row.goal_title, attemptId: row.attempt_id, agent: row.agent, tool: row.tool, effect: row.effect,
  subject: JSON.parse(row.subject_json) as ApprovalSubject, subjectDigest: row.subject_digest, state: row.state, standing: row.standing === 1, requestedAt: row.created_at_ms, expiresAt: row.expires_at_ms,
  decidedBy: row.decided_by && row.decided_by !== BY_RULE ? { id: row.decided_by, name: row.decided_name ?? row.decided_by } : null, decidedAt: row.decided_at_ms, reason: row.reason, version: row.version,
  ...(row.decided_by === BY_RULE && (row.reason === "improved" || row.reason === "unchanged") ? { rule: { verdict: row.reason } } : {}),
});
/** Approvals as the screens show them: `where` is a condition on `approvals a`. */
export function approvalsWhere(gov: Gov, where: string, ...values: unknown[]): Approval[] {
  return (gov.db.prepare(`${VIEW} WHERE ${where}`).all(...values) as ViewRow[]).map((row) => ({ ...view(row), ...ofFix(gov, row) }));
}

export function registerApprovals(governor: Governor): void {
  const { gov } = governor;
  gov.registry.query("approvals.list", (ctx, input) => {
    // The newest of each state, each read from its end along `approvals_workspace_state` after the cursor (a time and a row, so that approvals
    // that share a millisecond are neither lost nor read twice), then the newest of those: never every approval.
    const after = input.cursor === undefined ? undefined : /^(\d{1,16})\.(\d{1,16})$/u.exec(input.cursor);
    if (input.cursor !== undefined && !after) throw new BrainError("INVALID_INPUT", "That cursor is not one this list gave");
    const states = input.state ? [input.state] : APPROVAL_STATES;
    const newest = ctx.db.prepare("SELECT rowid AS n, created_at_ms AS at FROM approvals WHERE workspace_id=@workspaceId AND state=@state ORDER BY created_at_ms DESC, rowid DESC LIMIT @limit");
    // After a cursor the row-value comparison is one range of the index, so a deep page does not read the pages before it.
    const later = ctx.db.prepare("SELECT rowid AS n, created_at_ms AS at FROM approvals WHERE workspace_id=@workspaceId AND state=@state AND (created_at_ms, rowid) < (@at, @n) ORDER BY created_at_ms DESC, rowid DESC LIMIT @limit");
    const listed = states.flatMap((state) => (after ? later : newest).all({ workspaceId: input.workspaceId, state, ...(after ? { at: Number(after[1]), n: Number(after[2]) } : {}), limit: input.limit + 1 }) as Array<{ n: number; at: number }>)
      .sort((a, b) => b.at - a.at || b.n - a.n);
    const page = listed.slice(0, input.limit);
    const last = page.at(-1);
    const count = ctx.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE workspace_id=? AND state=?");
    const total = states.reduce((sum, state) => sum + (count.get(input.workspaceId, state) as { n: number }).n, 0);
    return { approvals: approvalsWhere(ctx.gov, "a.rowid IN (SELECT value FROM json_each(?)) ORDER BY a.created_at_ms DESC, a.rowid DESC", JSON.stringify(page.map((row) => row.n))), next: listed.length > input.limit && last ? `${last.at}.${last.n}` : null, total };
  });
  gov.registry.query("approval.get", (ctx, input) => {
    const [approval] = approvalsWhere(ctx.gov, "a.workspace_id=? AND a.id=?", input.workspaceId, input.approvalId);
    if (!approval) throw new BrainError("NOT_FOUND", "Approval not found");
    // A kind of call people approved again and again is offered as a standing approval, to an admin who reads it here.
    const suggested = approval.state === "pending" && roleAtLeast(ctx.role ?? "viewer", "admin") ? suggestionFor(ctx.gov, approval.workspaceId, approval.subject) : undefined;
    return suggested ? { ...approval, suggested } : approval;
  });

  gov.registry.command("approval.decide", (ctx, input) => {
    const { db } = ctx;
    const row = db.prepare("SELECT * FROM approvals WHERE id=? AND workspace_id=?").get(input.approvalId, input.workspaceId) as ApprovalRow | undefined;
    if (!row) throw new BrainError("NOT_FOUND", "Approval not found");
    if (row.state !== "pending") throw new BrainError("CONFLICT", `This approval is already ${row.state}`);
    // A change of the workspace's own files is an admin's to allow, as an edit of them is.
    if (row.tool === "workspace.fix" && ctx.role !== "admin") throw new BrainError("FORBIDDEN", "Only an admin can approve a change of the workspace's files");
    if (row.expires_at_ms !== null && row.expires_at_ms <= ctx.now()) throw new BrainError("CONFLICT", "This approval expired; the call did not happen");
    // The decision is for exactly what the approver was shown, and what is stored must still be what was asked.
    if (input.subjectDigest !== row.subject_digest || approvalSubjectDigest(JSON.parse(row.subject_json) as JsonValue) !== row.subject_digest) {
      throw new BrainError("STALE_VERSION", "The call is not the one you were shown; read the approval again");
    }
    const state: ApprovalState = input.decision === "approve" ? "approved" : "rejected";
    // A change of the files is decided on what it did on past work: not before that is known, and, where it did worse, only with a reason.
    const tried = row.tool === "workspace.fix" ? proposalEvaluation(ctx.gov, row.id) : undefined;
    if (state === "approved" && tried?.verdict === "running") throw new BrainError("CONFLICT", "This change is still being tried on past work: wait for the result, or reject it");
    // A tool whose test did not pass is never taken, whatever reason is given: a new proposal may fix it.
    if (state === "approved" && tried?.blocked) throw new BrainError("CONFLICT", `The test of ${tried.blocked.join(", ")} did not pass, so this change cannot be approved: reject it, and a new proposal can fix it`, [{ path: "evaluation", message: "proof" }]);
    const worse = state === "approved" && tried?.verdict === "regressed";
    if (worse && input.reason === "") throw new BrainError("INVALID_INPUT", tried?.causes.every((cause) => cause === "test") ? "This change rewrites the test that judges it: say why you approve it" : "This change did worse than before: say why you approve it anyway", [{ path: "reason", message: "give the reason" }]);
    decideApproval(ctx.gov, row, { state, actor: ctx.actor, reason: input.reason, said: { ...(tried ? { evaluation: tried.verdict } : {}), ...(worse ? { despiteRegression: true } : {}) } });
    return { state };
  });

  governor.every("approvals.expire", 60_000, () => expireDue(gov));
}

/**
 * Records a decision of a pending approval and moves its task on: a person's (`approval.decide`), or Brain's rule for a change it may accept by
 * itself (`acceptByRule`, whose `actor` is the Governor and whose row says `rule`). `said` is added to the audit event.
 */
export function decideApproval(gov: Gov, row: ApprovalRow, decision: { readonly state: "approved" | "rejected"; readonly actor: Actor; readonly reason: string; readonly said: { readonly [key: string]: JsonValue }; readonly rule?: true }): void {
  const { db } = gov;
  const { state, actor, reason } = decision;
  db.prepare("UPDATE approvals SET state=?, decided_by=?, decided_at_ms=?, reason=?, version=version+1 WHERE id=?").run(state, decision.rule ? BY_RULE : actor.id, gov.clock.nowMs(), reason, row.id);
  append(db, { type: `approval.${state}`, workspaceId: row.workspace_id, subject: `approval:${row.id}`, payload: { taskId: row.task_id, tool: row.tool, subjectDigest: row.subject_digest, reason, ...decision.said }, actor });
  if (state === "rejected" && row.tool === "workspace.fix") stopProposal(gov, row.id, actor);
  const call = db.prepare("SELECT id, input_json FROM tool_calls WHERE approval_id=?").get(row.id) as { id: string; input_json: string };
  if (state === "rejected") finishCall(gov, call.id, "rejected", { error: reason === "" ? "A person declined this call" : `A person declined this call: ${reason}` });
  const attempt = attemptOf(db, row.attempt_id);
  const task = taskOf(db, row.task_id);
  // A set-up's change rejected without asking for another ends its goal: nothing more of it would be proposed.
  if (state === "rejected" && reason === "" && row.tool === "workspace.fix" && isSetUp(db, task)) stopTask(gov, taskOf(db, task.root_id), actor);
  else if (attempt.state === "held") {
    // The attempt gave up waiting: an approved call is carried out by an attempt of its own, and then the task is queued again.
    if (state === "approved") queueAttempt(gov, { task, kind: "act", agent: attempt.agent, payload: { act: { callId: call.id, approvalId: row.id, tool: row.tool, input: JSON.parse(call.input_json) as JsonValue } } });
    attemptEnded(gov, attempt.id);
  } else showNext(gov, task);
}

/** Expires the approvals nobody decided in time. */
export function expireDue(gov: Gov): void {
  const dueAt = gov.clock.nowMs();
  // One approval at a time, each in its own transaction: one that cannot be expired must not hold back the others.
  for (const { id } of gov.db.prepare("SELECT id FROM approvals WHERE state='pending' AND expires_at_ms<=?").all(dueAt) as Array<{ id: string }>) {
    try { tx(gov.db, () => expireApprovals(gov, { dueAt, approvalId: id }, NOBODY_DECIDED)); }
    catch (error) { log("error", "approval.expire_failed", { approvalId: id, error: String(error) }); }
  }
}
