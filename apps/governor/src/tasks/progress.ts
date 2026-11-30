import { LIMIT_DEFAULTS, sha256Digest, type GoalProgress, type JsonValue, type SnapshotManifest, type VerificationRow } from "@brain/contracts";
import { savedFiles } from "../attempts/savepoint";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { activeManifest } from "../workspace/store";
import { readVerdict } from "./decide";
import { outcomeView, verificationsOf } from "./outcome";
import { storageOf } from "./storage";
import { attemptOf, json, payloadOf, taskOf, type AttemptRow, type TaskRow } from "./store";

/**
 * Progress (docs/model.md, "Progress"): what an attempt left that nothing before it in its goal had, measured from the record and never asked
 * of a model. When an attempt ends, the digests of its evidence are kept on it, so they outlive retention, with how many were new and the
 * tokens the goal has used since the last new one. A goal that uses `stagnation_tokens` without any is marked, and its next task waits for
 * a person.
 */

/** The most pieces of evidence kept on one attempt; the new ones are kept first. */
export const EVIDENCE_KEPT = 200;
/** Calls that are a message or a wait and not an observation: saying more, or waiting, is not finding out more. */
const MESSAGES: ReadonlySet<string> = new Set(["task.note", "task.ask", "task.wait"]);

export interface Progress {
  /** Digests of what the attempt left: `<kind>:<digest>`. */
  readonly set: readonly string[];
  /** How many of them nothing before it in the goal had. */
  readonly new: number;
  /** The digest of what the attempt answered. It is kept and not counted: an answer is a message until a check passes it. */
  readonly result?: string;
  /** Tokens the goal's attempts have used since the last new evidence, this one's included. */
  readonly since: number;
  /** The same, started afresh when a person lets the goal go on. */
  readonly counted: number;
}

/** A tool's answer without what differs by itself from one run to the next: times, counts and the space between words. */
export const normalised = (text: string): string => text.replace(/\d+/gu, "0").replace(/\s+/gu, " ").trim();
const keyOf = (kind: string, ...parts: readonly string[]): string => `${kind}:${sha256Digest(new Uint8Array(Buffer.from(JSON.stringify(parts)))).slice("sha256:".length, "sha256:".length + 24)}`;

/** What one attempt left, as read from its rows. */
export interface Facts {
  /** The digest of the diff of its working copy. */
  readonly diff?: string | null;
  /** Files it kept or saved in `/out`. */
  readonly files: ReadonlyArray<{ readonly name: string; readonly digest: string }>;
  /** Calls that ran to an end, the engine's own and the workspace's: the input as it was made, the answer as text. */
  readonly calls: ReadonlyArray<{ readonly tool: string; readonly input: string; readonly output: string; readonly ok: boolean }>;
  /** Verifications it saw pass. */
  readonly verified: readonly string[];
  /** Criteria a check of the goal found met. */
  readonly met: readonly string[];
  /** Results a check passed, as `<task>` and the result's text. */
  readonly accepted: ReadonlyArray<{ readonly task: string; readonly result: string }>;
  /** The tasks a plan proposed. */
  readonly plan?: string | null;
  /** How many of the engine's own tools were called; not evidence by itself. */
  readonly native?: number;
}

/** The evidence of one attempt, each piece once. Whatever a model merely said is not evidence: a result is, once a check has passed it. */
export function evidenceOf(facts: Facts): string[] {
  return [...new Set([
    ...(facts.diff ? [keyOf("diff", facts.diff)] : []),
    ...facts.files.map((file) => keyOf("file", file.name, file.digest)),
    ...facts.verified.map((name) => keyOf("verified", name)),
    ...facts.met.map((text) => keyOf("met", text)),
    ...facts.accepted.map((one) => keyOf("accepted", one.task, normalised(one.result))),
    ...(facts.plan ? [keyOf("plan", facts.plan)] : []),
    ...facts.calls.map((call) => keyOf("call", call.tool, call.input, String(call.ok), normalised(call.output))),
  ])];
}

/** What an attempt's record says, given the evidence the goal had before it and what the latest attempt before it recorded. */
export function progressAfter(evidence: readonly string[], known: ReadonlySet<string>, before: Pick<Progress, "since" | "counted"> | undefined, tokens: number, result: string | null): Progress {
  const fresh = evidence.filter((entry) => !known.has(entry));
  const set = [...fresh, ...evidence.filter((entry) => known.has(entry))].slice(0, EVIDENCE_KEPT);
  const spent = (total: number | undefined): number => (fresh.length > 0 ? 0 : (total ?? 0) + tokens);
  return { set, new: fresh.length, ...(result === null || result.trim() === "" ? {} : { result: keyOf("result", normalised(result)) }), since: spent(before?.since), counted: spent(before?.counted) };
}

// --- from the rows ---

