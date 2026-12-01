import { durationMs, GOAL_FLOORS, UNPRICED_BOUNDS, type AttemptFailure, type DataLevel, type GoalBudget, type GoalLimitName, type SnapshotManifest, type TaskNeed } from "@brain/contracts";
import { levelOf, modelsAt } from "../attempts/cleared";
import { reachableModels } from "../attempts/offer";
import { namedModel } from "./routing";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { capOf, microUsd, spentToday } from "../trust/usage";
import { activeManifest, manifestOf } from "../workspace/store";
import { json, MODEL_ATTEMPT, payloadOf, taskOf, usesModel, type AttemptRow, type TaskRow } from "./store";

/**
 * What a whole goal may use and has used (docs/model.md, "The limits of a goal"), and what each attempt of it is given. A goal's tasks, and
 * the goals that look into one of them (healing, learning, evaluation), are counted together. Nothing is stored beside the attempts: use is
 * summed from their usage rows and times, and what is held by an attempt that runs is its allowance (`payload.allowance`).
 */

/** Money in micro-dollars, tokens, and milliseconds of active and of elapsed time. As limits, 0 is none. */
export interface Amounts { readonly microUsd: number; readonly tokens: number; readonly activeMs: number; readonly elapsedMs: number }
type Kind = keyof Amounts;
const KINDS: ReadonlyArray<readonly [Kind, GoalLimitName]> = [["microUsd", "goal.spend_usd"], ["tokens", "goal.tokens"], ["activeMs", "goal.active_time"], ["elapsedMs", "goal.elapsed_time"]];

/** What the limits of a goal read of its own task. */
export type GoalTask = Pick<TaskRow, "id" | "workspace_id" | "root_id" | "title" | "play" | "snapshot_digest" | "created_by" | "created_at_ms">;
export interface Goal {
  /** The goal whose limits apply. */
  readonly root: GoalTask;
  readonly limits: Amounts;
  /** What its attempts have used, those that run up to now. */
  readonly used: Amounts;
  /** The same, with each attempt that runs counted for all it may use: what another attempt is not given. */
  readonly held: Amounts;
}

/**
 * The goals whose use counts for each goal of a JSON list (`seed`): itself, those that look into one of its tasks, the evaluations that try a
 * proposal its tasks made (a goal whose id is the approval's), and, of an evaluation, the goals that replay its cases, and so on. Uses the
 * index `tasks_created_by` (`;` is the character after `:`, so the range is every goal of one run).
 */
export const GOAL_SCOPE = `WITH RECURSIVE goals(seed, id) AS (
  SELECT value, value FROM json_each(?)
  UNION
  SELECT s.seed, g.id FROM goals s CROSS JOIN tasks t ON t.root_id = s.id CROSS JOIN tasks g INDEXED BY tasks_created_by ON g.parent_id IS NULL AND g.created_by IN ('heal:' || t.id, 'learn:' || t.id)
  UNION
  SELECT s.seed, g.id FROM goals s CROSS JOIN tasks t ON t.root_id = s.id CROSS JOIN approvals p ON p.task_id = t.id CROSS JOIN tasks g ON g.id = p.id
  UNION
  SELECT s.seed, g.id FROM goals s CROSS JOIN tasks g INDEXED BY tasks_created_by ON g.parent_id IS NULL AND g.created_by >= 'eval:' || s.id || ':' AND g.created_by < 'eval:' || s.id || ';'
)`;
/** `GOAL_SCOPE`'s parameter for one goal. */
export const oneGoal = (rootId: string): string => JSON.stringify([rootId]);

/** The goal a task's use counts for: its own, or the one a goal that looks into another's task was started for. */
export function budgetRootOf(db: Db, task: Pick<TaskRow, "root_id">, known?: ReadonlyMap<string, GoalTask>): GoalTask {
  const root = known?.get(task.root_id) ?? taskOf(db, task.root_id);
  // A healing or learning goal counts for the goal of the task it looks into; a replay for its evaluation; the evaluation of a proposal for the
  // goal of the task that proposed.
  const proposed = root.created_by === `eval:${root.id}` ? (db.prepare("SELECT task_id AS id FROM approvals WHERE id=?").get(root.id) as { id: string } | undefined)?.id : undefined;
  const looked = proposed ?? /^(?:(?:heal|learn):(.+)|eval:([^:]+):.+)$/u.exec(root.created_by)?.slice(1).find((id) => id !== undefined);
  if (looked === undefined) return root;
  const named = db.prepare("SELECT root_id FROM tasks WHERE id=?").get(looked) as { root_id: string } | undefined;
  return named && named.root_id !== root.id ? budgetRootOf(db, named, known) : root;
}

