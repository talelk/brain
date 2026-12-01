import { createHash } from "node:crypto";
import type { AttemptRoute, RouteMeasures } from "@brain/contracts";
import type { Db } from "../db";
import { COST, REAL_WORK } from "../sql";

/**
 * What has worked, at what cost (docs/model.md, "Choosing a model by results"): how each agent's tasks came out with each model, read from
 * the attempts, usage and checks of the last 90 days, and the choice that follows from it. The reading worker loads this file too, so it
 * imports nothing of the Governor but its SQL.
 */
export const STATS_DAYS = 90;
/** The most tasks of one agent one reading looks at, the newest: what it costs does not grow with the history. */
const STATS_TASKS = 1000;
const DAY_MS = 86_400_000;

/** One task as one model of one agent worked on it. */
export interface Run {
  /** The model that answered these runs of the task, and the engine of the latest of them. */
  readonly model: string;
  readonly engine: string | null;
  /** The kind of work: a Play's step, or the same words; empty for none. */
  readonly kind: string;
  /** Whether this model ran the task first: what is said of an agent's work as a whole counts each task once, by these. */
  readonly first: boolean;
  /** Whether the task ended done with a result of these runs. */
  readonly done: boolean;
  /**
   * Whether its result was accepted at the first check and no person sent a result of its own back; false too where a run of its own failed
   * for something other than the infrastructure and none of its results was checked then; null when nothing said.
   */
  readonly accepted: boolean | null;
  /** Done, with a latest check that passed and was not waived. */
  readonly verified: boolean;
  /** What its runs cost and how long they ran; the checks and judgements of the task count for the model whose result it ended with. */
  readonly microUsd: number;
  readonly activeMs: number;
  /** Whether a person was asked or stepped in. */
  readonly asked: boolean;
  /** Its results a check sent back and its runs that failed for something other than the infrastructure. */
  readonly failures: number;
}

/** The kind of a task's work: the Play and its step, else the goal's words (`kind_key`) and the step; empty for a goal with neither. */
export const kindOf = (root: { readonly play: string | null; readonly kind_key: string | null }, stepId: string | null): string => {
  const goal = root.play === null ? root.kind_key : `play:${root.play}`;
  return goal === null ? "" : `${goal}/${stepId ?? ""}`;
};

/**
 * The tasks an agent's work was begun on, the newest days first, walked along `usage_agent` from today back and read no further than the
 * tasks that are looked at, so that the cost does not grow with the history.
 */
const BEGUN = `SELECT u.task_id AS task FROM usage u INDEXED BY usage_agent CROSS JOIN attempts a ON a.id = u.attempt_id
  WHERE u.workspace_id = ? AND u.agent = ? AND u.day >= ? AND a.kind = 'work' AND a.started_at_ms IS NOT NULL ORDER BY u.day DESC`;
/** Of those tasks, the ones that ended. Replays are no work of anyone's. */
const ENDED = `SELECT t.id, t.state, t.step_id AS stepId, r.play, r.kind_key AS kindKey,
    EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || t.id AND e.type = 'task.waived') AS waived,
    EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || t.id AND e.type IN ('task.edited','task.handed_over','task.waived')) AS stepped
  FROM json_each(?) j CROSS JOIN tasks t ON t.id = j.value CROSS JOIN tasks r ON r.id = t.root_id WHERE t.state IN ('done', 'failed') AND ${REAL_WORK("t.created_by")}`;
const ATTEMPTS = `SELECT a.id, a.task_id AS task, a.kind, a.agent, a.state, a.engine, u.model, COALESCE(${COST}, 0) AS micro,
    CASE WHEN a.started_at_ms IS NOT NULL AND a.finished_at_ms IS NOT NULL THEN a.finished_at_ms - a.started_at_ms ELSE 0 END AS ms, a.started_at_ms IS NOT NULL AS started,
    a.state = 'failed' AND COALESCE(json_extract(a.failure_json, '$.infrastructure'), 0) AS lost
  FROM json_each(?) j CROSS JOIN attempts a ON a.task_id = j.value LEFT JOIN usage u ON u.attempt_id = a.id ORDER BY a.rowid`;
