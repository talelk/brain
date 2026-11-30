import { BrainError, isDigest, type AttemptUsage, type Digest, type JsonValue, type Resume, type ResumeCall, type SavedOutputs, type SavePoint, type ToolOutcome } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { readGoalHandoff, readHandoff } from "../tasks/handoff";
import { attemptOf, json, payloadOf, taskOf, type AttemptRow, type SavedProgress, type TaskRow } from "../tasks/store";
import { manifestOf } from "../workspace/store";
import { dropLinks, readArtifact } from "../trust/artifacts";

/**
 * Save points (docs/architecture.md section 6): where a running work attempt stood, kept on the attempt's payload with the bytes it names
 * in the content store as artifacts of kind `session`. Only the latest of an attempt is kept; the end of the task drops them all
 * (`setState`, tasks/store.ts). The next run of the work is offered the latest one as its `resume`.
 */

/** The files a save point's list names; refused when the list is not one. */
export function savedFiles(gov: Gov, digest: Digest): SavedOutputs["files"] {
  const list = JSON.parse(new TextDecoder().decode(readArtifact(gov, digest))) as Partial<SavedOutputs>;
  if (!Array.isArray(list.files) || list.files.some((file) => typeof file?.name !== "string" || typeof file.digest !== "string" || !isDigest(file.digest) || typeof file.bytes !== "number")) throw new BrainError("INVALID_INPUT", "The list of saved files is not one");
  return list.files;
}

/**
 * Records a save point a runner reports as event `seq`: every byte it names must have been uploaded by this attempt as a `session`
 * artifact. The state commits become exactly the ones it names, and the bytes of the save point before it are dropped.
 */
export function noteSavepoint(gov: Gov, attempt: AttemptRow, seq: number, point: SavePoint): void {
  const { db } = gov;
  if (attempt.kind !== "work") throw new BrainError("INVALID_INPUT", "Only the work of a task has save points");
  const link = db.prepare("SELECT MAX(id) AS id FROM artifact_links WHERE attempt_id=? AND kind='session' AND digest=?");
  const keep = new Set<Digest>();
  let newest = 0;
  const named = (digest: Digest): void => {
    const { id } = link.get(attempt.id, digest) as { id: number | null };
    if (id === null) throw new BrainError("INVALID_INPUT", "A save point names only what its attempt uploaded for it");
    keep.add(digest);
    newest = Math.max(newest, id);
  };
  if (point.session) named(point.session.digest);
  if (point.outputs) {
    named(point.outputs.digest);
    for (const file of savedFiles(gov, point.outputs.digest)) named(file.digest);
  }
  const before = (db.prepare("SELECT json_extract(payload_json, '$.savepoint.seq') AS seq FROM attempts WHERE id=?").get(attempt.id) as { seq: number | null }).seq ?? 0;
  const kept: SavedProgress = { ...point, seq: before + 1, at: gov.clock.nowMs(), lastEvent: seq - 1 };
  db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.savepoint', json(?), '$.stateCommits', json(?)) WHERE id=?").run(JSON.stringify(kept), JSON.stringify(point.stateCommits), attempt.id);
  noteChanged(db, attempt.id, point.changed);
  // The commits the work stands on go with its state: without them the next run could set the state on another base.
  if (Object.keys(point.baseCommits).length > 0) db.prepare("UPDATE attempts SET base_commits_json=? WHERE id=? AND base_commits_json IS NULL").run(JSON.stringify(point.baseCommits), attempt.id);
  // What was uploaded before the newest thing this one names, and it does not name, belongs to a save point that is replaced.
  const old = (db.prepare("SELECT id, digest FROM artifact_links WHERE attempt_id=? AND kind='session' AND id<?").all(attempt.id, newest) as Array<{ id: number; digest: Digest }>).filter((row) => !keep.has(row.digest));
  dropLinks(gov, old);
}

