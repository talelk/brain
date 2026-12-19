import {
  domainDigest, UNCERTAINTY_KINDS, type CriterionState, type Digest, type JsonValue, type ProofFile, type ProofRecord, type ProofSummary, type TaskProof, type Uncertainty, type VerificationRow,
} from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { HEAL } from "../tasks/heal";
import { outcomeView, verificationsOf } from "../tasks/outcome";
import { payloadOf, replayOf, taskOf, TERMINAL, failureOf, usesModel, type AttemptRow, type TaskRow } from "../tasks/store";
import { levelOf } from "../attempts/cleared";
import { hiderOf } from "../tools/hider";
import { manifestOf } from "../workspace/store";
import { dropLinks, linkArtifact, putArtifact, readArtifact } from "./artifacts";
import { isArchived, retentionOf } from "./retention";
import { costWords } from "./usage";
import { BY_RULE } from "./approvals";
import { COST } from "../sql";
import { peopleOf, type StateChange } from "../tasks/kpi";

/**
 * The proof of a goal (docs/model.md, "The proof of a goal"): what happened, why it can be trusted and what is open, assembled from the
 * record when a goal ends and written as `proof.json` and `proof.md`. It asks no model and says only what rows say. Links of kind `proof`
 * are its two files and links of kind `proven` what it lists: retention keeps both as long as the proof (trust/retention.ts). The audit event
 * `task.proved` names the digests, so the signed checkpoints cover them.
 */