/** What people added to the limits of each of these goals at their checkpoints, read along `events_subject`. */
function raisesOf(db: Db, rootIds: readonly string[]): ReadonlyMap<string, Amounts> {
  const rows = db.prepare("SELECT j.value AS id, e.payload_json AS payload FROM json_each(?) j CROSS JOIN events e ON e.subject = 'task:' || j.value AND e.type = 'task.budget_raised'")
    .all(JSON.stringify(rootIds)) as Array<{ id: string; payload: string }>;
  const sums = new Map<string, { microUsd: number; tokens: number; activeMs: number; elapsedMs: number }>();
  for (const row of rows) {
    const raise = JSON.parse(row.payload) as { spendUsd?: number; tokens?: number; activeMinutes?: number; elapsedHours?: number };
    const sum = sums.get(row.id) ?? sums.set(row.id, { microUsd: 0, tokens: 0, activeMs: 0, elapsedMs: 0 }).get(row.id)!;
    sum.microUsd += microUsd(raise.spendUsd ?? 0);
    sum.tokens += raise.tokens ?? 0;
    sum.activeMs += (raise.activeMinutes ?? 0) * 60_000;
    sum.elapsedMs += (raise.elapsedHours ?? 0) * 3_600_000;
  }
  return sums;
}

/** Whether a model that has no price may answer one of these agents, each by the model it names or its route trusts: money cannot bound it then. */
function unpriced(gov: Gov, workspaceId: string, manifest: SnapshotManifest, level: DataLevel, agents: ReadonlyArray<SnapshotManifest["agents"][string]>, active?: SnapshotManifest): boolean {
  const { allowed: models } = modelsAt(gov, workspaceId, manifest, level, active);
  return [...new Set(agents.map((agent) => namedModel(agent, models)))].some((model) => reachableModels(models, model).some((one) => one.input_usd_per_mtok === undefined && one.output_usd_per_mtok === undefined));
}

/** The stricter of two limits, where 0 is none. */
const stricter = (a: number, b: number): number => (a === 0 ? b : b === 0 ? a : Math.min(a, b));

/** A goal's limit of elapsed time as its files declare it: the workspace's as it is now and its Play's as the goal began with, the stricter; 0 for none. What people add only lengthens it. */
export function elapsedLimitOf(gov: Gov, root: GoalTask, active: SnapshotManifest): number {
  // A snapshot made before these limits existed has none.
  const play = root.play === null ? undefined : manifestOf(gov, root.snapshot_digest).plays[root.play]?.budget?.goal_elapsed_time;
  return stricter(durationMs((active.limits as Partial<SnapshotManifest["limits"]>).goal_elapsed_time ?? "0"), durationMs(play ?? "0"));
}

/**
 * The limits a goal's files declare: those of `brain.toml` as the workspace is now and of its Play's `[budget]`, the stricter of the two. A
 * goal that limits money and may call a model with no price is also limited in tokens. Null when none applies.
 */
function declared(gov: Gov, root: GoalTask, active: SnapshotManifest): Amounts | null {
  // A snapshot made before these limits existed has none.
  const file = active.limits as Partial<SnapshotManifest["limits"]>;
  const play = root.play === null ? undefined : manifestOf(gov, root.snapshot_digest).plays[root.play]?.budget;
  const of = (pick: (limits: NonNullable<typeof play> | Partial<SnapshotManifest["limits"]>) => number): number => stricter(pick(file), play ? pick(play) : 0);
  const spend = of((limits) => microUsd(limits.goal_spend_usd ?? 0));
  let tokens = of((limits) => limits.goal_tokens ?? 0);
  if (spend > 0 && tokens === 0) {
    // Any agent of the goal's snapshot may work on it.
    const manifest = manifestOf(gov, root.snapshot_digest);
    if (unpriced(gov, root.workspace_id, manifest, levelOf(gov, root, active), Object.values(manifest.agents), active)) tokens = UNPRICED_BOUNDS.goalTokens;
  }
  const limits = { microUsd: spend, tokens, activeMs: of((one) => durationMs(one.goal_active_time ?? "0")), elapsedMs: elapsedLimitOf(gov, root, active) };
  return Object.values(limits).every((value) => value === 0) ? null : limits;
}
/** Declared limits with what people added: a limit that does not exist is not raised into one. */
function raised(limits: Amounts, added: Amounts | undefined): Amounts {
  const plus = (kind: Kind): number => (limits[kind] === 0 ? 0 : limits[kind] + (added?.[kind] ?? 0));
  return { microUsd: plus("microUsd"), tokens: plus("tokens"), activeMs: plus("activeMs"), elapsedMs: plus("elapsedMs") };
}