/** Adds the projects a run changed to those its attempt has changed: a run that is lost has already changed them. */
export function noteChanged(db: Db, attemptId: string, projects: readonly string[] | undefined): void {
  if (!projects || projects.length === 0) return;
  const had = json<string[]>((db.prepare("SELECT json_extract(payload_json, '$.changed') AS changed FROM attempts WHERE id=?").get(attemptId) as { changed: string | null }).changed) ?? [];
  db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.changed', json(?)) WHERE id=?").run(JSON.stringify([...new Set([...had, ...projects])]), attemptId);
}

/**
 * What a lost run had used, added to the attempt's `lost`: the larger of what its usage reports and what the gateway measured say, each
 * from where the run started (`run`, noted when it was offered), and how long it ran until its runner was last heard of (`heardAt`). The run
 * is over: its start is dropped, so that its time is counted once.
 */
export function noteLost(gov: Gov, attempt: AttemptRow, heardAt: number): void {
  const { run, lost } = payloadOf(attempt);
  if (!run) return;
  const event = gov.db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND kind='usage' AND seq>? ORDER BY seq DESC LIMIT 1").get(attempt.id, run.after) as { body: string } | undefined;
  const reported = event ? (JSON.parse(event.body) as AttemptUsage) : undefined;
  const metered = meteredOf(gov.db, attempt.id);
  const tokens = Math.max(0, reported ? tokensOf(reported) - run.tokens : 0, metered.tokens - run.meteredTokens);
  const microUsd = Math.max(0, reported ? reported.microUsd - run.microUsd : 0, metered.microUsd - run.meteredMicroUsd);
  const ms = run.startedAt === undefined ? 0 : Math.max(0, heardAt - run.startedAt);
  gov.db.prepare("UPDATE attempts SET payload_json=json_remove(json_set(payload_json, '$.lost', json(?)), '$.run.startedAt') WHERE id=?").run(JSON.stringify({ tokens: (lost?.tokens ?? 0) + tokens, microUsd: (lost?.microUsd ?? 0) + microUsd, ms: (lost?.ms ?? 0) + ms }), attempt.id);
}

const tokensOf = (usage: AttemptUsage): number => usage.inputTokens + usage.outputTokens + usage.cachedInputTokens;
const meteredOf = (db: Db, attemptId: string): { tokens: number; microUsd: number } =>
  (db.prepare("SELECT input_tokens + output_tokens + cached_input_tokens AS tokens, metered_micro_usd AS microUsd FROM usage WHERE attempt_id=?").get(attemptId) as { tokens: number; microUsd: number } | undefined) ?? { tokens: 0, microUsd: 0 };

/** Where a run that is being offered starts, for `noteLost`: a run that goes on with the same attempt counts on from its save point. */
export function runStart(db: Db, attempt: AttemptRow, resume: Resume | undefined): NonNullable<ReturnType<typeof payloadOf>["run"]> {
  const after = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM attempt_events WHERE attempt_id=?").get(attempt.id) as { seq: number }).seq;
  const metered = meteredOf(db, attempt.id);
  const from = resume?.from === attempt.id ? resume.usage : undefined;
  return { after, tokens: from ? tokensOf(from) : 0, microUsd: from?.microUsd ?? 0, meteredTokens: metered.tokens, meteredMicroUsd: metered.microUsd };
}

const SHOWN_CALLS = 60;
const SHOWN_OUTPUT = 8_000;

/** The workspace-tool calls of an attempt as a resumed run is told of them. A `read` call without an end is left out: it may simply be made again. */
function callsOf(db: Db, attemptId: string): ResumeCall[] {
  const ids = new Map<string, string>();
  for (const row of db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND kind='tool.call' ORDER BY seq").all(attemptId) as Array<{ body: string }>) {
    const event = JSON.parse(row.body) as { callId: string; engineCallId?: string };
    if (event.engineCallId) ids.set(`${attemptId}:${event.callId}`, event.engineCallId);
  }
  const rows = db.prepare("SELECT id, tool, effect, input_json, output_json, outcome FROM tool_calls WHERE attempt_id=? AND (outcome != 'pending' OR effect != 'read') ORDER BY rowid DESC LIMIT ?").all(attemptId, SHOWN_CALLS) as
    Array<{ id: string; tool: string; effect: string; input_json: string; output_json: string | null; outcome: ToolOutcome | "pending" }>;
  return rows.reverse().map((row) => {
    const output = json<JsonValue>(row.output_json);
    const state = stateOfCall(row.outcome, output);
    const text = JSON.stringify(output);
    return { ...(ids.has(row.id) ? { engineCallId: ids.get(row.id) as string } : {}), tool: row.tool, input: JSON.parse(row.input_json) as JsonValue, state, output: text.length > SHOWN_OUTPUT ? `${text.slice(0, SHOWN_OUTPUT)} [cut]` : output };
  });
}

