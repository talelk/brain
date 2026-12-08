import { type AttemptRoute, REPLAY_LIVE_TOOLS, type ArtifactLink, type Attempt, type AttemptContext, type AttemptFailure, type JsonValue, type Note, type Omitted, type PullRequest, type Reconciled, type SnapshotManifest, type ToolCall } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { approvalsWhere } from "../trust/approvals";
import { manifestOf } from "../workspace/store";
import { UNKNOWN_CALL } from "./reconcile";
import { ACTIVE_ATTEMPT } from "./states";
import { attemptOf, doingOf, IS_DIRECTION, IS_DISCARDED, json, replayOf, type TaskRow } from "./store";
import { waitBlock } from "./wait";
import { COST } from "../sql";

/**
 * What `task.get` lists of a task and everything under it. A goal can run for days, so each list holds its newest entries, up to a bound
 * applied by the database, together with what the page's own reading needs however old it is: what is under way, the latest of each task,
 * what failed last, what waits for a person, and every call whose outcome is not known. `omitted` counts the rest, which stays on the
 * record.
 */
export const LISTED = { attempts: 500, checks: 500, toolCalls: 500, artifacts: 500, notes: 300, directions: 100, approvals: 200 } as const;

/** A task and everything under it, as a table of task ids. */
export const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";

/** Which attempts are listed, by their row: the newest, those under way, the latest of each task by what it was, and the latest that failed. */
export const LISTED_ATTEMPTS = `${TREE}, mine AS (SELECT a.rowid AS n, a.task_id AS task, a.kind, a.candidate, a.state, a.failure_json IS NOT NULL AS failed, json_type(a.payload_json, '$.verify') IS NOT NULL AS verifies
    FROM tree CROSS JOIN attempts a ON a.task_id = tree.id)
  SELECT n FROM (SELECT n FROM mine ORDER BY n DESC LIMIT ${LISTED.attempts})
  UNION SELECT n FROM mine WHERE state IN ${ACTIVE_ATTEMPT} OR state = 'held'
  UNION SELECT MAX(n) FROM mine GROUP BY task, kind, candidate, verifies
  UNION SELECT MAX(n) FROM mine WHERE failed GROUP BY task`;

const ids = (rows: unknown[]): string => JSON.stringify((rows as Array<{ n: number }>).map((row) => row.n));

type AttemptRow = { id: string; task_id: string; kind: Attempt["kind"]; agent: string; state: Attempt["state"]; round: number; runner: string | null; engine: string | null; model: string | null;
  result: string | null; failure_json: string | null; input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; micro_usd: number | null; created_at_ms: number; started_at_ms: number | null; finished_at_ms: number | null; saved_at_ms: number | null; yielded: Attempt["yield"]; verifies: number; replans: number; reserved_mb: number | null; reserved_cpu: number | null; given: string | null; route: string | null };

export interface Listed<T> { readonly list: readonly T[]; readonly omitted: number }

/** The models a snapshot's files give a price. Work of any other that reports no cost is not priced, however much it used. */
export const pricedModels = (manifest: SnapshotManifest): ReadonlySet<string> =>
  new Set(manifest.models.filter((one) => (one.input_usd_per_mtok ?? one.output_usd_per_mtok) !== undefined).map((one) => one.name));

