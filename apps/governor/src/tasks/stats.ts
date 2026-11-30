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

/** One task as one agent worked on it. */
export interface Run {
  /** The model that answered its first run that was not lost to the infrastructure, and that run's engine. */
  readonly model: string;
  readonly engine: string | null;
  /** The kind of work: a Play's step, or the same words; empty for none. */
  readonly kind: string;
  readonly done: boolean;
  /** Whether it was accepted at its first check, and no person sent it back later; null when nothing said. */
  readonly accepted: boolean | null;
  /** Done, with a latest check that passed and was not waived. */
  readonly verified: boolean;
  /** What all its runs cost, checks included, and how long they ran. */
  readonly microUsd: number;
  readonly activeMs: number;
  /** Whether a person was asked or stepped in. */
  readonly asked: boolean;
  /** Checks that failed and runs that failed for something other than the infrastructure. */
  readonly failures: number;
}

interface Row {
  readonly model: string; readonly engine: string | null; readonly state: string; readonly play: string | null; readonly kindKey: string | null; readonly stepId: string | null;
  readonly firstPass: number | null; readonly rejected: number; readonly lastPass: number | null; readonly waived: number; readonly micro: number; readonly activeMs: number; readonly asked: number; readonly failures: number;
}

/** The kind of a task's work: the Play and its step, else the goal's words (`kind_key`) and the step; empty for a goal with neither. */
export const kindOf = (root: { readonly play: string | null; readonly kind_key: string | null }, stepId: string | null): string => {
  const goal = root.play === null ? root.kind_key : `play:${root.play}`;
  return goal === null ? "" : `${goal}/${stepId ?? ""}`;
};

/** A run that was lost to the infrastructure says nothing of the model that was to answer it. */
const NOT_LOST = "NOT (a.state = 'failed' AND COALESCE(json_extract(a.failure_json, '$.infrastructure'), 0))";

/** What came of an agent's tasks that ended, the newest first, read along `usage_agent`. Replays are no work of anyone's. */
const RUNS = `WITH newest AS (
    SELECT u.task_id AS task, MAX(a.rowid) AS last, MIN(CASE WHEN ${NOT_LOST} THEN a.rowid END) AS first
    FROM usage u INDEXED BY usage_agent CROSS JOIN attempts a ON a.id = u.attempt_id
    WHERE u.workspace_id = @workspace AND u.agent = @agent AND u.day >= @day AND a.kind = 'work' AND a.started_at_ms IS NOT NULL
    GROUP BY u.task_id ORDER BY last DESC LIMIT ${STATS_TASKS})
  SELECT f.model, a.engine, t.state, r.play, r.kind_key AS kindKey, t.step_id AS stepId,
    (SELECT c.pass FROM checks c WHERE c.task_id = t.id AND c.round = 1 ORDER BY c.id LIMIT 1) AS firstPass,
    EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.by_kind = 'person' AND c.pass = 0) AS rejected,
    (SELECT c.pass FROM checks c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS lastPass,
    EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || t.id AND e.type = 'task.waived') AS waived,
    (SELECT COALESCE(SUM(${COST}), 0) FROM usage u WHERE u.task_id = t.id) AS micro,
    (SELECT COALESCE(SUM(x.finished_at_ms - x.started_at_ms), 0) FROM attempts x WHERE x.task_id = t.id AND x.started_at_ms IS NOT NULL AND x.finished_at_ms IS NOT NULL) AS activeMs,
    (EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.by_kind = 'person') OR EXISTS (SELECT 1 FROM approvals p WHERE p.task_id = t.id AND p.standing = 0)
      OR EXISTS (SELECT 1 FROM tool_calls q WHERE q.task_id = t.id AND q.tool = 'task.ask') OR EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || t.id AND e.type IN ('task.edited','task.handed_over','task.waived'))) AS asked,
    (SELECT COUNT(*) FROM checks c WHERE c.task_id = t.id AND c.pass = 0)
      + (SELECT COUNT(*) FROM attempts x WHERE x.task_id = t.id AND x.state = 'failed' AND NOT COALESCE(json_extract(x.failure_json, '$.infrastructure'), 0)) AS failures
  FROM newest n CROSS JOIN attempts a ON a.rowid = n.first CROSS JOIN usage f ON f.attempt_id = a.id CROSS JOIN tasks t ON t.id = n.task CROSS JOIN tasks r ON r.id = t.root_id
  WHERE f.model IS NOT NULL AND t.state IN ('done', 'failed') AND ${REAL_WORK("t.created_by")}`;

const runOf = (row: Row): Run => {
  const done = row.state === "done";
  // A task that failed before any check was not accepted; one only the infrastructure failed says nothing.
  const accepted = row.firstPass === null ? (!done && row.failures > 0 ? false : null) : row.firstPass === 1 && row.rejected === 0;
  return {
    model: row.model, engine: row.engine, kind: kindOf({ play: row.play, kind_key: row.kindKey }, row.stepId), done, accepted, verified: done && row.lastPass === 1 && row.waived === 0,
    microUsd: row.micro, activeMs: row.activeMs, asked: row.asked === 1, failures: row.failures,
  };
};

export function runsOf(db: Db, workspaceId: string, agent: string, nowMs: number): Run[] {
  const day = new Date(nowMs - STATS_DAYS * DAY_MS).toISOString().slice(0, 10);
  return (db.prepare(RUNS).all({ workspace: workspaceId, agent, day }) as Row[]).map(runOf);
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