/** The limits of a goal: what its files declare, with what people added. Null when none applies. */
export function limitsOf(gov: Gov, root: GoalTask, active: SnapshotManifest = activeManifest(gov, root.workspace_id)): Amounts | null {
  const limits = declared(gov, root, active);
  return limits && raised(limits, raisesOf(gov.db, [root.id]).get(root.id));
}

interface Row {
  readonly seed: string; readonly state: string; readonly tokens: number | null; readonly settled: number | null; readonly metered: number | null; readonly reserved: number | null;
  readonly allowed_tokens: number | null; readonly allowed_ms: number | null; readonly lost_ms: number | null; readonly run_at: number | null; readonly finished_at_ms: number | null;
}

type Sum = { -readonly [kind in keyof Amounts]: number };

/** What the attempts of each of these goals have used and hold, summed over its scope. */
function usageOfGoals(db: Db, roots: readonly GoalTask[], now: number): ReadonlyMap<string, { used: Amounts; held: Amounts }> {
  const rows = db.prepare(`${GOAL_SCOPE} SELECT goals.seed, a.state, u.input_tokens + u.output_tokens AS tokens, u.settled_micro_usd AS settled, u.metered_micro_usd AS metered, u.reserved_micro_usd AS reserved,
    json_extract(a.payload_json, '$.allowance.tokens') AS allowed_tokens, json_extract(a.payload_json, '$.allowance.activeMs') AS allowed_ms,
    json_extract(a.payload_json, '$.lost.ms') AS lost_ms, json_extract(a.payload_json, '$.run.startedAt') AS run_at, a.finished_at_ms
    FROM goals CROSS JOIN tasks t ON t.root_id = goals.id CROSS JOIN attempts a ON a.task_id = t.id LEFT JOIN usage u ON u.attempt_id = a.id`).all(JSON.stringify(roots.map((root) => root.id))) as Row[];
  const sums = new Map<string, { used: Sum; held: Sum }>(roots.map((root) => {
    const used = { microUsd: 0, tokens: 0, activeMs: 0, elapsedMs: Math.max(0, now - root.created_at_ms) };
    return [root.id, { used, held: { ...used } }];
  }));
  for (const row of rows) {
    const { used, held } = sums.get(row.seed)!;
    const open = row.state === "offered" || row.state === "running";
    const tokens = row.tokens ?? 0;
    const cost = row.settled ?? row.metered ?? 0;
    // Active time is the time attempts ran: waiting, in the queue or for a person, is none of it.
    const ms = (row.lost_ms ?? 0) + (row.run_at === null ? 0 : Math.max(0, (row.finished_at_ms ?? now) - row.run_at));
    used.tokens += tokens;
    used.microUsd += cost;
    used.activeMs += ms;
    held.tokens += open ? Math.max(row.allowed_tokens ?? 0, tokens) : tokens;
    held.microUsd += open ? Math.max(row.reserved ?? 0, cost) : cost;
    held.activeMs += open ? Math.max(row.allowed_ms ?? 0, ms) : ms;
  }
  return sums;
}

/** What a pass over many tasks has read already, so that a goal costs it no statement of its own. */
export interface Read { readonly roots: ReadonlyMap<string, GoalTask>; readonly active: (workspaceId: string) => SnapshotManifest }

/**
 * Adds to `known`, for the goal of each of these tasks, the goal it counts for, or null when no limit applies to it. The raises and the use
 * of all of them are read at once.
 */
