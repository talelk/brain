import type { Kpi, KpiFigure, KpiMissing, KpiName, TaskNeed } from "@brain/contracts";

/**
 * The outcome measures (docs/model.md, "Outcome measures"): eleven figures about what work came to, worked out from facts that were read from
 * the record. Pure: it reads nothing, so a test states exact values, and the benchmark measures the Governors it ran the same way
 * (reader/kpis.ts gathers the facts). A measure whose inputs do not exist says why, and is never zero.
 */

/** What one ended root task came to. */
export interface GoalFacts {
  /** `goal`: work someone asked for. `upkeep`: work Brain does on itself (heals, learning, reverts, set-ups, optimizing): it costs, and is no goal. */
  readonly kind: "goal" | "upkeep";
  /** A person stopped it, or Brain closed it because a newer identical goal made it useless: it was not attempted to the end. */
  readonly withdrawn: boolean;
  readonly state: "done" | "failed" | "stopped";
  /** Whether its proof says every step passed a check, nothing waived and no effect left open; null where the record says nothing of it. */
  readonly verified: boolean | null;
  /** The acceptance criteria that apply and, of those, the ones met; null for a goal with none. */
  readonly criteria: { readonly met: number; readonly total: number } | null;
  readonly microUsd: number;
  /** Model tokens of every run, those a lost run had used included, and of them what was computed and lost to the infrastructure. */
  readonly tokens: number;
  readonly wastedTokens: number;
  /** Some of the tokens were used with a model that has no price. */
  readonly unpriced: boolean;
  /** A run of it was taken back from a runner, or failed for the infrastructure. */
  readonly interrupted: boolean;
  /** The decisions a person was asked for that the work was not set up to ask, and those it was. */
  readonly unplanned: number;
  readonly planned: number;
  /** A person failed a check of one of its tasks. */
  readonly sentBack: boolean;
  /** How long it waited for a person, as its proof says; null where its proof does not say. */
  readonly waitedMs: number | null;
  /** CPU cores and gigabytes reserved by its runs, times the hours they ran. */
  readonly cpuHours: number;
  readonly gbHours: number;
}

/** How a proposed change did on past work beside how it was without it: runs that passed, of the runs of the cases tried both ways. */
export interface TrialFacts { readonly candidate: { readonly passed: number; readonly runs: number }; readonly baseline: { readonly passed: number; readonly runs: number } }

/** What a window holds. */
export interface WindowFacts {
  readonly goals: readonly GoalFacts[];
  /** Reusable capabilities a person accepted in the window: memory entries, and Plays, tools and skills written by an approved change. */
  readonly capabilities: number;
  /** The kinds of work that were started three times or more in the window. */
  readonly patterns: number;
  readonly trials: readonly TrialFacts[];
}

/** A change of a task's state as its event says it: where it came from and, to `needs_you`, the kind of need. */
export interface StateChange { readonly task: string; readonly to: string; readonly from: string; readonly need?: string | null; readonly at: number }

/**
 * What the people of a goal were asked (docs/model.md, "The proof of a goal", People): each time a task came to need a person, once for each
 * kind while it kept needing one; and the time during which at least one task needed a person, up to `endAt` for a wait that never ended.
 * The changes are in the order they were recorded.
 */
/** The minutes a goal waited for a person, as the outcome measure and the real-work benchmark count them: at least one when it waited at all. */
const waitedMinutes = (waitedMs: number): number => (waitedMs > 0 ? Math.max(1, waitedMs / 60_000) : 0);

export function peopleOf(changes: readonly StateChange[], endAt: number): { asked: number; waitedMs: number } {
  const needing = new Map<string, string>();
  const since = new Map<string, number>();
  const spans: Array<[number, number]> = [];
  let asked = 0;
  for (const change of changes) {
    if (change.to === "needs_you") {
      const kind = change.need ?? "";
      if (!(change.from === "needs_you" && needing.get(change.task) === kind)) asked += 1;
      needing.set(change.task, kind);
      if (!since.has(change.task)) since.set(change.task, change.at);
    } else if (since.has(change.task)) {
      spans.push([since.get(change.task) as number, change.at]);
      since.delete(change.task);
      needing.delete(change.task);
    }
  }
  for (const start of since.values()) spans.push([start, Math.max(start, endAt)]);
  // Two tasks waiting at once are one wait of the goal.
  let waitedMs = 0;
  let reached = -Infinity;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (end <= reached) continue;
    waitedMs += end - Math.max(start, reached);
    reached = end;
  }
  return { asked, waitedMs };
}

/** A decision a task waited for, as the record has it. */
export interface Asked {
  readonly kind: TaskNeed["kind"];
  /** Of a checkpoint: why the goal paused. */
  readonly reason?: string | null;
  /** Of a plan to confirm: whether a change of a plan that stalled asks it. */
  readonly stalled?: boolean;
  /** Who was to check or choose by the task's own settings: an agent, a person, or nobody said. */
  readonly reviewer?: string | null;
  readonly judge?: string | null;
  /** Of a check: whether something was found wrong, or the work failed in a way another run would not mend. */
  readonly found?: boolean;
}

const agent = (name: string | null | undefined): boolean => name !== null && name !== undefined && name !== "person";