/** The most rows of each list a proof keeps; `omitted` says how many it left out. */
const KEPT = 200;
/** The most open points the summary names. */
const OPEN_SHOWN = 20;
/** The longest each text of a proof is, by the key that holds it; every other one is a line. */
const LONG: Readonly<Record<string, number>> = { objective: 8000, result: 8000, measured: 4000, findings: 2000, evidence: 1000, tail: 1000, input: 600, detail: 600, reason: 600, text: 1000 };
const LINE = 1000;

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)} [cut: ${text.length - max} more characters]`);
/** The most of a text the summary quotes. */
const QUOTED = 600;

/** The file in `/out` where a task saves what it measured before the work. */
const BASELINE_FILE = "baseline.md";
/** The largest such file the proof quotes. */
const BASELINE_BYTES = 64 * 1024;

/** What a saved measurement says; a file that cannot be quoted is named instead, so the goal still ends. */
function measuredIn(gov: Gov, file: ProofFile): string {
  if (file.bytes <= BASELINE_BYTES) {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(readArtifact(gov, file.digest)).trim(); } catch { /* bytes that are gone, damaged or not text */ }
  }
  return `Saved as ${BASELINE_FILE} (${file.bytes} bytes), which is not quoted here.`;
}

/** Every text of a value with the secrets taken out of it whole, and only then cut. */
export function scrubbed<T>(value: T, hide: (text: string) => string, key = ""): T {
  if (typeof value === "string") return cut(hide(value), LONG[key] ?? LINE) as T;
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, hide, key)) as T;
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubbed(item, hide, name)])) as T;
  return value;
}

/** What open points are read from. */
export interface OpenFacts {
  readonly criteria: ReadonlyArray<{ readonly text: string; readonly state: CriterionState }>;
  readonly missingFiles: readonly string[];
  readonly checker: readonly string[];
  /** Every task that does work (one with no sub-task); `passed`: the latest check of its round passed. */
  readonly tasks: ReadonlyArray<{ readonly title: string; readonly state: string; readonly skipped: boolean; readonly passed: boolean; /** The percentage of the step's results a reviewer judges, where this one was left out of it. */ readonly sampled?: number }>;
  readonly failedVerifications: readonly string[];
  /** The calls with an effect that are open: which, and why. */
  readonly unknownCalls: ReadonlyArray<{ readonly text: string; readonly reason?: string }>;
  readonly failedCalls: ReadonlyArray<{ readonly text: string; readonly reason?: string }>;
  readonly unpriced: readonly string[];
}

/** A call with an effect, as the record has it. */
interface CallFacts {
  readonly task_id: string; readonly tool: string; readonly effect: "write" | "privileged"; readonly outcome: string; readonly input_digest: string; readonly approval_id: string | null;
  readonly unknown: number | null; readonly error: string | null; readonly replayed: number; readonly refused: number;
}
const outcomeOfCall = (call: CallFacts): "done" | "failed" | "rejected" | "unknown" | "held" =>
  (call.outcome === "succeeded" ? "done" : call.unknown === 1 ? "unknown" : call.outcome === "rejected" ? "rejected" : call.outcome === "held" ? "held" : "failed");

/**
 * The calls with an effect that a goal's end leaves open, in the order they were asked: those whose outcome is unknown, and those that did not
 * go through, which are the failed ones and those allowed and then never made. One that the same task made again later with the same input,
 * with success, is closed. A call a person declined, or nobody decided, was never to happen; one refused for an identical unknown call is that call.
 */
function openCalls(calls: readonly CallFacts[], allowed: ReadonlySet<string>): { readonly unknown: readonly CallFacts[]; readonly failed: readonly CallFacts[] } {
  const key = (call: CallFacts): string => `${call.task_id} ${call.tool} ${call.input_digest}`;
  const succeeded = new Map(calls.flatMap((call, at) => (call.outcome === "succeeded" ? [[key(call), at] as const] : [])));
  const left = calls.filter((call, at) => call.outcome !== "succeeded" && call.refused !== 1 && (succeeded.get(key(call)) ?? -1) < at);
  return {
    unknown: left.filter((call) => outcomeOfCall(call) === "unknown"),
    failed: left.filter((call) => {
      const end = outcomeOfCall(call);
      return end === "failed" || ((end === "rejected" || end === "held") && call.approval_id !== null && allowed.has(call.approval_id));
    }),
  };
}

const CALL_FACTS = "SELECT task_id, tool, effect, outcome, input_digest, approval_id, json_extract(output_json, '$.unknown') AS unknown, json_extract(output_json, '$.error') AS error, json_type(output_json, '$.replayed') IS NOT NULL AS replayed, json_type(output_json, '$.refused') IS NOT NULL AS refused FROM tool_calls";
/** Whether a goal leaves a call with an effect open, by the rule its proof says it with: nothing is learned from such a goal. */
export function leavesCallsOpen(db: Db, rootId: string): boolean {
  const tree = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";
  const calls = (db.prepare(`${tree} ${CALL_FACTS} INDEXED BY tool_calls_task WHERE task_id IN (SELECT id FROM tree) AND effect != 'read' ORDER BY rowid`).all(rootId) as CallFacts[]).filter((call) => call.replayed !== 1);
  if (calls.every((call) => call.outcome === "succeeded")) return false;
  const allowed = db.prepare(`${tree} SELECT p.id FROM approvals p WHERE p.task_id IN (SELECT id FROM tree) AND p.state = 'approved'`).all(rootId) as Array<{ id: string }>;
  const open = openCalls(calls, new Set(allowed.map((row) => row.id)));
  return open.failed.length + open.unknown.length > 0;
}

/** What a goal that ended leaves open, the gravest first. */
export function uncertaintyOf(facts: OpenFacts): Uncertainty[] {
  const open: Uncertainty[] = [
    ...facts.criteria.filter((one) => one.state === "waived").map((one) => ({ kind: "waived" as const, text: one.text })),
    ...facts.criteria.filter((one) => one.state === "unmet" || one.state === "unknown" || one.state === "unchecked").map((one) => ({ kind: "criterion" as const, text: one.text })),
    ...facts.missingFiles.map((text) => ({ kind: "missing-file" as const, text })),
    ...facts.unknownCalls.map((call) => ({ kind: "unknown-call" as const, ...call })),
    ...facts.failedCalls.map((call) => ({ kind: "failed-call" as const, ...call })),
    ...facts.failedVerifications.map((text) => ({ kind: "verification" as const, text })),
    ...facts.tasks.filter((task) => task.state !== "done").map((task) => ({ kind: "unfinished" as const, text: task.title })),
    ...facts.tasks.filter((task) => task.state === "done" && !task.skipped && !task.passed).map((task) => ({ kind: "unchecked" as const, text: task.title, ...(task.sampled === undefined ? {} : { sampled: task.sampled }) })),
    ...facts.tasks.filter((task) => task.skipped).map((task) => ({ kind: "skipped" as const, text: task.title })),
    ...facts.checker.map((text) => ({ kind: "checker" as const, text })),
    ...facts.unpriced.map((text) => ({ kind: "unpriced" as const, text })),
  ];
  return open.sort((a, b) => UNCERTAINTY_KINDS.indexOf(a.kind) - UNCERTAINTY_KINDS.indexOf(b.kind));
}

const all = <T>(db: Db, sql: string, ...values: unknown[]): T[] => db.prepare(sql).all(...values) as T[];
function byTask<T extends { readonly task_id: string }>(rows: readonly T[]): ReadonlyMap<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) { const own = grouped.get(row.task_id); if (own) own.push(row); else grouped.set(row.task_id, [row]); }
  return grouped;
}

/**
 * The proof of a goal as the record has it now, and every file and diff it is about (`proven`: the document's lists are cut, what it keeps
 * is not). Reads rows and the snapshot, writes nothing.
 */
function proofOf(gov: Gov, root: TaskRow): { readonly record: ProofRecord; readonly proven: ReadonlyMap<Digest, string> } {
  const { db } = gov;
  const tasks = all<TaskRow>(db, "SELECT * FROM tasks WHERE root_id=? ORDER BY rowid", root.id);
  const titles = new Map(tasks.map((task) => [task.id, task.title]));
  const parents = new Set(tasks.map((task) => task.parent_id));
  /** The tasks that do work: those with no sub-task. */
  const leaves = tasks.filter((task) => !parents.has(task.id));
  const marks = tasks.map(() => "?").join(",");
  const ids = tasks.map((task) => task.id);
  const title = (id: string): string => titles.get(id) ?? id;
  const omitted: Record<string, number> = {};
  const kept = <T>(list: string, rows: readonly T[]): T[] => { if (rows.length > KEPT) omitted[list] = rows.length - KEPT; return rows.slice(0, KEPT); };

  const attempts = all<AttemptRow & { runner: string | null; model: string | null }>(db, `SELECT a.*, r.name AS runner, u.model FROM attempts a LEFT JOIN runners r ON r.id = a.runner_id LEFT JOIN usage u ON u.attempt_id = a.id WHERE a.task_id IN (${marks}) ORDER BY a.rowid`, ...ids);
  const checks = all<{ id: number; task_id: string; round: number; by_kind: "agent" | "person"; by_id: string; name: string | null; attempt_id: string | null; pass: number; findings: string }>(db,
    `SELECT c.*, u.name FROM checks c LEFT JOIN "user" u ON u.id = c.by_id AND c.by_kind='person' WHERE c.task_id IN (${marks}) ORDER BY c.id`, ...ids);
  // Each task's rows, gathered once: a goal of many tasks is not read over for each.
  const checksOf = byTask(checks);
  const attemptsOf = byTask(attempts);
  const passedCode = (task: TaskRow): boolean => checksOf.get(task.id)?.findLast((check) => check.round === task.round)?.pass === 1;
  /** The tasks a person accepted although what was to prove their work had not: done, never verified. */
  const accepted = new Set(all<{ id: string }>(db, `SELECT t.id FROM tasks t WHERE t.root_id=? AND t.state='done' AND EXISTS (SELECT 1 FROM events e JOIN checks w ON w.id = json_extract(e.payload_json, '$.checkId') AND w.round = t.round WHERE e.subject = 'task:' || t.id AND e.type = 'task.waived')`, root.id).map((row) => row.id));
  /** The tasks a step's `sample` left out of its model check, with the percentage. */
  const sampled = new Map(all<{ id: string; percent: number }>(db, `SELECT t.id, json_extract(e.payload_json, '$.percent') AS percent FROM tasks t JOIN events e ON e.subject = 'task:' || t.id AND e.type = 'task.sampled' AND json_extract(e.payload_json, '$.round') = t.round WHERE t.root_id=? AND t.state='done' ORDER BY e.seq`, root.id).map((row) => [row.id, row.percent] as const));
  /** Checked in full: code passed and the reviewer the step asked for was not left out by its `sample`. */
  const passedNow = (task: TaskRow): boolean => passedCode(task) && !sampled.has(task.id);
  const verified = verificationsOf(db, root.id);
  const rowsOf = new Map(verified.map((check) => [check.checkId, check.rows]));
  /** The latest verification of each task: what holds now. */
  const latest = new Map<string, readonly VerificationRow[]>(verified.map((check) => [check.taskId, check.rows]));
  const latestRows = [...latest].flatMap(([task, rows]) => rows.map((row) => ({ task, row })));

  // What each task's work left: of the attempt its last passing check looked at, else of its latest work that left anything.
  const keptBy = db.prepare("SELECT l.name, l.digest, a.bytes FROM artifact_links l JOIN artifacts a ON a.digest = l.digest WHERE l.attempt_id=? AND l.kind='output' ORDER BY l.id");
  const sizeOf = db.prepare("SELECT bytes FROM artifacts WHERE digest=?");
  const files: ProofFile[] = [];
  const diffs: ProofFile[] = [];
  const diffSeen = new Set<string>();
  for (const task of tasks) {
    const accepted = checksOf.get(task.id)?.findLast((check) => check.pass === 1 && check.attempt_id !== null)?.attempt_id;
    const work = (attemptsOf.get(task.id) ?? []).filter((attempt) => attempt.kind === "work");
    const chosen = work.find((attempt) => attempt.id === accepted) ?? work.findLast((attempt) => attempt.working_copy !== null || keptBy.get(attempt.id) !== undefined);
    if (!chosen) continue;
    const outputs = new Map((keptBy.all(chosen.id) as Array<{ name: string; digest: Digest; bytes: number }>).map((file) => [file.name, file]));
    for (const file of outputs.values()) files.push({ task: task.title, name: file.name, digest: file.digest, bytes: file.bytes });
    const size = chosen.working_copy === null ? undefined : sizeOf.get(chosen.working_copy) as { bytes: number } | undefined;
    // An empty diff changed nothing, and a task that started from another's changes may leave the same one.
    if (size && size.bytes > 0 && !diffSeen.has(chosen.working_copy as string)) {
      diffSeen.add(chosen.working_copy as string);
      diffs.push({ task: task.title, name: "changes.patch", digest: chosen.working_copy as Digest, bytes: size.bytes });
    }
  }

  const outcome = outcomeView(db, root);
  const criteria = (outcome?.acceptance ?? []).map((one) => ({ text: one.text, state: one.state, evidence: one.evidence }));
  const deliverables = (outcome?.deliverables ?? []).map((one) => ({ path: one.path, file: one.file ? { task: root.title, name: one.file.name, digest: one.file.digest, bytes: one.file.bytes } : null }));

  const approvals = all<{ id: string; task_id: string; tool: string; effect: string; subject_json: string; subject_digest: Digest; state: string; standing: number; decided_by: string | null; name: string | null; decided_at_ms: number | null; reason: string | null }>(db,
    `SELECT p.*, u.name FROM approvals p LEFT JOIN "user" u ON u.id = p.decided_by WHERE p.task_id IN (${marks}) ORDER BY p.rowid`, ...ids);
  // Nothing a replay called was made: its answers came from the recordings of its case.
  const replay = replayOf(root)?.name !== undefined;
  const calls = replay ? [] : all<CallFacts>(db, `${CALL_FACTS} WHERE task_id IN (${marks}) AND effect != 'read' ORDER BY rowid`, ...ids)
    .filter((call) => call.replayed !== 1);
  const effects = calls.map((call) => ({ task: title(call.task_id), tool: call.tool, effect: call.effect, outcome: outcomeOfCall(call) }));
  const open = openCalls(calls, new Set(approvals.filter((one) => one.state === "approved").map((one) => one.id)));
  const said = (call: CallFacts): { text: string; reason?: string } => ({ text: `${title(call.task_id)}: ${call.tool}`, ...(call.error ? { reason: call.error } : {}) });
  /** The same call refused the same way several times is one point. */
  const points = (list: readonly CallFacts[]): Array<{ text: string; reason?: string }> => [...new Map(list.map(said).map((one) => [JSON.stringify(one), one])).values()];
  /** How the calls of the allowed approvals ended, by who allowed them. */
  const byApproval = new Map(calls.flatMap((call) => (call.approval_id === null ? [] : [[call.approval_id, outcomeOfCall(call)] as const])));
  // Who allowed it: a person, a standing approval, or Brain's rule for a change it accepts by itself (docs/model.md, "What Brain accepts by itself").
  const allowed = (by: "person" | "standing" | "rule"): { all: number; failed: number; unknown: number } => {
    const mine = approvals.filter((one) => one.state === "approved" && (by === "standing" ? one.standing === 1 : one.standing === 0 && (one.decided_by === BY_RULE) === (by === "rule"))).map((one) => byApproval.get(one.id));
    return { all: mine.length, failed: mine.filter((end) => end !== undefined && end !== "done" && end !== "unknown").length, unknown: mine.filter((end) => end === "unknown").length };
  };
  const byPerson = allowed("person");
  const byStanding = allowed("standing");
  const byRule = allowed("rule");
  const pulls = all<{ project: string; number: number; url: string; state: string }>(db, `SELECT project, number, url, state FROM pull_requests WHERE task_id IN (${marks}) ORDER BY id`, ...ids);

  const manifest = manifestOf(gov, root.snapshot_digest);
  const commit = (db.prepare("SELECT commit_sha AS commit_sha FROM snapshots WHERE workspace_id=? AND digest=?").get(root.workspace_id, root.snapshot_digest) as { commit_sha: string } | undefined)?.commit_sha ?? "";
  const usage = db.prepare(`SELECT COALESCE(SUM(${COST}), 0) AS micro, COALESCE(SUM(u.input_tokens), 0) AS input, COALESCE(SUM(u.output_tokens), 0) AS output, COALESCE(SUM(u.cached_input_tokens), 0) AS cached FROM usage u WHERE u.task_id IN (${marks})`).get(...ids) as { micro: number; input: number; output: number; cached: number };
  // Priced by neither the model server nor `brain.toml`: the money does not say what it cost.
  const unpriced = all<{ model: string | null }>(db, `SELECT DISTINCT u.model FROM usage u WHERE u.task_id IN (${marks}) AND u.input_tokens + u.output_tokens > 0 AND COALESCE(${COST}, 0) = 0`, ...ids)
    .map((row) => row.model ?? "").filter((model) => !manifest.models.some((one) => one.name === model && (one.input_usd_per_mtok ?? one.output_usd_per_mtok) !== undefined));
  const activeMs = attempts.reduce((sum, attempt) => sum + (attempt.started_at_ms !== null && attempt.finished_at_ms !== null ? Math.max(0, attempt.finished_at_ms - attempt.started_at_ms) : 0), 0);
  const failures = attempts.filter((attempt) => attempt.failure_json !== null && attempt.state !== "stopped").map((attempt) => { const failure = failureOf(attempt)!; return { task: title(attempt.task_id), attempt: attempt.id, reason: failure.reason, detail: failure.detail }; });
  const endedAt = root.finished_at_ms ?? root.updated_at_ms;
  const waived = outcome?.waived === true || leaves.some((task) => accepted.has(task.id));
  const state = root.state as ProofSummary["state"];
  const hide = hiderOf(gov);
  const hidden = (text: string): string => hide(root.workspace_id, text);
  // The first task, in the order of the plan, that left a measurement.
  const measurement = files.find((one) => one.name === BASELINE_FILE);
  const measured = measurement ? measuredIn(gov, measurement) : "";
  const baseline = measurement && measured !== "" ? { task: measurement.task, measured } : null;
  const uncertainty = uncertaintyOf({
    criteria, missingFiles: deliverables.filter((one) => one.file === null).map((one) => one.path), checker: outcome?.uncertainty ?? [],
    tasks: leaves.map((task) => ({ title: task.title, state: task.state, skipped: task.state === "done" && task.result === "skipped", passed: passedNow(task), ...(sampled.has(task.id) ? { sampled: sampled.get(task.id) as number } : {}) })),
    failedVerifications: latestRows.filter((one) => !one.row.pass).map((one) => `${title(one.task)}: ${one.row.name}`),
    unknownCalls: points(open.unknown), failedCalls: points(open.failed), unpriced,
  });
  const ran = attempts.filter((attempt) => attempt.started_at_ms !== null);
  // What its people were asked, from the changes of state that came to need one or left it; a decision Brain's rule took asked nobody.
  const changes = all<StateChange>(db, `SELECT substr(e.subject, 6) AS task, substr(e.type, 6) AS "to", json_extract(e.payload_json, '$.from') AS "from", json_extract(e.payload_json, '$.need.kind') AS need, e.created_at_ms AS at
    FROM json_each(?) g CROSS JOIN events e ON e.subject = 'task:' || g.value WHERE e.type GLOB 'task.*' AND (e.type = 'task.needs_you' OR json_extract(e.payload_json, '$.from') = 'needs_you')
      AND NOT EXISTS (SELECT 1 FROM approvals p WHERE e.type = 'task.needs_you' AND p.id = json_extract(e.payload_json, '$.need.approvalId') AND p.decided_by = '${BY_RULE}') ORDER BY e.seq`, JSON.stringify(ids));
  const people = peopleOf(changes, endedAt);
  const passed = checks.filter((check) => check.pass === 1);
  const level = levelOf(gov, root);
  const summary: ProofSummary = {
    ...(level === "internal" ? {} : { data: level }), state, waived, verified: state === "done" && !waived && leaves.every(passedNow), result: cut(hidden(root.result ?? ""), QUOTED), ...(replay ? { replay: true as const } : {}),
    ...(baseline ? { baseline: { task: baseline.task, measured: cut(hidden(baseline.measured), QUOTED) } } : {}),
    criteria: { met: criteria.filter((one) => one.state === "met").length, total: criteria.filter((one) => one.state !== "na").length },
    verifications: { passing: latestRows.filter((one) => one.row.pass).length, total: latestRows.length },
    checks: { brain: passed.filter((check) => check.by_id === "brain").length, agent: passed.filter((check) => check.by_kind === "agent" && check.by_id !== "brain").length, person: passed.filter((check) => check.by_kind === "person").length },
    approvals: {
      person: byPerson.all, standing: byStanding.all, ...(byRule.all > 0 ? { rule: byRule.all } : {}),
      ...(byPerson.failed ? { personFailed: byPerson.failed } : {}), ...(byPerson.unknown ? { personUnknown: byPerson.unknown } : {}),
      ...(byStanding.failed ? { standingFailed: byStanding.failed } : {}), ...(byStanding.unknown ? { standingUnknown: byStanding.unknown } : {}),
    },
    ...(open.failed.length + open.unknown.length > 0 ? { calls: { failed: points(open.failed).length, unknown: points(open.unknown).length } } : {}),
    people,
    receipts: { signed: ran.filter((attempt) => attempt.receipt_signature !== null).length, runs: ran.length },
    files: files.length, changes: diffs.length, pullRequests: pulls.length, open: uncertainty.slice(0, OPEN_SHOWN), openCount: uncertainty.length, unpriced: unpriced.length > 0,
  };
  const startedBy = (db.prepare('SELECT name FROM "user" WHERE id=?').get(root.created_by) as { name: string } | undefined)?.name
    ?? (db.prepare("SELECT name FROM api_tokens WHERE 'token:' || id = ?").get(root.created_by) as { name: string } | undefined)?.name
    ?? (root.created_by.startsWith(HEAL) ? "Brain, to look into a failed task" : root.created_by);
  const record: ProofRecord = {
    version: 1, summary,
    goal: { taskId: root.id, title: root.title, state, startedBy, startedAt: root.created_at_ms, endedAt },
    objective: { text: root.goal, constraints: outcome?.constraints ?? [] },
    criteria,
    // Only what a task saved: the proof does not make a baseline up.
    baseline,
    result: root.result,
    verification: kept("verification", checks.map((check) => ({
      task: title(check.task_id), round: check.round, by: check.by_id === "brain" ? { kind: "brain" as const, name: "Brain" } : { kind: check.by_kind, name: check.name ?? check.by_id },
      pass: check.pass === 1, findings: check.findings, rows: rowsOf.get(check.id) ?? [],
    }))),
    changes: { deliverables, diffs: kept("diffs", diffs), files: kept("files", files), pullRequests: kept("pullRequests", pulls), effects: kept("effects", effects) },
    configuration: { snapshot: root.snapshot_digest, commit, play: root.play, packs: manifest.packs.map((name) => ({ name, release: manifest.pins?.[name] ?? null, ...(manifest.closure?.[name] ? { digest: manifest.closure[name].digest } : {}) })) },
    execution: kept("execution", attempts.map((attempt) => ({
      // An approved call and a check that runs verifications call no model, whatever their row of usage names.
      attempt: attempt.id, task: title(attempt.task_id), kind: payloadOf(attempt).verify ? "verify" : attempt.kind, agent: attempt.agent, state: attempt.state, engine: attempt.engine, model: usesModel(attempt) ? attempt.model : null, runner: attempt.runner,
      receipt: attempt.receipt_json === null || attempt.receipt_signature === null ? null : domainDigest("brain:run-receipt-record:v1", { receipt: JSON.parse(attempt.receipt_json) as JsonValue, signature: attempt.receipt_signature }),
    }))),
    approvals: kept("approvals", approvals.map((one) => ({
      task: title(one.task_id), tool: one.tool, effect: one.effect, input: JSON.stringify((JSON.parse(one.subject_json) as { input: JsonValue }).input), state: one.state, standing: one.standing === 1,
      ...(byApproval.has(one.id) ? { outcome: byApproval.get(one.id)! } : {}),
      by: one.name ?? (one.standing === 1 || one.decided_by === BY_RULE ? null : one.decided_by), ...(one.decided_by === BY_RULE ? { rule: true as const } : {}), at: one.decided_at_ms, reason: one.reason, subject: one.subject_digest,
    }))),
    uncertainty: kept("uncertainty", uncertainty),
    cost: { microUsd: usage.micro, inputTokens: usage.input, outputTokens: usage.output, cachedInputTokens: usage.cached, unpriced: unpriced.length > 0, activeMs, elapsedMs: Math.max(0, endedAt - root.created_at_ms) },
    failures: kept("failures", failures),
    retries: attempts.filter((attempt) => attempt.tries > 0 || payloadOf(attempt).retried === true).length,
    omitted,
  };
  const proven = new Map([...deliverables.flatMap((one) => (one.file ? [one.file] : [])), ...diffs, ...files].map((one) => [one.digest, hidden(one.name)]));
  return { record: scrubbed(record, hidden), proven };
}

// --- as a document ---

const at = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const time = (ms: number): string => (ms > 0 && ms < 1000 ? "under a second" : ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
/** What the work cost, as far as it is priced (docs/model.md, "Cost"): never $0.00 for work nobody priced. */
function costSaid(cost: ProofRecord["cost"]): string {
  const money = costWords(cost.microUsd, 4);
  if (!cost.unpriced) return money;
  return cost.microUsd > 0 ? `At least ${money} (some of the work used a model with no price)` : "Not priced: the work used a model with no price";
}
/** A text of the record on one line of the document; a fence of code in it would swallow what follows. */
const line = (text: string): string => text.replace(/`{3,}/gu, " ").replace(/\s+/gu, " ").trim();
/** A longer text of the record, set apart so nothing in it reads as part of the document. */
const quoted = (text: string): string => text.trim().split("\n").map((part) => `> ${part}`).join("\n");
const OPEN_SAID: Record<Uncertainty["kind"], string> = {
  "failed-call": "Did not go through", criterion: "Not shown to hold", waived: "Accepted without being shown to hold", "missing-file": "File not left", checker: "The check was not sure", unchecked: "Done with no independent check",
  skipped: "Step skipped", verification: "Verification did not pass", "unknown-call": "Not known whether it happened", unfinished: "Not finished", unpriced: "Cost not priced for the model",
};
const MEANT: Record<CriterionState, string> = { met: "met", unmet: "not met", unknown: "not settled", na: "does not apply", unchecked: "not checked", waived: "accepted without being shown" };

