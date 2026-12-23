import { MAX_ATTEMPTS, type AttemptFailure } from "@brain/contracts";
import { tx } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { log } from "../log";
import { recoveryOf } from "../tasks/decide";
import { attemptEnded, closeAttempt, settle } from "../tasks/orchestrator";
import { advanceReconcile, callOf, endCalls } from "../tasks/reconcile";
import { attemptOf, payloadOf, taskOf } from "../tasks/rows";
import { setState } from "../tasks/store";
import { expireApprovals } from "../trust/approvals";
import { manifestOf } from "../workspace/store";
import { noteLost } from "./savepoint";

/** What holds an attempt on its runner (docs/architecture.md section 6): the lease it renews, and how the attempt is taken back once it is lost. */
export const LEASE_MS = 60_000;
/** How long a runner has to acknowledge an attempt it was offered. */
export const OFFER_FOR_MS = 30_000;

/**
 * Takes an attempt back from its runner, which is refused from then on, and puts it in the queue again as `recoveryOf` says for a lost
 * runner (its next offer moves the fence); tried too often, it fails. An `act` that had started and runs a call with an effect on the runner
 * is not put back: it fails, its call is unknown, and settling it is a matter of its own (tasks/reconcile.ts). A call Brain carries out
 * itself runs once however often it is asked, so its `act` is put back.
 */
export function releaseAttempt(gov: Gov, attemptId: string, why: string): void {
  const { db } = gov;
  const attempt = attemptOf(db, attemptId);
  const failure: AttemptFailure = { reason: "runner", cause: "runner-lost", detail: why, infrastructure: true };
  noteLost(gov, attempt, attempt.lease_expires_at_ms === null ? gov.clock.nowMs() : Math.min(gov.clock.nowMs(), attempt.lease_expires_at_ms - LEASE_MS));
  const payload = payloadOf(attempt);
  const act = payload.act;
  const call = act ? callOf(db, act.callId) : undefined;
  const effect = act ? manifestOf(gov, taskOf(db, attempt.task_id).snapshot_digest).tools[act.tool] : undefined;
  const cut = attempt.state === "running" && call !== undefined && call.effect !== "read" && effect?.runs !== "brain";
  const saved = payload.savepoint?.seq;
  const losses = payload.recovery?.losses ?? 0;
  const recovery = recoveryOf("runner-lost", attempt, { infrastructure: true, savedSince: (saved ?? 0) > (payload.recovery?.savepoint ?? 0), losses });
  if (cut || recovery.action !== "retry") {
    closeAttempt(gov, attempt, "failed", cut ? failure : { ...failure, limit: { name: "attempts", value: MAX_ATTEMPTS, used: attempt.tries + 1 } });
    return attemptEnded(gov, attempt.id);
  }
  const next = { ...payload.recovery, cause: "runner-lost" as const, losses: losses + 1, ...(saved === undefined ? {} : { savepoint: saved }) };
  db.prepare("UPDATE attempts SET state='queued', runner_id=NULL, tries=?, available_at_ms=?, offer_expires_at_ms=NULL, lease_expires_at_ms=NULL, payload_json=json_set(payload_json, '$.recovery', json(?)) WHERE id=?")
    .run(recovery.tries, gov.clock.nowMs() + recovery.delayMs, JSON.stringify(next), attempt.id);
  // Nothing is held for an attempt that waits to be claimed again: it reserves anew then.
  db.prepare("UPDATE usage SET reserved_micro_usd=0 WHERE attempt_id=?").run(attempt.id);
  expireApprovals(gov, { attemptId: attempt.id }, why);
  endCalls(gov, attempt, why, "released");
  append(db, { type: "attempt.requeued", workspaceId: attempt.workspace_id, subject: `attempt:${attempt.id}`, payload: { taskId: attempt.task_id, why, tries: recovery.tries }, actor: SYSTEM });
  const task = taskOf(db, attempt.task_id);
  if (attempt.kind === "work" && (task.state === "running" || task.state === "needs_you")) setState(gov, task, "ready");
  advanceReconcile(gov, taskOf(db, attempt.task_id));
  settle(gov, task.root_id);
}

/**
 * Gives every attempt that is offered or running one fresh offer or lease: called when the Governor starts, so that a restart shorter than a
 * lease takes nothing back from a runner that kept its attempt.
 */
export function renewLeases(gov: Gov): void {
  const now = gov.clock.nowMs();
  gov.db.prepare("UPDATE attempts SET lease_expires_at_ms=? WHERE state='running'").run(now + LEASE_MS);
  gov.db.prepare("UPDATE attempts SET offer_expires_at_ms=? WHERE state='offered'").run(now + OFFER_FOR_MS);
}

/** Takes back every attempt whose offer was not acknowledged or whose lease ran out. */
export function sweepAttempts(gov: Gov): void {
  const now = gov.clock.nowMs();
  const due = gov.db.prepare("SELECT id, state FROM attempts WHERE (state='offered' AND offer_expires_at_ms<=?) OR (state='running' AND lease_expires_at_ms<=?)").all(now, now) as Array<{ id: string; state: string }>;
  // One attempt at a time, each in its own transaction: one that cannot be released must not hold back the others.
  for (const row of due) {
    try { tx(gov.db, () => releaseAttempt(gov, row.id, row.state === "offered" ? "The runner did not acknowledge the offer" : "The runner stopped renewing its lease")); }
    catch (error) { log("error", "attempt.sweep_failed", { attemptId: row.id, error: String(error) }); }
  }
}
