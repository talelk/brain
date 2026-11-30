import type { JsonValue } from "@brain/contracts";
import type { Governor } from "../app";
import { tx, type Db } from "../db";
import type { Gov } from "../dispatch";
import { findPullRequest } from "../integrations/pull-request";
import { log, errorFields } from "../log";
import { continueAfter } from "../tasks/orchestrator";
import { callOf, isUnknownCall, resolveUnknown, type CallRow } from "../tasks/reconcile";
import { attemptOf, taskOf, TERMINAL, type TaskRow } from "../tasks/store";
import type { ApprovalSubject } from "@brain/contracts";
import { applyFix, findFix } from "./fix";

/**
 * Brain settles the calls it carried out itself whose outcome is unknown, by looking at the other side (docs/architecture.md section 7):
 * `git.open-pr` asks GitHub for the pull request of the task's branch, `workspace.fix` looks for its commit in the workspace's folder and
 * takes it up. A lookup that fails is tried again; after `LOOKUP_TRIES` failures a person is asked.
 */
const LOOKUP_TRIES = 5;
const LOOKUP_WAIT_MS = 30_000;

interface Lookup { tries: number; nextAt: number; running: Promise<void> | undefined }
const pending = new WeakMap<Db, Map<string, Lookup>>();
const of = (db: Db): Map<string, Lookup> => {
  let map = pending.get(db);
  if (!map) pending.set(db, (map = new Map()));
  return map;
};

/** Looks a call up once the transaction that asked for it has ended; asked again while it is waiting or being looked up, nothing happens. */
export function lookUp(gov: Gov, callId: string): void {
  const map = of(gov.db);
  if (map.has(callId)) return;
  map.set(callId, { tries: 0, nextAt: 0, running: undefined });
  setImmediate(() => run(gov, callId));
}

function run(gov: Gov, callId: string): void {
  const entry = of(gov.db).get(callId);
  if (!entry || entry.running || !gov.db.open || gov.clock.nowMs() < entry.nextAt) return;
  entry.running = settle(gov, callId, entry).catch((error: unknown) => log("error", "reconcile.failed", { callId, ...errorFields(error) })).finally(() => { entry.running = undefined; });
}

async function settle(gov: Gov, callId: string, entry: Lookup): Promise<void> {
  const call = callOf(gov.db, callId);
  const task = call && taskOf(gov.db, call.task_id);
  if (!call || !task || !isUnknownCall(call) || TERMINAL.includes(task.state)) return void of(gov.db).delete(callId);
  let found: () => boolean;
  try {
    found = call.tool === "git.open-pr" ? await pullRequest(gov, task, call) : await fix(gov, task, call);
  } catch (error) {
    entry.tries += 1;
    log("warn", "reconcile.lookup_failed", { callId, tool: call.tool, tries: entry.tries, error: error instanceof Error ? error.message : String(error) });
    if (entry.tries < LOOKUP_TRIES) { entry.nextAt = gov.clock.nowMs() + LOOKUP_WAIT_MS * entry.tries; return; }
    // Brain cannot see it: a person is asked.
    found = () => gov.db.prepare("UPDATE tool_calls SET output_json=json_set(output_json, '$.unfound', json('true')) WHERE id=? AND json_extract(output_json, '$.unknown')=1").run(callId).changes > 0;
  }
  if (!gov.db.open) return;
  tx(gov.db, () => { if (found()) continueAfter(gov, task.id); });
  of(gov.db).delete(callId);
}

const actor = (gov: Gov, call: CallRow) => ({ kind: "agent" as const, id: attemptOf(gov.db, call.attempt_id).agent, attemptId: call.attempt_id });

/** What GitHub says of the pull request, recorded inside the caller's transaction; true when the call was settled by it. */
async function pullRequest(gov: Gov, task: TaskRow, call: CallRow): Promise<() => boolean> {
  const found = await findPullRequest(gov, task, (JSON.parse(call.input_json) as { project: string }).project, subjectOf(gov, call)?.stateCommit);
  return () => {
    const still = callOf(gov.db, call.id);
    if (!still || !isUnknownCall(still)) return false;
    return found.happened
      ? resolveUnknown(gov, call.id, { happened: true, by: "brain" }, found.pull() as unknown as JsonValue, actor(gov, call))
      : resolveUnknown(gov, call.id, { happened: false, by: "brain", findings: found.why }, undefined, actor(gov, call));
  };
}

/** What the approval of a call was given for. */
function subjectOf(gov: Gov, call: CallRow): ApprovalSubject | undefined {
  const row = gov.db.prepare("SELECT subject_json AS subject FROM approvals WHERE id=?").get(call.approval_id) as { subject: string } | undefined;
  return row ? (JSON.parse(row.subject) as ApprovalSubject) : undefined;
}

async function fix(gov: Gov, task: TaskRow, call: CallRow): Promise<() => boolean> {
  const base = subjectOf(gov, call)?.baseCommit;
  const committed = base === undefined ? undefined : await findFix(gov, task, JSON.parse(call.input_json) as JsonValue, base);
  return () => {
    const still = callOf(gov.db, call.id);
    if (!still || !isUnknownCall(still)) return false;
    if (!committed) return resolveUnknown(gov, call.id, { happened: false, by: "brain", findings: "The workspace's folder holds no commit of this change." }, undefined, actor(gov, call));
    const result = applyFix(gov, attemptOf(gov.db, call.attempt_id), taskOf(gov.db, task.id), committed, call.approval_id as string);
    return resolveUnknown(gov, call.id, { happened: true, by: "brain" }, result, actor(gov, call));
  };
}

/** Resolves once every lookup that is running or due has finished: what tests wait for. */
export async function lookupsSettled(gov: Gov): Promise<void> {
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    const running = [...of(gov.db).values()].flatMap((entry) => (entry.running ? [entry.running] : []));
    if (running.length === 0) return;
    await Promise.all(running);
  }
}

export function registerLookups(governor: Governor): void {
  const { gov } = governor;
  governor.every("calls.lookup", 15_000, () => { for (const callId of of(gov.db).keys()) run(gov, callId); });
}