/**
 * Whether a person was asked for something the work was not set up to ask: a question, a sub-task that failed, a call whose outcome only a
 * person can tell, a pause for a used-up limit or a stall, a check that fell to a person although something else was to decide it, and a
 * choice a judge could not make. Approvals, plan confirmations, sign-offs, scheduled pauses and the checks and choices a person was named
 * for are what the work asks by design.
 */
export function isUnplanned(asked: Asked): boolean {
  switch (asked.kind) {
    case "answer": case "failed-subtask": case "reconcile": return true;
    case "checkpoint": return asked.reason !== "scheduled";
    case "confirm-plan": return asked.stalled === true;
    case "check": return asked.found === true || agent(asked.reviewer);
    case "judge": return agent(asked.judge);
    case "approval": case "sign-off": return false;
  }
}

const sum = <T>(list: readonly T[], value: (item: T) => number): number => list.reduce((total, item) => total + value(item), 0);
const missing = (why: KpiMissing): KpiFigure => ({ value: null, missing: why });
/** A count over a count; not measured where there is nothing to divide by. */
const share = (part: number, of: number, why: KpiMissing): KpiFigure => (of === 0 ? missing(why) : { value: part / of, part, of });

function figures(facts: WindowFacts): Record<KpiName, KpiFigure> {
  const goals = facts.goals.filter((one) => one.kind === "goal" && !one.withdrawn);
  /** The goals whose record says whether they were verified. */
  const judged = goals.filter((one) => one.verified !== null);
  const verified = judged.filter((one) => one.verified === true);
  const interrupted = judged.filter((one) => one.interrupted);
  const unplanned = sum(judged, (one) => one.unplanned);
  const spent = sum(facts.goals, (one) => one.microUsd);
  const tokens = sum(facts.goals, (one) => one.tokens);
  const criteria = goals.flatMap((one) => (one.criteria ? [one.criteria] : []));
  const cpuHours = sum(facts.goals, (one) => one.cpuHours);
  const gbHours = sum(facts.goals, (one) => one.gbHours);
  const trials = facts.trials.filter((one) => one.candidate.runs > 0 && one.baseline.runs > 0);
  const passShare = (side: "candidate" | "baseline"): number => sum(trials, (one) => one[side].passed) / sum(trials, (one) => one[side].runs);
  const none: KpiMissing = judged.length === 0 ? "no-goals" : "no-verified";
  // Only the goals whose proof says how long they waited: one written before proofs said it counts for neither side.
  const timed = judged.filter((one) => one.waitedMs !== null);
  // A goal that waited at all counts as at least one minute: a wait of seconds would make the measure run to hundreds.
  const minutes = sum(timed, (one) => waitedMinutes(one.waitedMs ?? 0));
  const timedVerified = timed.filter((one) => one.verified === true).length;
  const success = share(verified.length, judged.length, "no-goals");
  const intervention: KpiFigure = verified.length === 0 ? missing(none) : { value: unplanned / verified.length, part: unplanned, of: verified.length, planned: sum(judged, (one) => one.planned) };
  const cost: KpiFigure = verified.length === 0 ? missing(none)
    : spent === 0 ? missing(tokens === 0 ? "no-usage" : "no-price")
      : { value: spent / verified.length, of: verified.length, ...(facts.goals.some((one) => one.unpriced) ? { unpriced: true as const } : {}) };
  return {
    "verified-success": success.value === null ? success : { ...success, sentBack: judged.filter((one) => one.sentBack).length / judged.length },
    "cost-per-verified": cost,
    attention: timedVerified === 0 ? missing(none) : minutes === 0 ? missing("no-wait") : { value: timedVerified / minutes, part: timedVerified, of: Math.round(minutes * 10) / 10 },
    recovery: share(interrupted.filter((one) => one.verified === true).length, interrupted.length, judged.length === 0 ? "no-goals" : "no-interrupted"),
    wasted: share(sum(facts.goals, (one) => one.wastedTokens), tokens, "no-usage"),
    intervention,
    autonomous: share(verified.filter((one) => one.unplanned === 0).length, judged.length, "no-goals"),
    capitalization: facts.patterns === 0 ? missing("no-patterns") : { value: facts.capabilities / facts.patterns, part: facts.capabilities, of: facts.patterns },
    learning: trials.length === 0 ? missing("no-trials") : { value: passShare("candidate") - passShare("baseline"), of: trials.length },
    resource: verified.length === 0 ? missing(none) : cpuHours === 0 || gbHours === 0 ? missing("no-reservations") : { value: verified.length / cpuHours, perGbHour: verified.length / gbHours, of: verified.length },
    evidence: share(sum(criteria, (one) => one.met), sum(criteria, (one) => one.total), "no-criteria"),
  };
}

const KPI_ORDER: readonly KpiName[] = ["verified-success", "cost-per-verified", "attention", "recovery", "wasted", "intervention", "autonomous", "capitalization", "learning", "resource", "evidence"];

/** The eleven measures of a window and of the one before it. */
export function kpisOf(now: WindowFacts, before: WindowFacts): Kpi[] {
  const [current, earlier] = [figures(now), figures(before)];
  return KPI_ORDER.map((name) => ({ name, now: current[name], before: earlier[name] }));
}