export function attemptsOf(gov: Gov, task: TaskRow, now: number, view: "summary" | "full"): Listed<Attempt> & Pick<Omitted, "activeMs" | "runsOf"> {
  const { db } = gov;
  const known = pricedModels(manifestOf(gov, task.snapshot_digest));
  const priced = (model: string | null): boolean => model !== null && known.has(model);
  const listed = ids(db.prepare(LISTED_ATTEMPTS).all(task.id));
  const rows = db.prepare(`SELECT a.*, json_type(a.payload_json, '$.replan') IS NOT NULL AS replans, json_type(a.payload_json, '$.verify') IS NOT NULL AS verifies, json_extract(a.payload_json, '$.savepoint.at') AS saved_at_ms, json_extract(a.payload_json, '$.yield.reason') AS yielded, json_extract(a.payload_json, '$.reserve.memoryMb') AS reserved_mb, json_extract(a.payload_json, '$.reserve.cpuMillicores') AS reserved_cpu, json_extract(a.payload_json, '$.route') AS route, CASE WHEN ? THEN json_extract(a.payload_json, '$.context') END AS given, r.name AS runner, u.model, u.input_tokens, u.output_tokens, u.cached_input_tokens, ${COST} AS micro_usd
    FROM attempts a LEFT JOIN runners r ON r.id = a.runner_id LEFT JOIN usage u ON u.attempt_id = a.id WHERE a.rowid IN (SELECT value FROM json_each(?)) ORDER BY a.rowid`).all(view === "full" ? 1 : 0, listed) as AttemptRow[];
  /** What the runs left out came to, by task: how many, how many worked or planned, and how long. */
  const rest = db.prepare(`${TREE} SELECT a.task_id AS task, COUNT(*) AS n, SUM(a.kind IN ('work', 'plan')) AS work, COALESCE(SUM(MAX(a.finished_at_ms - a.started_at_ms, 0)), 0) AS ms
    FROM tree CROSS JOIN attempts a ON a.task_id = tree.id WHERE a.rowid NOT IN (SELECT value FROM json_each(?)) GROUP BY a.task_id`).all(task.id, listed) as Array<{ task: string; n: number; work: number; ms: number }>;
  const runsOf: Record<string, { all: number; work: number }> = {};
  for (const row of rest) { const of = runsOf[row.task] ?? { all: 0, work: 0 }; runsOf[row.task] = { all: of.all + row.n, work: of.work + row.work }; }
  return {
    list: rows.map((a): Attempt => {
      // What a queued attempt waits for outside Brain; read only for the queued ones, which are few.
      const wait = a.state === "queued" ? waitBlock(db, attemptOf(db, a.id), now) : null;
      return {
        priced: (a.micro_usd ?? 0) > 0 || (a.input_tokens ?? 0) + (a.output_tokens ?? 0) === 0 || priced(a.model),
        id: a.id, taskId: a.task_id, kind: a.kind, agent: a.agent, state: a.state, round: a.round, runner: a.runner, engine: a.engine, model: a.model, result: a.result, failure: json<AttemptFailure>(a.failure_json),
        usage: { microUsd: a.micro_usd ?? 0, inputTokens: a.input_tokens ?? 0, outputTokens: a.output_tokens ?? 0, cachedInputTokens: a.cached_input_tokens ?? 0 }, createdAt: a.created_at_ms, startedAt: a.started_at_ms, finishedAt: a.finished_at_ms, savepointAt: a.saved_at_ms, yield: a.yielded, ...(a.reserved_mb ? { reserve: { memoryMb: a.reserved_mb, cpuMillicores: a.reserved_cpu ?? 0 } } : {}), ...(a.given === null ? {} : { context: json<AttemptContext>(a.given) as AttemptContext }), ...(a.verifies === 1 ? { verify: true as const } : {}), ...(a.replans === 1 ? { replan: true as const } : {}), ...(a.route === null ? {} : { route: json<AttemptRoute>(a.route) as AttemptRoute }),
        ...(a.state === "running" ? { doing: doingOf(db, a.id) } : {}), ...(wait ? { wait } : {}),
      };
    }),
    omitted: rest.reduce((sum, row) => sum + row.n, 0), activeMs: rest.reduce((sum, row) => sum + row.ms, 0), runsOf,
  };
}

/** How many rows of `table` the tree of a task holds. */
const countOf = (db: Db, table: "checks" | "tool_calls" | "approvals", taskId: string): number => (db.prepare(`${TREE} SELECT COUNT(*) AS n FROM tree CROSS JOIN ${table} x ON x.task_id = tree.id`).get(taskId) as { n: number }).n;

/** The newest checks, and the latest of every round of each task, which is what says whether it is checked. */
export const LISTED_CHECKS = `${TREE}, mine AS (SELECT c.id AS n, c.task_id AS task, c.round FROM tree CROSS JOIN checks c ON c.task_id = tree.id)
  SELECT n FROM (SELECT n FROM mine ORDER BY n DESC LIMIT ${LISTED.checks}) UNION SELECT MAX(n) FROM mine GROUP BY task, round`;

export type CheckRow = { id: number; task_id: string; round: number; by_kind: "agent" | "person"; by_id: string; name: string | null; pass: number; score: number | null; findings: string; created_at_ms: number };

export function checksOf(db: Db, task: TaskRow): Listed<CheckRow> {
  const list = db.prepare(`SELECT c.*, u.name FROM checks c LEFT JOIN "user" u ON u.id = c.by_id AND c.by_kind='person' WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.id`).all(ids(db.prepare(LISTED_CHECKS).all(task.id))) as CheckRow[];
  return { list, omitted: countOf(db, "checks", task.id) - list.length };
}

type CallRow = { id: string; attempt_id: string; tool: string; effect: ToolCall["effect"]; input_json: string; output_json: string | null; outcome: ToolCall["outcome"]; approval_id: string | null; created_at_ms: number; finished_at_ms: number | null };