const CHECKS = "SELECT c.task_id AS task, c.round, c.by_kind AS byKind, c.attempt_id AS attempt, c.pass FROM json_each(?) j CROSS JOIN checks c ON c.task_id = j.value ORDER BY c.id";
/** The runs that asked a person: an approval no standing one covered, or a question. */
const ASKING = `SELECT p.attempt_id AS attempt FROM json_each(@tasks) j CROSS JOIN approvals p ON p.task_id = j.value WHERE p.standing = 0
  UNION SELECT q.attempt_id FROM json_each(@tasks) j CROSS JOIN tool_calls q ON q.task_id = j.value WHERE q.tool = 'task.ask'`;

interface Ended { readonly id: string; readonly state: string; readonly stepId: string | null; readonly play: string | null; readonly kindKey: string | null; readonly waived: number; readonly stepped: number }
interface Tried { readonly id: string; readonly task: string; readonly kind: string; readonly agent: string; readonly state: string; readonly engine: string | null; readonly model: string | null; readonly micro: number; readonly ms: number; readonly started: number; readonly lost: number }
interface Checked { readonly task: string; readonly round: number; readonly byKind: string; readonly attempt: string | null; readonly pass: number }

const byTask = <T extends { readonly task: string }>(rows: readonly T[]): Map<string, T[]> => {
  const all = new Map<string, T[]>();
  for (const row of rows) (all.get(row.task) ?? all.set(row.task, []).get(row.task)!).push(row);
  return all;
};
const sum = <T>(rows: readonly T[], of: (row: T) => number): number => rows.reduce((total, row) => total + of(row), 0);

/** What each model of an agent made of one task that ended: each is judged on its own runs alone. */
function runsOfTask(task: Ended, attempts: readonly Tried[], checks: readonly Checked[], asking: ReadonlySet<string>, agent: string): Run[] {
  const work = attempts.filter((one) => one.kind === "work");
  const others = attempts.filter((one) => one.kind !== "work");
  const workIds = new Set(work.map((one) => one.id));
  /** The run whose result the task came to: the one the latest check looked at, else the latest that gave one. */
  const producer = checks.findLast((check) => check.attempt !== null && workIds.has(check.attempt))?.attempt ?? (work.findLast((one) => one.state === "succeeded") ?? work.at(-1))?.id;
  const mine = work.filter((one) => one.agent === agent && one.started === 1 && one.model !== null);
  return [...new Set(mine.filter((one) => one.lost === 0).map((one) => one.model!))].map((model, place) => {
    const own = mine.filter((one) => one.model === model);
    const ids = new Set(own.map((one) => one.id));
    const judged = checks.filter((check) => check.attempt !== null && ids.has(check.attempt));
    // Checks of work nothing had sent back before: a change of the plan starts a round without anyone judging the one before it.
    const first = judged.filter((check) => !checks.some((earlier) => earlier.pass === 0 && earlier.round < check.round));
    const sentBack = judged.some((check) => check.byKind === "person" && check.pass === 0);
    const failed = own.filter((one) => one.state === "failed" && one.lost === 0).length;
    const produced = producer !== undefined && ids.has(producer);
    const done = produced && task.state === "done";
    const spent = produced ? [...own, ...others] : own;
    return {
      model, engine: own.findLast((one) => one.lost === 0)!.engine, kind: kindOf({ play: task.play, kind_key: task.kindKey }, task.stepId), first: place === 0, done,
      accepted: first.length > 0 ? !sentBack && first.every((check) => check.pass === 1) : sentBack || failed > 0 ? false : null,
      verified: done && checks.at(-1)?.pass === 1 && task.waived === 0,
      microUsd: sum(spent, (one) => one.micro), activeMs: sum(spent, (one) => one.ms),
      asked: task.stepped === 1 || judged.some((check) => check.byKind === "person") || own.some((one) => asking.has(one.id)),
      failures: failed + judged.filter((check) => check.pass === 0).length,
    };
  });
}

export function runsOf(db: Db, workspaceId: string, agent: string, nowMs: number): Run[] {
  const day = new Date(nowMs - STATS_DAYS * DAY_MS).toISOString().slice(0, 10);
  const begun = new Set<string>();
  for (const row of db.prepare(BEGUN).iterate(workspaceId, agent, day) as Iterable<{ task: string }>) {
    begun.add(row.task);
    if (begun.size >= STATS_TASKS) break;
  }
  if (begun.size === 0) return [];
  const ended = db.prepare(ENDED).all(JSON.stringify([...begun])) as Ended[];
  const ids = JSON.stringify(ended.map((task) => task.id));
  const attempts = byTask(db.prepare(ATTEMPTS).all(ids) as Tried[]);
  const checks = byTask(db.prepare(CHECKS).all(ids) as Checked[]);
  const asking = new Set((db.prepare(ASKING).all({ tasks: ids }) as Array<{ attempt: string }>).map((row) => row.attempt));
  const order = new Map([...begun].map((id, at) => [id, at]));
  return ended.sort((a, b) => order.get(a.id)! - order.get(b.id)!).flatMap((task) => runsOfTask(task, attempts.get(task.id) ?? [], checks.get(task.id) ?? [], asking, agent));
}