function factsOf(gov: Gov, attempt: AttemptRow): Facts {
  const { db } = gov;
  const payload = payloadOf(attempt);
  const files = db.prepare("SELECT name, digest FROM artifact_links WHERE attempt_id=? AND kind='output' ORDER BY id").all(attempt.id) as Array<{ name: string; digest: string }>;
  // A slice saves the files of `/out` without keeping them yet.
  const saved = payload.savepoint?.outputs?.digest;
  if (saved) try { files.push(...savedFiles(gov, saved).map((file) => ({ name: file.name, digest: file.digest }))); } catch { /* the list's bytes are gone: the attempt saved nothing that can be told */ }
  const calls: Array<Facts["calls"][number]> = (db.prepare("SELECT tool, input_digest AS input, output_json AS output, outcome FROM tool_calls WHERE attempt_id=? AND outcome IN ('succeeded','failed') ORDER BY rowid").all(attempt.id) as Array<{ tool: string; input: string; output: string | null; outcome: string }>)
    .filter((call) => !MESSAGES.has(call.tool)).map((call) => ({ tool: call.tool, input: call.input, output: call.output ?? "", ok: call.outcome === "succeeded" }));
  const open = new Map<string, { tool: string; input: string }>();
  let native = 0;
  for (const { body } of db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND kind IN ('native.call','native.result') ORDER BY seq").iterate(attempt.id) as IterableIterator<{ body: string }>) {
    const event = JSON.parse(body) as { kind: string; callId: string; name?: string; input?: unknown; ok?: boolean; output?: string };
    if (event.kind === "native.call") { native += 1; open.set(event.callId, { tool: event.name ?? "", input: JSON.stringify(event.input) }); }
    else { const call = open.get(event.callId); if (call) calls.push({ ...call, output: event.output ?? "", ok: event.ok === true }); }
  }
  const verified: string[] = [];
  const met: string[] = [];
  const accepted: Array<Facts["accepted"][number]> = [];
  const output = attempt.state === "succeeded" ? json<JsonValue>(attempt.output_json) : null;
  if (payload.verify) {
    const ran = (output as { verification?: VerificationRow[] } | null)?.verification ?? [];
    for (const row of [...payload.verify.files, ...ran]) if (row.pass) verified.push(`${attempt.task_id} ${row.kind} ${row.name}`);
  } else if (attempt.kind === "check" && attempt.state === "succeeded") {
    const verdict = readVerdict(attempt.result ?? "", output);
    for (const criterion of payload.goal?.criteria ?? []) if (verdict?.criteria?.find((one) => one.id === criterion.id)?.status === "met") met.push(criterion.text);
    if (verdict?.pass) {
      for (const id of payload.review ?? []) {
        const reviewed = db.prepare("SELECT task_id AS task, result FROM attempts WHERE id=?").get(id) as { task: string; result: string | null } | undefined;
        if (reviewed) accepted.push({ task: reviewed.task, result: reviewed.result ?? "" });
      }
    }
  }
  const plan = attempt.kind === "plan" && output !== null ? JSON.stringify((output as { tasks?: unknown }).tasks ?? null) : null;
  return { diff: attempt.working_copy, files, calls, verified, met, accepted, plan, native };
}

const latestOf = (db: Db, rootId: string): (Progress & { readonly attempt: string }) | undefined => {
  const row = db.prepare(`SELECT a.id, json_extract(a.payload_json, '$.progress') AS progress FROM tasks t JOIN attempts a ON a.task_id = t.id
    WHERE t.root_id=? AND json_type(a.payload_json, '$.progress') IS NOT NULL ORDER BY a.finished_at_ms DESC, a.rowid DESC LIMIT 1`).get(rootId) as { id: string; progress: string } | undefined;
  return row ? { ...(JSON.parse(row.progress) as Progress), attempt: row.id } : undefined;
};

/** The tokens of a goal's `[limits] stagnation_tokens`, as the workspace is now; 0 never asks. */
const thresholdOf = (gov: Gov, workspaceId: string): number => (activeManifest(gov, workspaceId).limits as Partial<SnapshotManifest["limits"]>).stagnation_tokens ?? LIMIT_DEFAULTS.stagnation_tokens;

interface Mark { readonly stalled: boolean; readonly tokens?: number }
const markOf = (db: Db, rootId: string): Mark | undefined => {
  const row = db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.stagnation' ORDER BY seq DESC LIMIT 1").get(`task:${rootId}`) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as Mark) : undefined;
};
const mark = (gov: Gov, root: TaskRow, payload: { stalled: boolean; tokens?: number; threshold?: number }): void =>
  void append(gov.db, { type: "task.stagnation", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { ...payload, title: root.title }, actor: SYSTEM });