/** The calls of a task and what is under it as a view asks for them: the newest of them, or only those whose outcome is unknown; and how many there are. */
export function callsOf(gov: Gov, task: TaskRow, view: "summary" | "full"): { calls: ToolCall[]; count: number; unknown: ToolCall[]; omitted: number; before: string | undefined } {
  const { db } = gov;
  const mine = `${TREE} SELECT c.*, c.rowid AS n FROM tree CROSS JOIN tool_calls c ON c.task_id = tree.id`;
  // Every call whose outcome is unknown is listed however old: a person may have to say what became of it.
  const open = db.prepare(`${mine} WHERE ${UNKNOWN_CALL.replace(/\b(outcome|output_json)\b/gu, "c.$1")} ORDER BY c.rowid`).all(task.id) as CallRow[];
  const newest = view === "full" ? (db.prepare(`${mine} ORDER BY c.rowid DESC LIMIT ${LISTED.toolCalls}`).all(task.id) as CallRow[]).reverse() : [];
  const among = new Set(newest.map((row) => row.id));
  const rows = view === "full" ? [...open.filter((row) => !among.has(row.id)), ...newest] : open;
  const shown = callsFrom(gov, task, rows);
  const count = countOf(db, "tool_calls", task.id);
  return { calls: view === "full" ? shown : [], count, unknown: shown.filter((call) => call.unknown === true), omitted: view === "full" ? count - shown.length : 0, before: newest[0]?.id };
}

/** The calls of rows read from a task and what is under it, as a person sees them. */
function callsFrom(gov: Gov, task: TaskRow, rows: readonly CallRow[]): ToolCall[] {
  const { db } = gov;
  /** The calls an `act` made again to settle them: their result says how it went. */
  const repeated = new Set((db.prepare(`${TREE} SELECT json_extract(a.payload_json, '$.act.reconciles') AS id FROM tree CROSS JOIN attempts a ON a.task_id = tree.id WHERE a.kind='act' AND json_extract(a.payload_json, '$.act.how')='repeat'`).all(task.id) as Array<{ id: string }>).map((one) => one.id));
  /** The listed calls that were answered from an earlier run, as their attempts note it. */
  const reused = new Map((db.prepare("SELECT r.key AS call, r.value AS at FROM json_each(?) j CROSS JOIN attempts a ON a.id = j.value CROSS JOIN json_each(a.payload_json, '$.reused') r").all(JSON.stringify([...new Set(rows.map((row) => row.attempt_id))])) as Array<{ call: string; at: number }>).map((one) => [one.call, one.at]));
  const { tools } = manifestOf(gov, task.snapshot_digest);
  const replay = replayOf(task)?.name !== undefined;
  return rows.map((c): ToolCall => {
    const output = c.outcome === "pending" ? null : json<{ unknown?: unknown; reconciled?: Reconciled; replayed?: unknown }>(c.output_json);
    const unknown = c.outcome === "failed" && output?.unknown === true;
    const reconciled = output?.reconciled ?? (repeated.has(c.id) && c.outcome === "succeeded" ? { happened: true, by: "repeat" as const, at: c.finished_at_ms ?? c.created_at_ms } : undefined);
    const compensate = tools[c.tool]?.compensate;
    return {
      id: c.id, attemptId: c.attempt_id, tool: c.tool, effect: c.effect, input: JSON.parse(c.input_json) as JsonValue, output: output as JsonValue, outcome: c.outcome, approvalId: c.approval_id, at: c.created_at_ms,
      ...(replay && !REPLAY_LIVE_TOOLS.includes(c.tool) ? { mocked: true as const } : {}),
      ...(unknown ? { unknown: true as const } : {}), ...(output?.replayed === undefined ? {} : { replayed: true as const }), ...(reused.has(c.id) ? { reusedFrom: reused.get(c.id) as number } : {}), ...(reconciled ? { reconciled } : {}), ...(compensate === undefined ? {} : { compensate }),
    };
  });
}

/** One page of the calls older than `before`, oldest first, and the call to ask the page before it with (null when there is none). */
export function callsBefore(gov: Gov, task: TaskRow, before: string, limit: number): { calls: ToolCall[]; next: string | null; total: number } | undefined {
  const { db } = gov;
  const at = db.prepare(`${TREE} SELECT c.rowid AS n FROM tree CROSS JOIN tool_calls c ON c.task_id = tree.id WHERE c.id=?`).get(task.id, before) as { n: number } | undefined;
  if (!at) return undefined;
  const rows = (db.prepare(`${TREE} SELECT c.*, c.rowid AS n FROM tree CROSS JOIN tool_calls c ON c.task_id = tree.id WHERE c.rowid < ? ORDER BY c.rowid DESC LIMIT ?`).all(task.id, at.n, limit + 1) as CallRow[]);
  const page = rows.slice(0, limit).reverse();
  return { calls: callsFrom(gov, task, page), next: rows.length > limit ? (page[0]?.id ?? null) : null, total: countOf(db, "tool_calls", task.id) };
}