const CALL_ENDED = { failed: "the call failed", rejected: "the call was not made", held: "the call was not made", unknown: "whether the call happened is not known" } as const;

/** What the first line of the document says of calls with an effect that are open; empty when none is. */
function callsSaid(calls: ProofSummary["calls"]): string {
  const said = [
    ...(calls?.failed ? [`${calls.failed} call${calls.failed === 1 ? "" : "s"} with an effect did not go through`] : []),
    ...(calls?.unknown ? [`${calls.unknown} may or may not have happened`] : []),
  ];
  return said.length === 0 ? "" : `, but ${said.join(" and ")}`;
}

/** The proof as a document a person reads. Each part answers one question; a part with nothing to say says that. */
export function proofMarkdown(proof: ProofRecord): string {
  const { summary, goal, changes, cost } = proof;
  const list = (rows: readonly string[], none: string, name?: string): string[] => [
    ...(rows.length > 0 ? rows : [none]),
    ...(name && proof.omitted[name] ? [`- and ${proof.omitted[name]} more, in the audit log`] : []),
  ];
  const file = (one: ProofFile): string => `- ${line(one.name)} (${line(one.task)}), ${one.bytes} bytes, ${one.digest}`;
  const parts: Array<[string, string[]]> = [
    ["Objective", [quoted(proof.objective.text), ...(proof.objective.constraints.length > 0 ? ["", "Constraints:", ...proof.objective.constraints.map((one) => `- ${line(one)}`)] : []), ...(summary.data ? ["", `Data held: ${summary.data}. Only models that may be sent it did the work.`] : [])]],
    ["Baseline", proof.baseline ? [`Saved by ${line(proof.baseline.task)} as ${BASELINE_FILE}:`, "", quoted(proof.baseline.measured)] : [`Not recorded: no task saved what it measured before the work, as ${BASELINE_FILE}.`]],
    ["Result", [proof.result ? quoted(proof.result) : "No result was written."]],
    ["Verification", [
      ...(proof.criteria.length > 0 ? ["Acceptance criteria:", ...proof.criteria.map((one) => `- ${MEANT[one.state]}: ${line(one.text)}${one.evidence ? ` (${line(one.evidence)})` : ""}`), ""] : []),
      ...list(proof.verification.flatMap((check) => [
        // What a check that ran something found is what its rows say.
        `- ${check.pass ? "passed" : "sent back"}: ${line(check.task)}, round ${check.round}, by ${line(check.by.name)}${check.findings && check.rows.length === 0 ? `: ${line(check.findings).slice(0, 400)}` : ""}`,
        ...check.rows.map((row) => `  - ${row.pass ? "pass" : "fail"} ${row.kind} \`${line(row.name)}\`${row.exit === undefined ? "" : `, exit code ${row.exit}`}${row.tail ? `: ${line(row.tail).slice(-200)}` : ""}`),
      ]), "Nothing was checked.", "verification"),
    ]],
    ["Changes", [
      ...(changes.deliverables.length > 0 ? ["Files the goal was to leave:", ...changes.deliverables.map((one) => (one.file ? `- ${line(one.path)}: ${one.file.digest}` : `- ${line(one.path)}: not left`)), ""] : []),
      "Diffs:", ...list(changes.diffs.map(file), "- none", "diffs"), "", "Files saved:", ...list(changes.files.map(file), "- none", "files"), "",
      "Pull requests:", ...list(changes.pullRequests.map((one) => `- ${line(one.project)} #${one.number} (${line(one.state)}) ${one.url}`), "- none", "pullRequests"), "",
      "Calls with an effect:", ...list(changes.effects.map((one) => `- ${one.tool} (${one.effect}) for ${line(one.task)}: ${one.outcome}`), "- none", "effects"),
    ]],
    ["Configuration", [
      `- Snapshot ${proof.configuration.snapshot}`, `- Commit ${proof.configuration.commit || "not recorded"}`, `- Play ${proof.configuration.play ?? "none"}`,
      ...(proof.configuration.packs.length === 0 ? ["- No pack"] : proof.configuration.packs.map((pack) => `- Pack ${pack.name}${pack.release === null ? " (as Brain ships it)" : `@${pack.release}`}${pack.digest ? `, ${pack.digest}` : ""}`)),
    ]],
    ["Execution", list(proof.execution.map((one) => `- ${one.kind} of ${line(one.task)} by ${one.agent}, ${one.state}; ${one.engine && one.engine !== "none" ? `engine ${one.engine}, ` : ""}${one.model ? `model ${one.model}` : "no model"}, runner ${one.runner ?? "none"}; receipt ${one.receipt ?? "none"}`), "No run was made.", "execution")],
    ["Approvals", list(proof.approvals.map((one) => `- ${one.state}${one.state === "approved" && one.outcome && one.outcome !== "done" ? ` (${CALL_ENDED[one.outcome]})` : ""}: ${one.tool} (${one.effect}) for ${line(one.task)}, ${one.standing ? "by a standing approval" : one.rule ? "by Brain by itself, on its trial's verdict" : one.by ? `by ${line(one.by)}` : "by nobody"}${one.at === null ? "" : `, ${at(one.at)}`}${one.reason ? `: ${line(one.reason)}` : ""}; shown: ${line(one.input)}; ${one.subject}`), "No call needed an approval.", "approvals")],
    ["Remaining uncertainty", list(proof.uncertainty.map((one) => `- ${OPEN_SAID[one.kind]}: ${line(one.text)}${one.reason ? `. ${line(one.reason)}` : ""}${one.sampled === undefined ? "" : `. Left out of the check by the step's sample: ${one.sampled}% of its results are checked`}`), "Nothing is recorded as open. That is not proof that nothing is.", "uncertainty")],
    ["Cost", [
      `- ${costSaid(cost)}`,
      `- ${cost.inputTokens} tokens in, ${cost.outputTokens} out, ${cost.cachedInputTokens} read from a cache`, `- ${time(cost.activeMs)} of running, ${time(cost.elapsedMs)} from start to end`,
    ]],
    ["People", [summary.people.asked === 0 ? "No person was asked for a decision." : `A person was asked for ${summary.people.asked} decision${summary.people.asked === 1 ? "" : "s"}; the goal waited ${time(summary.people.waitedMs)} for one.`]],
    ["Failures and retries", [`${proof.retries} run${proof.retries === 1 ? " was" : "s were"} a retry.`, ...list(proof.failures.map((one) => `- ${line(one.task)}: ${one.reason}: ${line(one.detail)}`), "No run failed.", "failures")]],
  ];
  const stated = goal.state === "done" ? (summary.verified ? "Done and checked" : summary.waived ? "Done: accepted by a person although its check had not passed" : "Done, not every part checked") : goal.state === "failed" ? "Failed" : "Stopped";
  return [
    `# Proof of work: ${line(goal.title)}`, "",
    `${stated}${callsSaid(summary.calls)}. Started ${at(goal.startedAt)} by ${line(goal.startedBy)}, ended ${at(goal.endedAt)}. Task ${goal.taskId}.`, "",
    ...(summary.replay ? ["A replay of an evaluation case: every tool answer came from its recordings, and nothing outside Brain was touched.", ""] : []),
    "A receipt shows which enrolled runner signed what it sent, not that the conclusion is right. Read the verification and what remains open.", "",
    ...parts.flatMap(([heading, body]) => [`## ${heading}`, "", ...body, ""]),
  ].join("\n");
}

// --- writing and reading it ---

const encoded = (text: string): Uint8Array => new TextEncoder().encode(text);

/**
 * In the transaction that ends a goal: writes its proof, keeps what it is about, and records its digests. A goal that ended again replaces
 * the document of the one before and keeps what that one was about too.
 */
export function writeProof(gov: Gov, rootId: string): void {
  const { db } = gov;
  const root = taskOf(db, rootId);
  if (!TERMINAL.includes(root.state)) return;
  const { record, proven } = proofOf(gov, root);
  const json = putArtifact(gov, encoded(`${JSON.stringify(record, null, 2)}\n`));
  const markdown = putArtifact(gov, encoded(proofMarkdown(record)));
  const before = db.prepare("SELECT id, digest FROM artifact_links WHERE task_id=? AND kind='proof'").all(root.id) as Array<{ id: number; digest: Digest }>;
  const held = new Set((db.prepare("SELECT digest FROM artifact_links WHERE task_id=? AND kind='proven'").all(root.id) as Array<{ digest: Digest }>).map((row) => row.digest));
  const link = (digest: Digest, name: string, kind: "proof" | "proven", mediaType: string): void => linkArtifact(db, { digest, workspaceId: root.workspace_id, taskId: root.id, name, kind, mediaType }, gov.clock.nowMs());
  link(json, "proof.json", "proof", "application/json");
  link(markdown, "proof.md", "proof", "text/markdown");
  for (const [digest, name] of proven) if (!held.has(digest)) link(digest, name, "proven", "application/octet-stream");
  dropLinks(gov, before);
  // The event says what the goal came to, so that lists and the outcome measures read it without the document.
  const { verified, criteria, calls, people } = record.summary;
  append(db, { type: "task.proved", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title, state: root.state, digest: json, markdown, verified, ...(criteria.total > 0 ? { criteria } : {}), ...(calls ? { calls } : {}), waitedMs: people.waitedMs }, actor: SYSTEM });
}

/** The proof of a goal that ended, with until when it is kept; null for one that has not ended, or that has none. */
export function taskProof(gov: Gov, root: TaskRow): TaskProof | null {
  const { db } = gov;
  if (root.parent_id !== null || !TERMINAL.includes(root.state)) return null;
  const subject = `task:${root.id}`;
  const proved = db.prepare("SELECT seq, created_at_ms AS at, payload_json AS payload FROM events WHERE subject=? AND type='task.proved' ORDER BY seq DESC LIMIT 1").get(subject) as { seq: number; at: number; payload: string } | undefined;
  if (!proved) return null;
  const { digest, markdown } = JSON.parse(proved.payload) as { digest: Digest; markdown: Digest };
  const since = (type: string): boolean => db.prepare("SELECT 1 FROM events WHERE subject=? AND type=? AND seq>?").get(subject, type, proved.seq) !== undefined;
  const keep = keptByPerson(db, root.id);
  const forgotten = since("retention.expired");
  // Nothing of an archived goal is forgotten (trust/retention.ts), so it is kept until no date.
  const archived = isArchived(db, root.id);
  const policy = archived ? { bytesMs: null, proofMs: null } : retentionOf(gov, root.workspace_id);
  const ended = root.finished_at_ms ?? root.updated_at_ms;
  const until = (ms: number | null): number | null => (ms === null ? null : ended + ms);
  let summary: ProofSummary | null = null;
  if (!forgotten) {
    try { summary = (JSON.parse(new TextDecoder().decode(readArtifact(gov, digest))) as ProofRecord).summary; } catch { /* bytes that are gone or damaged are not shown as a proof */ }
  }
  return { at: ended, keep, ...(archived ? { archived: true as const } : {}), bytesUntil: until(policy.bytesMs), proofUntil: keep ? null : until(policy.proofMs), forgotten, files: { json: digest, markdown }, summary };
}

/** Whether a person last said to keep the proof of a goal however old it grows. */
const keptByPerson = (db: Db, rootId: string): boolean =>
  (db.prepare("SELECT json_extract(payload_json, '$.keep') AS keep FROM events WHERE subject=? AND type='task.kept' ORDER BY seq DESC LIMIT 1").get(`task:${rootId}`) as { keep: number } | undefined)?.keep === 1;