/**
 * A call that was started and has no end, or whose end is recorded as not known, is `unknown`; one that still waits for a person did not
 * happen. One answered from the record was done, by an earlier run.
 */
export function stateOfCall(outcome: ToolOutcome | "pending", output: JsonValue | null): ResumeCall["state"] {
  const said = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { unknown?: unknown; replayed?: unknown }) : {};
  if (outcome === "pending" || (outcome === "failed" && said.unknown === true)) return "unknown";
  if (outcome === "rejected" && said.replayed !== undefined) return "succeeded";
  return outcome === "held" ? "rejected" : outcome;
}

/**
 * The attempt a work attempt goes on from: itself when it is offered again with a save point, else the newest earlier work attempt of the
 * same task, candidate and round that left anything. One that came to its end without a save point has newer work than any save point
 * before it, so nothing is resumed then: a session is never set on a tree it did not see.
 */
function source(db: Db, attempt: AttemptRow): { id: string; point: SavedProgress } | undefined {
  const own = payloadOf(attempt).savepoint;
  if (own) return { id: attempt.id, point: own };
  const earlier = db.prepare(`SELECT id, json_extract(payload_json, '$.savepoint') AS point FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND round=? AND id != ?
    AND (json_type(payload_json, '$.savepoint') IS NOT NULL OR json_type(payload_json, '$.stateCommits') IS NOT NULL) ORDER BY rowid DESC LIMIT 1`)
    .get(attempt.task_id, attempt.candidate, attempt.round, attempt.id) as { id: string; point: string | null } | undefined;
  return earlier?.point ? { id: earlier.id, point: JSON.parse(earlier.point) as SavedProgress } : undefined;
}

/**
 * What a work attempt is offered to go on from, and the stored bytes that names; nothing for another kind, or with no save point. Work handed
 * to another agent keeps its files and goes on from the record, never in the other agent's session; with another agent, or an engine none of
 * the agent's is, the record begins with the state of the whole goal.
 */
export function resumeOf(gov: Gov, task: TaskRow, attempt: AttemptRow): { resume: Resume; digests: Digest[] } | undefined {
  if (attempt.kind !== "work") return undefined;
  const found = source(gov.db, attempt);
  if (!found) return undefined;
  const handed = attemptOf(gov.db, found.id).agent !== attempt.agent;
  const { session, ...unspoken } = found.point;
  const point: SavedProgress = !handed && session ? { ...unspoken, session } : unspoken;
  const moved = handed || !(manifestOf(gov, task.snapshot_digest).agents[attempt.agent]?.engine ?? []).includes(point.engine);
  const goal = moved ? `${readGoalHandoff(gov, taskOf(gov.db, task.root_id))}\n\n## The work of this task\n` : "";
  const digests = [...(point.session ? [point.session.digest] : []), ...(point.outputs ? [point.outputs.digest] : [])];
  // A list that cannot be read any more is still named: the runner is refused it and says what it could not restore.
  if (point.outputs) try { digests.push(...savedFiles(gov, point.outputs.digest).map((file) => file.digest)); } catch (error) { if (!(error instanceof BrainError || error instanceof SyntaxError)) throw error; }
  return {
    digests,
    resume: {
      from: found.id, seq: point.seq, at: point.at, engine: point.engine, ...(point.engineVersion ? { engineVersion: point.engineVersion } : {}),
      ...(point.session ? { session: point.session } : {}), ...(point.outputs ? { outputs: point.outputs } : {}), usage: point.usage,
      handoff: `${goal}${readHandoff(gov, task, attempt, found.id, point)}`, calls: callsOf(gov.db, found.id),
    },
  };
}
