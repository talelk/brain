import { isEmptyOutcome, keptAs, type CriterionState, type CriterionVerdict, type Digest, type JsonValue, type Outcome, type TaskOutcome, type VerificationRow } from "@brain/contracts";
import type { Db } from "../db";
import { readVerdict } from "./decide";
import { json, payloadOf, type AttemptRow, type TaskRow } from "./store";

/**
 * The outcome of a goal (docs/model.md, "What done means"): what must be true when it is done. It is part of the task and has no column: the
 * latest `task.outcome` event of the goal says it. The attempts that check a goal as a whole carry the criteria they were asked about.
 */

/** The agent that checks a goal as a whole. */
export const GOAL_CHECKER = "checker";
export function outcomeOfGoal(db: Db, rootId: string): Outcome | null {
  const row = db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.outcome' ORDER BY seq DESC LIMIT 1").get(`task:${rootId}`) as { payload: string } | undefined;
  if (!row) return null;
  const { acceptance, constraints, deliverables } = JSON.parse(row.payload) as Outcome;
  const outcome: Outcome = { acceptance, constraints, deliverables };
  return isEmptyOutcome(outcome) ? null : outcome;
}

/** The attempt whose result each finished task under a goal was accepted with, in the order the tasks were made. */
export const acceptedOfGoal = (db: Db, rootId: string): string[] =>
  (db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
    SELECT c.attempt_id AS id FROM tasks t JOIN checks c ON c.id = (SELECT x.id FROM checks x WHERE x.task_id = t.id AND x.pass = 1 AND x.attempt_id IS NOT NULL ORDER BY x.id DESC LIMIT 1)
    WHERE t.id IN (SELECT id FROM tree) AND t.id != ? AND t.state = 'done' AND t.result IS NOT 'skipped' ORDER BY t.rowid`).all(rootId, rootId) as Array<{ id: string }>).map((row) => row.id);

type Kept = NonNullable<TaskOutcome["deliverables"][number]["file"]>;
/** Each deliverable with the file of these attempts that is it, the newest where two kept the same name. */
export function deliverablesOf(db: Db, outcome: Outcome, attemptIds: readonly string[]): TaskOutcome["deliverables"] {
  const files = db.prepare("SELECT l.name, l.digest, l.media_type AS mediaType, a.bytes, l.attempt_id AS attemptId FROM artifact_links l JOIN artifacts a ON a.digest = l.digest WHERE l.attempt_id IN (SELECT value FROM json_each(?)) AND l.kind = 'output' ORDER BY l.id DESC")
    .all(JSON.stringify(attemptIds)) as Array<Kept & { digest: Digest }>;
  return outcome.deliverables.map((path) => {
    const name = keptAs(path, files.map((file) => file.name));
    return { path, file: files.find((file) => file.name === name) ?? null };
  });
}
export const deliverableRows = (deliverables: TaskOutcome["deliverables"]): VerificationRow[] => deliverables.map((entry) => ({ kind: "file", name: entry.path, pass: entry.file !== null }));

/**
 * What the checks Brain made by code verified, oldest first, of a task and everything under it: the rows each `task.checked` event keeps, with
 * the end of what each printed, which the attempt that ran it holds. `only` names the checks wanted; `latest` asks for the newest of each task.
 */
export function verificationsOf(db: Db, taskId: string, only?: readonly number[] | "latest"): ReadonlyArray<{ readonly checkId: number; readonly taskId: string; readonly rows: readonly VerificationRow[] }> {
  const wanted = Array.isArray(only) ? " AND json_extract(e.payload_json, '$.checkId') IN (SELECT value FROM json_each(@only))" : "";
  const from = `FROM events e WHERE e.subject IN (SELECT 'task:' || id FROM tree) AND e.type = 'task.checked' AND json_type(e.payload_json, '$.verification') IS NOT NULL${wanted}`;
  const events = db.prepare(`WITH RECURSIVE tree(id) AS (SELECT @task UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
    SELECT e.subject, e.payload_json AS payload ${from}${only === "latest" ? ` AND e.seq IN (SELECT MAX(e.seq) ${from} GROUP BY e.subject)` : ""} ORDER BY e.seq`)
    .all({ task: taskId, ...(Array.isArray(only) ? { only: JSON.stringify(only) } : {}) }) as Array<{ subject: string; payload: string }>;
  return events.map(({ subject, payload }) => {
    const { checkId, verification, verifyAttempt } = JSON.parse(payload) as { checkId: number; verification: VerificationRow[]; verifyAttempt?: string };
    const ran = verifyAttempt === undefined ? undefined : db.prepare("SELECT output_json AS output FROM attempts WHERE id=?").get(verifyAttempt) as { output: string | null } | undefined;
    const printed = (json<{ verification?: VerificationRow[] }>(ran?.output ?? null)?.verification ?? []);
    // The runner's rows are those of what it ran, which follow the files the Governor looked up itself.
    let at = 0;
    return { checkId, taskId: subject.slice("task:".length), rows: verification.map((row) => { if (row.kind === "file") return row; const tail = printed[at++]?.tail; return typeof tail === "string" ? { ...row, tail } : row; }) };
  });
}

/** The latest check of a task's round. */
export const lastCheck = (db: Db, taskId: string, round: number): { id: number; by_kind: "agent" | "person"; pass: number } | undefined =>
  db.prepare("SELECT id, by_kind, pass FROM checks WHERE task_id=? AND round=? ORDER BY id DESC LIMIT 1").get(taskId, round) as { id: number; by_kind: "agent" | "person"; pass: number } | undefined;

/** What the latest check of a goal that gave an answer said of each criterion it was asked about, by the criterion's words. */
function judgedOf(db: Db, rootId: string): { criteria: ReadonlyMap<string, CriterionVerdict>; uncertainty: readonly string[] } {
  const attempt = db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind='check' AND state='succeeded' AND json_type(payload_json, '$.goal') IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(rootId) as AttemptRow | undefined;
  const verdict = attempt ? readVerdict(attempt.result ?? "", json<JsonValue>(attempt.output_json)) : undefined;
  const asked = attempt ? (payloadOf(attempt).goal?.criteria ?? []) : [];
  const criteria = new Map<string, CriterionVerdict>();
  for (const criterion of asked) {
    const found = verdict?.criteria?.find((one) => one.id === criterion.id);
    criteria.set(criterion.text, found ?? { id: criterion.id, status: "unknown", evidence: "" });
  }
  return { criteria, uncertainty: verdict?.uncertainty ?? [] };
}

/**
 * A goal's outcome as it is shown: each criterion with what was found of it (`waived` where a person accepted the goal although it was not
 * shown to hold), each deliverable with its file.
 */
export function outcomeView(db: Db, root: Pick<TaskRow, "id" | "round">): TaskOutcome | null {
  const outcome = outcomeOfGoal(db, root.id);
  if (!outcome) return null;
  const judged = judgedOf(db, root.id);
  const last = lastCheck(db, root.id, root.round);
  const accepted = last?.by_kind === "person" && last.pass === 1;
  const waiver = db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.waived' ORDER BY seq DESC LIMIT 1").get(`task:${root.id}`) as { payload: string } | undefined;
  const waived = waiver ? (JSON.parse(waiver.payload) as { checkId: number; criteria: readonly string[] }) : undefined;
  const isWaived = accepted && waived?.checkId === last.id;
  const state = (text: string): CriterionState => {
    if (isWaived && waived.criteria.includes(text)) return "waived";
    const found = judged.criteria.get(text)?.status;
    // A person who accepts a goal nobody judged has judged it.
    return accepted && !isWaived && found !== "na" ? "met" : (found ?? "unchecked");
  };
  return {
    acceptance: outcome.acceptance.map((criterion) => ({ ...criterion, state: state(criterion.text), evidence: judged.criteria.get(criterion.text)?.evidence ?? "" })),
    constraints: outcome.constraints,
    deliverables: deliverablesOf(db, outcome, acceptedOfGoal(db, root.id)),
    uncertainty: judged.uncertainty,
    waived: isWaived,
  };
}