/** The newest notes of a goal's shared board, and the newest directions of a person however much was written after them. */
export function notesOf(db: Db, rootId: string): Listed<Note> {
  const rows = db.prepare(`SELECT n.id, COALESCE((SELECT task_id FROM attempts WHERE id = n.attempt_id), n.root_id) AS taskId, n.author, n.text, n.created_at_ms AS at, ${IS_DIRECTION} AS direction, ${IS_DISCARDED} AS discarded
    FROM notes n WHERE n.id IN (SELECT id FROM (SELECT id FROM notes WHERE root_id = @root ORDER BY id DESC LIMIT ${LISTED.notes})
      UNION SELECT id FROM (SELECT n.id FROM notes n WHERE n.root_id = @root AND ${IS_DIRECTION} ORDER BY n.id DESC LIMIT ${LISTED.directions})) ORDER BY n.id`).all({ root: rootId }) as Array<Omit<Note, "direction" | "discarded"> & { direction: number; discarded: number }>;
  const total = (db.prepare("SELECT COUNT(*) AS n FROM notes WHERE root_id=?").get(rootId) as { n: number }).n;
  return {
    list: rows.map(({ direction, discarded, ...note }): Note => ({ ...note, ...(direction === 1 ? { direction: true as const } : {}), ...(discarded === 1 ? { discarded: true as const } : {}) })),
    omitted: total - rows.length,
  };
}

/** The kinds of stored files that are not a task's results. */
const KEPT_APART = "('session','context','proof','proven')";
/** The newest links, and the latest file of each name each task left. */
export const LISTED_LINKS = `${TREE}, mine AS (SELECT l.id AS n, l.task_id AS task, l.kind, l.name FROM tree CROSS JOIN artifact_links l ON l.task_id = tree.id WHERE l.kind NOT IN ${KEPT_APART})
  SELECT n FROM (SELECT n FROM mine ORDER BY n DESC LIMIT ${LISTED.artifacts}) UNION SELECT n FROM (SELECT MAX(n) AS n FROM mine GROUP BY task, kind, name ORDER BY n DESC LIMIT ${LISTED.artifacts})`;

export function artifactsOf(db: Db, taskId: string): Listed<ArtifactLink> {
  const list = db.prepare("SELECT l.digest, l.name, l.kind, l.media_type AS mediaType, a.bytes, l.attempt_id AS attemptId FROM artifact_links l JOIN artifacts a ON a.digest = l.digest WHERE l.id IN (SELECT value FROM json_each(?)) ORDER BY l.id").all(ids(db.prepare(LISTED_LINKS).all(taskId))) as ArtifactLink[];
  const total = (db.prepare(`${TREE} SELECT COUNT(*) AS n FROM tree CROSS JOIN artifact_links l ON l.task_id = tree.id WHERE l.kind NOT IN ${KEPT_APART}`).get(taskId) as { n: number }).n;
  return { list, omitted: total - list.length };
}

/** The newest approvals, and every one still to be decided. */
export function approvalsOf(gov: Gov, taskId: string) {
  const listed = ids(gov.db.prepare(`${TREE}, mine AS (SELECT p.rowid AS n, p.state FROM tree CROSS JOIN approvals p ON p.task_id = tree.id)
    SELECT n FROM (SELECT n FROM mine ORDER BY n DESC LIMIT ${LISTED.approvals}) UNION SELECT n FROM mine WHERE state = 'pending'`).all(taskId));
  const list = approvalsWhere(gov, "a.rowid IN (SELECT value FROM json_each(?)) ORDER BY a.rowid", listed);
  return { list, omitted: countOf(gov.db, "approvals", taskId) - list.length };
}

export const pullRequestsOf = (db: Db, taskId: string): PullRequest[] =>
  db.prepare(`${TREE} SELECT p.task_id AS taskId, p.project, p.branch, p.url, p.number, p.state, p.created_at_ms AS at FROM tree CROSS JOIN pull_requests p ON p.task_id = tree.id ORDER BY p.id`).all(taskId) as PullRequest[];

/** The counts of what is left out; undefined when nothing is. */
export function omittedOf(parts: Omit<Omitted, "activeMs" | "runsOf" | "callsBefore">, runs: Pick<Omitted, "activeMs" | "runsOf">, callsBefore?: string): Omitted | undefined {
  return Object.values(parts).every((count) => count === 0) ? undefined : { ...parts, activeMs: runs.activeMs, runsOf: runs.runsOf, ...(parts.toolCalls > 0 && callsBefore !== undefined ? { callsBefore } : {}) };
}