export function readGoals(gov: Gov, tasks: ReadonlyArray<Pick<TaskRow, "root_id">>, now: number, known: Map<string, Goal | null>, read?: Read): void {
  const asked = new Map<string, GoalTask>();
  for (const { root_id } of tasks) if (!known.has(root_id) && !asked.has(root_id)) asked.set(root_id, budgetRootOf(gov.db, { root_id }, read?.roots));
  if (asked.size === 0) return;
  const limited = new Map<string, { root: GoalTask; limits: Amounts }>();
  // Goals of one snapshot and Play declare the same limits.
  const declaredBy = new Map<string, Amounts | null>();
  for (const root of asked.values()) {
    if (known.has(root.id) || limited.has(root.id)) continue;
    const key = `${root.workspace_id} ${root.snapshot_digest} ${root.play ?? ""}`;
    let limits = declaredBy.get(key);
    if (limits === undefined) declaredBy.set(key, (limits = declared(gov, root, read?.active(root.workspace_id) ?? activeManifest(gov, root.workspace_id))));
    if (limits) limited.set(root.id, { root, limits });
    else known.set(root.id, null);
  }
  if (limited.size > 0) {
    const added = raisesOf(gov.db, [...limited.keys()]);
    const used = usageOfGoals(gov.db, [...limited.values()].map((one) => one.root), now);
    for (const [id, { root, limits }] of limited) known.set(id, { root, limits: raised(limits, added.get(id)), ...used.get(id)! });
  }
  for (const [rootId, root] of asked) known.set(rootId, known.get(root.id) ?? null);
}

/** The goal a task counts for, when a limit applies to it; one reading for each goal is kept in `known`. */
export function goalOf(gov: Gov, task: Pick<TaskRow, "root_id">, now: number, known: Map<string, Goal | null>, read?: Read): Goal | null {
  readGoals(gov, [task], now, known, read);
  return known.get(task.root_id) ?? null;
}

const floorOf = (kind: Kind, limit: number): number => Math.min(GOAL_FLOORS[kind], limit);

/** A used-up limit of a goal in the units a person reads: dollars, tokens or milliseconds. */
export interface Hit { readonly name: GoalLimitName; readonly kind: Kind; readonly value: number; readonly used: number }
const shown = (kind: Kind, amount: number): number => (kind === "microUsd" ? amount / 1_000_000 : amount);
/** The first limit with less than its floor left of what `amounts` have taken. */
export function exhausted(goal: Goal, amounts: Amounts): Hit | null {
  for (const [kind, name] of KINDS) {
    const limit = goal.limits[kind];
    if (limit > 0 && limit - amounts[kind] < floorOf(kind, limit)) return { name, kind, value: shown(kind, limit), used: shown(kind, goal.used[kind]) };
  }
  return null;
}

export function budgetView(goal: Goal | null): GoalBudget | null {
  if (!goal) return null;
  return { limits: KINDS.filter(([kind]) => goal.limits[kind] > 0).map(([kind, name]) => ({ name, value: shown(kind, goal.limits[kind]), used: shown(kind, goal.used[kind]) })) };
}

// --- what an attempt is given ---

/** What one attempt may use, in all its runs. 0 is no cap; `goal` names the bounds that a limit of its goal set, not its agent's. */
export interface Allowance { readonly turns: number; readonly tokens: number; readonly microUsd: number; readonly activeMs: number; readonly goal?: ReadonlyArray<"tokens" | "microUsd" | "activeMs"> }

/** Whether an attempt ended because money, tokens or time ran out, and not for anything it did: its work goes on once there is room. */
export const waitsForBudget = (failure: AttemptFailure | null): boolean => failure?.cause === "budget";

/**
 * Whether an attempt is where the work of its round was given up: it carries a failure of its own, or was stopped. A failure that was tried
 * again is not one, nor is an end for want of budget: the work goes on from there.
 */
export const gaveUp = (failure: AttemptFailure | null, retried = false): boolean => failure !== null && !retried && failure.infrastructure !== true && !waitsForBudget(failure);

/**
 * What an agent's work of a task's round has used before an attempt (`through` it, when given), back to where it was last given up: what is
 * left of its limits is for the work that goes on. An attempt that was tried again for the infrastructure's sake costs the round nothing, and
 * what another agent used before the task was handed to this one counts against that agent's limits, not these.
 */
