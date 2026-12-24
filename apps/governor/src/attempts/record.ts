import { type BlobRef, type Digest, type JobOffer, type JsonValue, MEGABYTE, type NamedBlob, type OfferToolCall, type Reconciled, type ToolOutcome } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { SKIPPED } from "../tasks/decide";
import { readGoalHandoff } from "../tasks/handoff";
import { acceptedOfGoal } from "../tasks/outcome";
import { redoneOf } from "../tasks/reconcile";
import { attemptOf, type AttemptRow, IS_DIRECTION, IS_DISCARDED, json, NOTE_FROM_BRAIN, taskOf, type TaskRow } from "../tasks/rows";
import { isSetUp, mayRevise } from "../tasks/setup";
import { NOBODY_DECIDED } from "../trust/approvals";

/** What the record says to an attempt (docs/architecture.md section 6, "Context"): the board, results, calls and findings its offer is made of. */

const MAX_SHOWN = 8_000;
const clip = (text: string, limit = MAX_SHOWN): string => (text.length > limit ? `${text.slice(0, limit)}\n[cut: ${text.length - limit} more characters]` : text);
/** What an answer of one of the engine's own tools weighs at most, in the file that holds a result under check whole. */
const NATIVE_KEPT = 64_000;

const blob = (db: Db, digest: Digest): BlobRef => ({ digest, bytes: (db.prepare("SELECT bytes FROM artifacts WHERE digest=?").get(digest) as { bytes: number }).bytes });
const KEPT = "SELECT l.name, l.digest, a.bytes FROM artifact_links l JOIN artifacts a ON a.digest=l.digest WHERE l.attempt_id=? AND l.kind='output' ORDER BY l.id";
/** The files an attempt kept as results. */
const keptBy = (db: Db, attemptId: string): NamedBlob[] => db.prepare(KEPT).all(attemptId) as NamedBlob[];

/** The last run of this work that came to its end, for the round that goes on from it: what it answered, and what it kept. */
export function runBefore(db: Db, attempt: AttemptRow): { result: string; kept: NamedBlob[] } | undefined {
  const earlier = db.prepare("SELECT id, result FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND id != ? AND state='succeeded' ORDER BY rowid DESC LIMIT 1").get(attempt.task_id, attempt.candidate, attempt.id) as { id: string; result: string | null } | undefined;
  return earlier && { result: earlier.result ?? "", kept: keptBy(db, earlier.id) };
}