/** The value at place ceil(n / 2) of the sorted values; null for none. */
export const median = (values: readonly number[]): number | null => (values.length === 0 ? null : [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1]!);
const rate = (part: number, of: number): number | null => (of === 0 ? null : part / of);

/** The measures of some runs (docs/model.md): quality, reliability, cost, time, how often a person stepped in, recovery and repeated failure. */
export function measuresOf(runs: readonly Run[]): RouteMeasures {
  const judged = runs.filter((run) => run.accepted !== null);
  const accepted = judged.filter((run) => run.accepted === true).length;
  const verified = runs.filter((run) => run.verified);
  const failed = runs.filter((run) => run.failures > 0);
  const priced = verified.filter((run) => run.microUsd > 0);
  return {
    tasks: runs.length, samples: judged.length, accepted, acceptance: rate(accepted, judged.length), verified: rate(verified.length, runs.length),
    // Work with no price says nothing of cost: a median over it would call an unpriced model free.
    medianMicroUsd: priced.length * 2 > verified.length ? median(priced.map((run) => run.microUsd)) : null,
    medianActiveMs: median(verified.map((run) => run.activeMs)), asked: rate(runs.filter((run) => run.asked).length, runs.length),
    recovered: rate(failed.filter((run) => run.done).length, failed.length), failedAgain: rate(runs.filter((run) => run.failures > 1).length, runs.length),
  };
}

/** Whether a task is one of the tenth that tries the least tried model: said by its id, so asking again answers the same. */
export const explores = (taskId: string): boolean => createHash("sha256").update(taskId).digest().readUInt32BE(0) % 10 === 0;

export interface Choosing {
  /** The models that may be chosen, cheapest first as the agent's file lists them; the last is the trusted one. */
  readonly candidates: readonly string[];
  readonly runs: readonly Run[];
  /** The task's kind of work: its own figures are used for a model that has enough of them. */
  readonly kind: string;
  readonly minSamples: number;
  readonly minAcceptance: number;
  /** A later round, or a try after one that failed: the trusted model does it. */
  readonly escalate: boolean;
  /** This task tries the least tried candidate. */
  readonly explore: boolean;
}

/** Chooses a model by what has worked (docs/model.md, "Choosing a model by results"). The same inputs choose the same. */
export function chooseModel(input: Choosing): AttemptRoute {
  const trusted = input.candidates.at(-1)!;
  const figures = input.candidates.map((model) => {
    const all = input.runs.filter((run) => run.model === model);
    const alike = all.filter((run) => input.kind !== "" && run.kind === input.kind);
    const similar = measuresOf(alike).samples >= input.minSamples;
    return { model, similar, measures: measuresOf(similar ? alike : all), tried: measuresOf(all).samples };
  });
  const said = (model: string, why: AttemptRoute["why"], more: Partial<AttemptRoute> = {}): AttemptRoute => {
    const { measures, similar } = figures.find((one) => one.model === model)!;
    return { model, why, trusted, samples: measures.samples, accepted: measures.accepted, acceptance: measures.acceptance, medianMicroUsd: measures.medianMicroUsd, similar, ...more };
  };
  if (input.candidates.length === 1) return said(trusted, "only");
  if (input.escalate) return said(trusted, "escalated");
  if (input.explore) return said([...figures].sort((a, b) => a.tried - b.tried)[0]!.model, "exploring");
  const proven = figures.filter((one) => one.measures.samples >= input.minSamples && (one.measures.acceptance ?? 0) >= input.minAcceptance);
  if (proven.length === 0) return said(trusted, "unproven");
  // Cheapest by what the work cost; where any of them has no price, the file's order says which is cheapest.
  const priced = proven.every((one) => one.measures.medianMicroUsd !== null);
  const cheapest = priced ? [...proven].sort((a, b) => a.measures.medianMicroUsd! - b.measures.medianMicroUsd!)[0]! : proven[0]!;
  return said(cheapest.model, "proven", priced || proven.length === 1 ? {} : { unpriced: true });
}