export function roundUse(db: Db, attempt: AttemptRow, through = false): { readonly turns: number; readonly tokens: number; readonly microUsd: number } {
  const sum = { turns: 0, tokens: 0, microUsd: 0 };
  if (attempt.kind !== "work") return sum;
  const rows = db.prepare(`SELECT a.failure_json, json_extract(a.payload_json, '$.retried') AS retried, json_extract(a.payload_json, '$.turns') AS turns, u.input_tokens + u.output_tokens AS tokens, COALESCE(u.settled_micro_usd, u.metered_micro_usd) AS micro
    FROM attempts a LEFT JOIN usage u ON u.attempt_id = a.id WHERE a.task_id=? AND a.kind='work' AND a.candidate IS ? AND a.round=? AND a.agent=? AND a.rowid ${through ? "<=" : "<"} (SELECT rowid FROM attempts WHERE id=?) ORDER BY a.rowid DESC`)
    .all(attempt.task_id, attempt.candidate, attempt.round, attempt.agent, attempt.id) as Array<{ failure_json: string | null; retried: number | null; turns: number | null; tokens: number | null; micro: number | null }>;
  for (const row of rows) {
    const failure = json<AttemptFailure>(row.failure_json);
    if (gaveUp(failure, row.retried === 1)) break;
    if (failure?.infrastructure === true) continue;
    sum.turns += row.turns ?? 0;
    sum.tokens += row.tokens ?? 0;
    sum.microUsd += row.micro ?? 0;
  }
  return sum;
}

/** An agent's limits as its attempt may still use them: what the round has left, with the token bound a model with no price makes mandatory. */
export function agentRemainder(gov: Gov, attempt: AttemptRow, manifest: SnapshotManifest): { turns: number | null; tokens: number | null; microUsd: number | null; limits: { turns: number; tokens: number; spend_usd: number } } {
  const agent = manifest.agents[attempt.agent] as SnapshotManifest["agents"][string];
  const tokens = agent.limits.tokens === 0 && unpriced(gov, attempt.workspace_id, manifest, levelOf(gov, taskOf(gov.db, attempt.task_id)), [agent]) ? UNPRICED_BOUNDS.agentTokens : agent.limits.tokens;
  const limits = { turns: agent.limits.turns, tokens, spend_usd: agent.limits.spend_usd };
  const used = roundUse(gov.db, attempt);
  // Null is no cap; 0 or less is a cap that is used up.
  const left = (limit: number, taken: number): number | null => (limit === 0 ? null : limit - taken);
  return { turns: left(limits.turns, used.turns), tokens: left(limits.tokens, used.tokens), microUsd: left(microUsd(limits.spend_usd), used.microUsd), limits };
}

/** Work that waits for something outside Brain until a time ahead: it takes no share of anything meanwhile. A condition on `attempts a` with the time now. */
const WAITING_OUTSIDE = "json_type(a.payload_json, '$.wait') IS NOT NULL AND a.available_at_ms > ?";
/** How many attempts of a goal's scope wait to be claimed, this one among them. What calls no model takes no share. */
const queuedIn = (db: Db, rootId: string, now: number): number =>
  (db.prepare(`${GOAL_SCOPE} SELECT COUNT(*) AS n FROM goals CROSS JOIN tasks t ON t.root_id = goals.id CROSS JOIN attempts a ON a.task_id = t.id WHERE +a.state='queued' AND ${MODEL_ATTEMPT} AND NOT (${WAITING_OUTSIDE})`).get(oneGoal(rootId), now) as { n: number }).n;

/** The most of a daily cap one attempt of an agent with no spend limit holds while it runs. */
const DAILY_SHARE = 0.1;

/**
 * What an attempt that is being claimed may use, and the money held for it. Per limit it is the smaller of what the agent's round has left and
 * a fair share of what the goal's limit has left over the attempts that wait (never less than the floor). Under a daily cap an agent with no
 * spend limit holds a share of what is left of the day, so that attempts started together cannot pass the cap unseen.
 */