/**
 * Records on an attempt that has ended what it left, once. When a work attempt left nothing new and the goal has used its threshold of tokens
 * since it last did, the goal is marked as stalled; new evidence takes the mark away.
 */
export function noteProgress(gov: Gov, attemptId: string): void {
  const { db } = gov;
  const attempt = attemptOf(db, attemptId);
  if (payloadOf(attempt).progress !== undefined) return;
  const root = taskOf(db, taskOf(db, attempt.task_id).root_id);
  const facts = factsOf(gov, attempt);
  const evidence = evidenceOf(facts);
  const known = new Set((db.prepare(`SELECT DISTINCT j.value AS entry FROM tasks t JOIN attempts a ON a.task_id = t.id, json_each(a.payload_json, '$.progress.set') j
    WHERE t.root_id=? AND j.value IN (SELECT value FROM json_each(?))`).all(root.id, JSON.stringify(evidence)) as Array<{ entry: string }>).map((row) => row.entry));
  const used = (db.prepare("SELECT input_tokens + output_tokens AS tokens FROM usage WHERE attempt_id=?").get(attempt.id) as { tokens: number } | undefined)?.tokens ?? 0;
  const progress = progressAfter(evidence, known, latestOf(db, root.id), used, attempt.result);
  db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.progress', json(?), '$.native', ?) WHERE id=?").run(JSON.stringify(progress), facts.native ?? 0, attempt.id);
  const marked = markOf(db, root.id)?.stalled === true;
  if (progress.new > 0) { if (marked) mark(gov, root, { stalled: false }); return; }
  const threshold = thresholdOf(gov, root.workspace_id);
  if (!marked && attempt.kind === "work" && threshold > 0 && progress.counted >= threshold) mark(gov, root, { stalled: true, tokens: progress.counted, threshold });
}

/** Whether a goal has stopped finding anything new, by the threshold the workspace has now: what it used, and the threshold. */
export function stagnationOf(gov: Gov, root: TaskRow): { readonly tokens: number; readonly threshold: number } | null {
  const found = markOf(gov.db, root.id);
  if (!found?.stalled) return null;
  const threshold = thresholdOf(gov, root.workspace_id);
  if (threshold === 0 || (found.tokens ?? 0) < threshold) return null;
  // What it has used by now: more may have ended since the goal was marked.
  return { tokens: latestOf(gov.db, root.id)?.counted ?? (found.tokens as number), threshold };
}

/** A person let the goal go on (a checkpoint, a retry): the count of tokens without new evidence starts again. */
export function startCountAgain(gov: Gov, root: TaskRow): void {
  const latest = latestOf(gov.db, root.id);
  if (latest && latest.counted > 0) gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.progress.counted', 0) WHERE id=?").run(latest.attempt);
  if (markOf(gov.db, root.id)?.stalled) mark(gov, root, { stalled: false });
}

/** The progress of a goal, from rows only. */
export function progressOf(gov: Gov, root: TaskRow): GoalProgress {
  const { db } = gov;
  const criteria = outcomeView(db, root)?.acceptance.filter((criterion) => criterion.state !== "na") ?? [];
  // The latest verification of each task is what passes now.
  const latest = new Map<string, readonly VerificationRow[]>();
  for (const check of verificationsOf(db, root.id, "latest")) latest.set(check.taskId, check.rows);
  const rows = [...latest.values()].flat();
  // Each attempt counted what it found that nothing before it had: their sum is what the goal has, with no evidence read again.
  const evidence = (db.prepare("SELECT COALESCE(SUM(json_extract(a.payload_json, '$.progress.new')), 0) AS n FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id=?").get(root.id) as { n: number }).n;
  const last = latestOf(db, root.id);
  return {
    criteria: { met: criteria.filter((criterion) => criterion.state === "met").length, total: criteria.length },
    verifications: { passing: rows.filter((row) => row.pass).length, total: rows.length },
    evidence, fresh: last?.new ?? 0, tokensSinceEvidence: last?.since ?? 0, storage: storageOf(gov, root),
  };
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** The progress of a goal in one sentence, for a checkpoint's summary and the messages that follow work. */
export function progressWords(progress: GoalProgress): string {
  const parts = [
    ...(progress.criteria.total > 0 ? [`${progress.criteria.met} of ${plural(progress.criteria.total, "criterion", "criteria")} met`] : []),
    ...(progress.verifications.total > 0 ? [`${progress.verifications.passing} of ${plural(progress.verifications.total, "verification")} passing`] : []),
    `${plural(progress.evidence, "piece")} of evidence, ${progress.fresh === 0 ? "none" : progress.fresh} new in the latest run`,
    ...(progress.tokensSinceEvidence > 0 ? [`${plural(progress.tokensSinceEvidence, "token")} since the last new one`] : []),
  ];
  return `Progress: ${parts.join(", ")}.`;
}