/** How much of the files of the tasks it waits for an attempt is given, over all of them. */
const RESULT_FILES = 200;
const RESULT_FILE_BYTES = 64 * MEGABYTE;
/** The files each of these tasks, none of them dropped, was accepted with (a task that groups others: theirs, the newest of a name), as many as there is room for. */
function acceptedFiles(db: Db, taskIds: readonly string[]): Map<string, { files: NamedBlob[]; filesLeft?: number }> {
  let count = 0;
  let bytes = 0;
  return new Map(taskIds.map((id) => {
    const own = db.prepare("SELECT attempt_id AS id FROM checks WHERE task_id=? AND pass=1 AND attempt_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as { id: string } | undefined;
    const all = [...new Map((own ? [own.id] : acceptedOfGoal(db, id)).flatMap((attempt) => keptBy(db, attempt)).map((file) => [file.name, file])).values()];
    const files = all.filter((file) => {
      if (count >= RESULT_FILES || bytes + file.bytes > RESULT_FILE_BYTES) return false;
      count += 1;
      bytes += file.bytes;
      return true;
    });
    return [id, { files, ...(files.length < all.length ? { filesLeft: all.length - files.length } : {}) }];
  }));
}

/** The most calls of an attempt an offer reads, and the agent notes of a goal it lists: the newest. The record keeps them all. */
const CALLS_OFFERED = 200;
const AGENT_NOTES_READ = 1_000;
const NOTE_FIELDS = "n.id, n.author, n.text, n.created_at_ms AS at";
export type NoteRow = { id: number; author: string; text: string; at: number };

/**
 * The shared board of a goal as an offer reads it, along `notes_root`: what people said to it (every one), and of the other notes all of
 * Brain's and the newest of the agents, with how many agent notes there are beyond those, which are read only for the file that keeps them.
 */
export function boardOf(db: Db, rootId: string) {
  const root = { root: rootId };
  // Only a direction is ever set aside, so the other notes need no such look.
  const board = `FROM notes n WHERE n.root_id = @root AND NOT ${IS_DIRECTION}`;
  const byAgent = `lower(n.author) != '${NOTE_FROM_BRAIN.toLowerCase()}'`;
  const directions = db.prepare(`SELECT ${NOTE_FIELDS} FROM notes n WHERE n.root_id = @root AND ${IS_DIRECTION} AND NOT ${IS_DISCARDED} ORDER BY n.id`).all(root) as NoteRow[];
  const fromBrain = db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND NOT ${byAgent} ORDER BY n.id`).all(root) as NoteRow[];
  const fromAgents = (db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND ${byAgent} ORDER BY n.id DESC LIMIT ${AGENT_NOTES_READ}`).all(root) as NoteRow[]).reverse();
  const before = { ...root, from: fromAgents[0]?.id };
  const earlier = fromAgents.length < AGENT_NOTES_READ ? { count: 0, chars: 0 } : {
    ...db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(n.text)), 0) AS chars ${board} AND ${byAgent} AND n.id < @from`).get(before) as { count: number; chars: number },
    read: () => db.prepare(`SELECT ${NOTE_FIELDS} ${board} AND ${byAgent} AND n.id < @from ORDER BY n.id`).all(before) as NoteRow[],
  };
  const notes = [...fromBrain.map((note) => ({ ...note, byAgent: false })), ...fromAgents.map((note) => ({ ...note, byAgent: true }))]
    .sort((a, b) => a.id - b.id).map(({ author, text, at, byAgent: agents }) => ({ author, text, at, byAgent: agents }));
  return { directions, notes, earlier };
}

/** The latest calls an attempt made, in order: workspace and Brain-run tools from the record, the engine's own from its events. */
function callsOf(db: Db, attemptId: string): OfferToolCall[] {
  const calls: Array<OfferToolCall & { at: number }> = (db.prepare("SELECT tool, effect, input_json, output_json, outcome, created_at_ms AS at FROM tool_calls WHERE attempt_id=? AND outcome != 'pending' ORDER BY rowid DESC LIMIT ?").all(attemptId, CALLS_OFFERED) as
    Array<{ tool: string; effect: OfferToolCall["effect"]; input_json: string; output_json: string | null; outcome: ToolOutcome; at: number }>)
    .reverse().map((row) => ({ tool: row.tool, effect: row.effect, input: JSON.parse(row.input_json) as JsonValue, output: json<JsonValue>(row.output_json), outcome: row.outcome, at: row.at }));
  const native = new Map<string, { name: string; input: JsonValue; at: number }>();
  // Twice as many events and a half more: a call and its result are two, and some are cut off before theirs.
  const events = db.prepare("SELECT at_ms AS at, body_json AS body FROM attempt_events WHERE attempt_id=? AND kind IN ('native.call','native.result') ORDER BY seq DESC LIMIT ?").all(attemptId, CALLS_OFFERED * 3) as Array<{ at: number; body: string }>;
  for (const event of events.reverse()) {
    const body = JSON.parse(event.body) as { kind: string; callId: string; name?: string; input?: JsonValue; ok?: boolean; output?: string };
    if (body.kind === "native.call") native.set(body.callId, { name: body.name ?? "", input: body.input ?? null, at: event.at });
    const call = native.get(body.callId);
    if (body.kind === "native.result" && call) calls.push({ tool: call.name, effect: "read", input: call.input, output: clip(body.output ?? "", NATIVE_KEPT), outcome: body.ok ? "succeeded" : "failed", at: call.at });
  }
  return calls.sort((a, b) => a.at - b.at).slice(-CALLS_OFFERED).map(({ at: _at, ...call }) => call);
}

/**
 * What happened before on this task, for the agent that works on it next: the findings of failed checks, why a change of the plan had it done
 * again, and what became of the calls an earlier attempt left for a person or left unknown.
 */
export function findingsOf(db: Db, task: TaskRow): string[] {
  const checks = (db.prepare(`SELECT c.round, c.by_kind, c.by_id, c.findings, u.name FROM checks c LEFT JOIN "user" u ON u.id = c.by_id AND c.by_kind='person' WHERE c.task_id=? AND c.pass=0 ORDER BY c.id`).all(task.id) as
    Array<{ round: number; by_kind: string; by_id: string; findings: string; name: string | null }>).map((row) => ({ round: row.round, said: `check by ${row.by_kind === "person" ? (row.name ?? "a person") : row.by_id}: ${row.findings || "not accepted"}` }));
  // A change of the plan starts a round, so it stands before the checks of that round.
  const earlier = [...redoneOf(db, task.id).map((change) => ({ round: change.round, said: change.words })), ...checks].sort((a, b) => a.round - b.round)
    .map((entry) => `Round ${entry.round}, ${entry.said}`);
  const calls = (db.prepare(`SELECT c.tool, c.input_json, c.output_json, c.outcome, p.state, p.reason, a.state AS attempt FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id LEFT JOIN approvals p ON p.id = c.approval_id
    WHERE c.task_id=? AND c.effect != 'read' AND ((a.state='held' AND p.state != 'pending') OR json_extract(c.output_json, '$.unknown')=1 OR json_extract(c.output_json, '$.lapsed')=1 OR json_type(c.output_json, '$.reconciled') IS NOT NULL) ORDER BY c.rowid`).all(task.id) as
    Array<{ tool: string; input_json: string; output_json: string | null; outcome: string; state: string | null; reason: string | null; attempt: string }>).map((row) => {
    const call = `Your earlier call to ${row.tool} with ${clip(row.input_json)}`;
    const output = json<{ unknown?: boolean; lapsed?: boolean; reconciled?: Reconciled; result?: JsonValue; error?: string }>(row.output_json);
    // The engine's own session may still say that the call is held and not to repeat it: this is newer.
    if (output?.lapsed === true) return `${call} was approved, but the run that asked for it ended before it was made: it did not happen. Ask for it again if the work still needs it.`;
    if (output?.unknown === true) return `${call} may or may not have happened: it is not known. Do not repeat it. Say in your answer that its outcome is unknown.`;
    if (output?.reconciled) {
      const by = output.reconciled.by === "person" ? (output.reconciled.name ?? "a person") : output.reconciled.by === "check" ? "its check" : "Brain";
      return output.reconciled.happened ? `${call} was cut off, and ${by} found that it happened. Do not make it again.${output.result === undefined ? "" : ` What it left: ${clip(JSON.stringify(output.result))}`}${output.reconciled.findings ? ` ${output.reconciled.findings}` : ""}`
        : `${call} was cut off, and ${by} found that it did not happen. It is safe to ask for it again.${output.reconciled.findings ? ` ${output.reconciled.findings}` : ""}`;
    }
    if (row.state === "approved") return row.outcome === "succeeded" ? `${call} was approved after you stopped, and it ran. Its answer: ${clip(row.output_json ?? "null")}` : `${call} was approved after you stopped, but it did not succeed: ${clip(row.output_json ?? "no answer")}${row.tool === "workspace.fix" && /workspace changed after/u.test(row.output_json ?? "") ? ". The files you read are now the current ones: read them again and call workspace.fix again with the change made on them, without asking anyone" : ""}`;
    // A person who asks for changes of a set-up's proposal gives a reason, and the agent proposes it again, changed.
    if (row.tool === "workspace.fix" && row.state === "rejected" && isSetUp(db, task) && mayRevise(db, task.id, row.reason)) return `${call} did not happen: a person asks for changes: ${row.reason ?? ""}\nRevise your proposal to answer that, and call workspace.fix again with the whole new content of every file; nothing of the earlier change was made.`;
    if (row.state === "rejected") return `${call} did not happen (a person declined it): ${clip(row.output_json ?? "")}. Do not repeat it.`;
    if (row.reason === NOBODY_DECIDED) return `${call} did not happen (nobody decided in time): ${clip(row.output_json ?? "")}. Do not repeat it.`;
    // Brain withdrew the question itself, as a change of the plan does: nobody said no.
    return `${call} did not happen, and nobody declined it: ${row.reason ?? "the question was withdrawn"}. Ask for it again if the work still needs it.`;
  });
  // A plan the Governor refused: the planner that makes the plan again is told why.
  const refused = (db.prepare("SELECT payload_json AS payload FROM attempts WHERE task_id=? AND kind='plan' ORDER BY rowid").all(task.id) as Array<{ payload: string }>)
    .flatMap((row) => { const problem = (JSON.parse(row.payload) as { refused?: string }).refused; return problem ? [`Your earlier plan was refused: ${problem}. Make a plan that deals with it.`] : []; });
  return [...refused, ...earlier, ...calls];
}

/**
 * What an agent that takes a task over with nothing saved to go on from is told: whose it was, and the state of the goal. Only until it has
 * run once: from then on it goes on from its own work.
 */
export function handedTo(gov: Gov, task: TaskRow, attempt: AttemptRow): { from: string; text: string } | undefined {
  if (attempt.kind !== "work") return undefined;
  const last = gov.db.prepare("SELECT json_extract(payload_json, '$.from') AS sender, json_extract(payload_json, '$.to') AS taker FROM events WHERE subject=? AND type='task.handed_over' ORDER BY seq DESC LIMIT 1").get(`task:${task.id}`) as { sender: string; taker: string } | undefined;
  if (last?.taker !== attempt.agent || gov.db.prepare("SELECT 1 FROM attempts WHERE task_id=? AND kind='work' AND agent=? AND id != ? AND started_at_ms IS NOT NULL LIMIT 1").get(task.id, attempt.agent, attempt.id)) return undefined;
  return { from: last.sender, text: readGoalHandoff(gov, taskOf(gov.db, task.root_id)) };
}

/**
 * What the tasks an attempt waits for came to. A `for_each` step is given as its copies, not as the list that groups them; a follow-up plan
 * is given what the goal's tasks came to. `withFiles`: for an agent that reads files, with those they were accepted with.
 */
export function resultsFor(db: Db, task: TaskRow, followUp: boolean, withFiles: boolean): Array<JobOffer["context"]["results"][number]> {
  const waitedFor = (db.prepare(`SELECT t.id, t.title, t.result, t.output_json FROM tasks t WHERE t.for_each IS NULL AND (t.id IN (SELECT waits_for FROM task_deps WHERE task_id=?)
    OR t.parent_id IN (SELECT d.waits_for FROM task_deps d JOIN tasks g ON g.id = d.waits_for WHERE d.task_id=? AND g.for_each IS NOT NULL) OR (? AND t.parent_id=? AND t.state='done')) ORDER BY t.rowid`).all(task.id, task.id, followUp ? 1 : 0, task.id) as
    Array<{ id: string; title: string; result: string | null; output_json: string | null }>)
    .map((row) => ({ taskId: row.id, title: row.title, result: row.result ?? "", ...(row.output_json !== null ? { output: JSON.parse(row.output_json) as JsonValue } : {}) }));
  if (!withFiles) return waitedFor;
  const files = acceptedFiles(db, waitedFor.filter((row) => row.result !== SKIPPED).map((row) => row.taskId));
  return waitedFor.map((row) => { const found = files.get(row.taskId); return found && found.files.length + (found.filesLeft ?? 0) > 0 ? { ...row, ...found } : row; });
}

/** What people answered to the questions of this task. */
export const answersOf = (db: Db, taskId: string): Array<{ question: string; answer: string; by: string; at: number }> =>
  (db.prepare("SELECT input_json, output_json FROM tool_calls WHERE task_id=? AND tool='task.ask' AND json_extract(output_json, '$.status')='answered' ORDER BY rowid").all(taskId) as Array<{ input_json: string; output_json: string }>).map((row) => {
    const { answer, by, at } = JSON.parse(row.output_json) as { answer: string; by: string; at: number };
    return { question: (JSON.parse(row.input_json) as { question: string }).question, answer, by, at };
  });

/** The work a check judges, attempt by attempt. A check of a whole goal (`whole`) reads many results: each is given its share of the calls. */
export function reviewOf(db: Db, attemptIds: readonly string[], whole: boolean): NonNullable<JobOffer["context"]["review"]> {
  const share = whole ? -Math.max(5, Math.floor(120 / (attemptIds.length || 1))) : 0;
  return attemptIds.map((id) => {
    const reviewed = attemptOf(db, id);
    return {
      attemptId: id, agent: reviewed.agent, result: reviewed.result ?? "", ...(reviewed.output_json !== null ? { output: JSON.parse(reviewed.output_json) as JsonValue } : {}),
      toolCalls: callsOf(db, id).slice(share), ...(reviewed.working_copy !== null ? { diff: blob(db, reviewed.working_copy) } : {}),
      files: keptBy(db, id),
    };
  });
}