export function allowanceFor(gov: Gov, attempt: AttemptRow, manifest: SnapshotManifest, goal: Goal | null, spent: () => number = () => spentToday(gov, attempt.workspace_id)): { allowance: Allowance; reserveMicroUsd: number } {
  const own = (gov.db.prepare("SELECT input_tokens + output_tokens AS tokens, metered_micro_usd AS micro FROM usage WHERE attempt_id=?").get(attempt.id) as { tokens: number; micro: number } | undefined) ?? { tokens: 0, micro: 0 };
  const ranBefore = (payloadOf(attempt).lost?.ms ?? 0);
  const agent = agentRemainder(gov, attempt, manifest);
  const waiting = goal ? Math.max(1, queuedIn(gov.db, goal.root.id, gov.clock.nowMs())) : 1;
  const bounded: Array<"tokens" | "microUsd" | "activeMs"> = [];
  // `already`: what this attempt itself used in an earlier run of it, which its total counts and its share does not.
  const bound = (kind: "tokens" | "microUsd" | "activeMs", cap: number | null, already: number): number => {
    const limit = goal?.limits[kind] ?? 0;
    const mine = cap === null ? 0 : Math.max(1, cap);
    if (!goal || limit === 0 || !usesModel(attempt)) return mine;
    const left = Math.max(0, limit - goal.held[kind]);
    const share = already + Math.ceil(Math.min(left, Math.max(floorOf(kind, limit), left / waiting)));
    if (mine > 0 && mine <= share) return mine;
    bounded.push(kind);
    return Math.max(1, share);
  };
  const tokens = bound("tokens", agent.tokens, own.tokens);
  const money = bound("microUsd", agent.microUsd, own.micro);
  const activeMs = bound("activeMs", null, ranBefore);
  const allowance: Allowance = { turns: agent.turns === null ? 0 : Math.max(1, agent.turns), tokens, microUsd: money, activeMs, ...(bounded.length > 0 ? { goal: bounded } : {}) };
  const cap = capOf(activeManifest(gov, attempt.workspace_id));
  if (money > 0 || cap === 0 || !usesModel(attempt)) return { allowance, reserveMicroUsd: usesModel(attempt) ? money : 0 };
  const queued = (gov.db.prepare(`SELECT COUNT(*) AS n FROM attempts a WHERE a.workspace_id=? AND a.state='queued' AND ${MODEL_ATTEMPT} AND NOT (${WAITING_OUTSIDE})`).get(attempt.workspace_id, gov.clock.nowMs()) as { n: number }).n;
  const left = Math.max(0, cap - spent());
  const floor = Math.min(GOAL_FLOORS.microUsd, cap);
  // Whole millionths, as the ledger keeps them: a share rounded down never passes what is left.
  return { allowance, reserveMicroUsd: own.micro + Math.floor(Math.min(left, Math.max(floor, Math.min(left / Math.max(1, queued), cap * DAILY_SHARE)))) };
}

// --- how many sub-tasks, how deep ---

/** Why a task may not be given `adding` more sub-tasks: its goal's `max_subtasks` or `max_depth`, as the workspace is now. */
export function capProblem(gov: Gov, parent: TaskRow, adding: number): { readonly name: "goal.max_subtasks" | "goal.max_depth"; readonly value: number; readonly used: number; readonly said: string } | null {
  const limits = activeManifest(gov, parent.workspace_id).limits as Partial<SnapshotManifest["limits"]>;
  const depth = (gov.db.prepare("WITH RECURSIVE up(id, parent_id) AS (SELECT id, parent_id FROM tasks WHERE id=? UNION ALL SELECT t.id, t.parent_id FROM tasks t JOIN up ON t.id = up.parent_id) SELECT COUNT(*) AS n FROM up").get(parent.id) as { n: number }).n;
  const maxDepth = limits.max_depth ?? 0;
  if (maxDepth > 0 && depth > maxDepth) return { name: "goal.max_depth", value: maxDepth, used: depth, said: `Sub-tasks go at most ${maxDepth} levels under their goal (max_depth in brain.toml)` };
  const max = limits.max_subtasks ?? 0;
  const have = (gov.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE root_id=? AND parent_id IS NOT NULL").get(parent.root_id) as { n: number }).n;
  if (max > 0 && have + adding > max) return { name: "goal.max_subtasks", value: max, used: have + adding, said: `A goal has at most ${max} sub-tasks (max_subtasks in brain.toml): this one has ${have}, and ${adding} more would make ${have + adding}` };
  return null;
}

/** The checkpoint need a used-up limit opens, in words that say which limit and how far it is used. */
export function budgetNeed(hit: { readonly name: GoalLimitName | "goal.max_subtasks" | "goal.max_depth"; readonly value: number; readonly used: number }, summary: string): TaskNeed {
  return { kind: "checkpoint", reason: "budget", summary, until: null, limit: hit.name, value: hit.value, used: hit.used };
}

/** A limit's amount in words, for the summaries a person reads. */
export function amount(name: string, value: number): string {
  // Under a cent every place is said: a limit and what was used of it are read side by side.
  if (name === "goal.spend_usd") return `$${value.toFixed(value > 0 && value < 0.01 ? 6 : 2)}`;
  if (name === "goal.tokens") return `${Math.round(value).toLocaleString("en-US")} tokens`;
  if (name === "goal.active_time" || name === "goal.elapsed_time") return `${(value / 3_600_000).toFixed(1)} hours`;
  return String(value);
}
