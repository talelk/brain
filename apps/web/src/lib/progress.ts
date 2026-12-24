import type { Attempt, Check, AttemptKind, ChainLink, QueueAction, SubtaskSummary, Task, TaskNeed, TaskState } from "@brain/contracts";
import { recordVerified, verifiedBy } from "./verified";

/** What the links of a goal's chain add up to, for the words beside them (ChainProgress). */
export interface Progress {
  readonly total: number;
  /** Steps that ended well, checked or not. */
  readonly done: number;
  /** Of those, the ones a check passed. */
  readonly verified: number;
}

export const progressOf = (links: readonly ChainLink[]): Progress => ({
  total: links.length,
  done: links.filter((link) => link === "done" || link === "verified").length,
  verified: links.filter((link) => link === "verified").length,
});

/** A goal is shown as verified when every step of it passed a check, no person had to waive what its own check did not find, and no call with an effect is left open. */
export const allVerified = (goal: { readonly links?: readonly ChainLink[] | undefined; readonly waived?: true | undefined; readonly unmade?: true | undefined }): boolean =>
  goal.waived !== true && goal.unmade !== true && goal.links !== undefined && goal.links.length > 0 && goal.links.every((link) => link === "verified");

/** More steps than this are drawn as thin segments of one bar. */
export const DENSE_FROM = 11;
/** A goal with this many steps or more lists them by where they stand: what is finished is one group, closed until it is asked for and drawn a window at a time. */
export const GROUPED_FROM = 12;
/** A bar of this many steps or more is one element painted in stripes, not one element for each. */
export const STRIPED_FROM = 41;

/** Segments of one bar as one paint: a stripe for each colour, a hairline between them (`--to` follows the reading direction). */
export function stripes(colors: readonly string[]): string {
  const part = 100 / colors.length;
  const gap = Math.min(1.5, part * 0.3);
  const stops = colors.map((color, index) => `${color} ${index * part}% ${(index + 1) * part - (index < colors.length - 1 ? gap : 0)}%, transparent 0 ${(index + 1) * part}%`);
  return `linear-gradient(var(--to), ${stops.join(", ")})`;
}

// --- the page of a goal ---

/** A running attempt of a step: who is on it, at what, since when, and the last thing it did. */
interface Working { readonly agent: string; readonly kind: AttemptKind; readonly verify: boolean; readonly since: number; readonly doing: QueueAction | null }
/**
 * Where a step stands, as the page of a goal says it. `verified` only for work a check of its current round passed; `done` for work with
 * nothing to check (a grouping task, or one nobody checked); `queued` for work that waits for a runner.
 */
export type StepState = "verified" | "done" | "skipped" | "working" | "queued" | "waiting" | "outside" | "paused" | "needs" | "failed" | "stopped";
export interface Step {
  readonly task: SubtaskSummary | Task;
  readonly state: StepState;
  /** 0 for a step of the goal; one more for each task it is under (a copy of a for-each step, a sub-task an agent made). */
  readonly depth: number;
  /** For a verified step: who passed it. */
  readonly checkedBy: { readonly id: string; readonly name: string } | null;
  /** For a waiting step: the steps it waits for that have not ended well. */
  readonly after: readonly (SubtaskSummary | Task)[];
  readonly working: Working | null;
  /** For a step that waits for something outside Brain: what its queued attempt waits for. */
  readonly outside?: NonNullable<Attempt["wait"]>;
  /** For a failed or stopped step: why, as its last attempt said it. */
  readonly reason: string | null;
}

const ENDED: readonly TaskState[] = ["done", "failed", "stopped"];
export const hasEnded = (task: { readonly state: TaskState }): boolean => ENDED.includes(task.state);
/** The last thing a running attempt did that says something of the work: a runner's own status lines (engines, set-up) belong to Details. */
export const lastDeed = (attempt: Pick<Attempt, "doing">): QueueAction | null => attempt.doing?.filter((action) => action.kind !== "status").at(-1) ?? null;
const UNDER_WAY: readonly Attempt["state"][] = ["offered", "running"];

/** Tasks in the order they will run: each after the ones of the list it waits for, otherwise as listed. */
export function inOrder<T extends { readonly id: string; readonly waitsFor: readonly string[] }>(tasks: readonly T[]): T[] {
  const named = new Set(tasks.map((task) => task.id));
  const placed = new Set<string>();
  const order: T[] = [];
  const rest = [...tasks];
  while (rest.length > 0) {
    const next = rest.findIndex((task) => task.waitsFor.every((id) => placed.has(id) || !named.has(id)));
    const [task] = rest.splice(Math.max(next, 0), 1);
    if (task) { placed.add(task.id); order.push(task); }
  }
  return order;
}

/** The state a task of a record is shown in: one whose queued run waits for something outside Brain is waiting, as its row says, not ready, and so is a running one with no run at a runner. */
export const stateShown = (record: Task, task: Pick<Task, "id" | "state" | "idle">): Task["state"] =>
  (task.state === "running" && task.idle) || (task.state === "ready" && record.attempts.some((attempt) => attempt.taskId === task.id && attempt.wait)) ? "waiting" : task.state;

/** What the steps of a record are worked out from, read once: a record of two hundred steps is not searched for each of them. */
interface Index {
  readonly attempts: ReadonlyMap<string, readonly Attempt[]>;
  readonly children: ReadonlyMap<string, readonly SubtaskSummary[]>;
  readonly byId: ReadonlyMap<string, SubtaskSummary | Task>;
  /** The last check of each task's current round, by task. */
  readonly last: ReadonlyMap<string, Check>;
}
function indexOf(record: Task): Index {
  const attempts = new Map<string, Attempt[]>();
  for (const attempt of record.attempts) { const own = attempts.get(attempt.taskId); if (own) own.push(attempt); else attempts.set(attempt.taskId, [attempt]); }
  const children = new Map<string, SubtaskSummary[]>();
  for (const sub of record.subtasks) { if (sub.parentId === null) continue; const own = children.get(sub.parentId); if (own) own.push(sub); else children.set(sub.parentId, [sub]); }
  const last = new Map<string, Check>();
  const rounds = new Map<string, number>([[record.id, record.round], ...record.subtasks.map((sub): [string, number] => [sub.id, sub.round])]);
  for (const check of record.checks) if (check.round === rounds.get(check.taskId)) last.set(check.taskId, check);
  return { attempts, children, byId: new Map<string, SubtaskSummary | Task>([[record.id, record], ...record.subtasks.map((sub): [string, SubtaskSummary] => [sub.id, sub])]), last };
}

function stepOf(ix: Index, task: SubtaskSummary | Task, depth: number): Step {
  const mine = ix.attempts.get(task.id) ?? [];
  const running = mine.filter((attempt) => attempt.state === "running").at(-1);
  const children = ix.children.get(task.id) ?? [];
  const outside = mine.find((attempt) => attempt.wait)?.wait;
  const verified = verifiedBy(task, ix.last.get(task.id));
  const state = ((): StepState => {
    if (task.state === "needs_you") return "needs";
    if (task.state === "failed") return "failed";
    if (task.state === "stopped") return "stopped";
    if (task.state === "done") {
      if (verified) return "verified";
      return task.agent !== null && mine.length === 0 && children.length === 0 ? "skipped" : "done";
    }
    if (running) return "working";
    if (task.paused) return "paused";
    // A task that groups others works while they do.
    if (children.length > 0 && children.some((sub) => (ix.attempts.get(sub.id) ?? []).some((attempt) => attempt.state === "running"))) return "working";
    return task.state === "waiting" ? "waiting" : outside ? "outside" : "queued";
  })();
  const check = state === "verified" ? ix.last.get(task.id) : undefined;
  const failed = mine.filter((attempt) => attempt.failure).at(-1);
  return {
    task, state, depth,
    checkedBy: check ? check.by : null,
    after: state === "waiting" ? task.waitsFor.flatMap((id) => { const other = ix.byId.get(id); return other && other.state !== "done" ? [other] : []; }) : [],
    ...(state === "outside" && outside ? { outside } : {}),
    working: running ? { agent: running.agent, kind: running.kind, verify: running.verify === true, since: running.startedAt ?? running.createdAt, doing: lastDeed(running) } : null,
    reason: state === "failed" ? (failed?.failure?.detail ?? null) : null,
  };
}

/** The steps of a record as its page lists them, worked out once for each record that is read. */
const KNOWN = new WeakMap<Task, Step[]>();
/** The steps of a task as its page lists them: what is under it, each in dependency order with what is under it after it. */
export function stepsOf(record: Task): Step[] {
  const known = KNOWN.get(record);
  if (known) return known;
  const ix = indexOf(record);
  const walk = (parent: string, depth: number): Step[] => inOrder(ix.children.get(parent) ?? []).flatMap((sub) => [stepOf(ix, sub, depth), ...walk(sub.id, depth + 1)]);
  const under = walk(record.id, 0);
  // A goal that is the work of one agent is its own only step.
  const found = under.length === 0 && record.agent !== null ? [stepOf(ix, record, 0)] : under;
  KNOWN.set(record, found);
  return found;
}

/** The steps that do work of their own, as the chain of a goal counts them: those with nothing under them. */
export const leafSteps = (record: Task): Step[] => stepsOf(record).filter((step) => !record.subtasks.some((sub) => sub.parentId === step.task.id));

/** One segment of the progress bar for each leaf step. */
export type Segment = "verified" | "done" | "working" | "needs" | "failed" | "stopped" | "waiting";
const SEGMENT: Record<StepState, Segment> = { verified: "verified", done: "done", skipped: "done", working: "working", queued: "waiting", waiting: "waiting", outside: "waiting", paused: "waiting", needs: "needs", failed: "failed", stopped: "stopped" };
export const segmentOf = (state: StepState): Segment => SEGMENT[state];
/** The colour of a segment in a striped bar; only finished work is filled. */
const SEGMENT_COLOR: Record<Segment, string> = { verified: "var(--ok-mark)", done: "var(--ink-2)", working: "var(--accent)", needs: "var(--needs)", failed: "var(--bad)", stopped: "var(--ink-3)", waiting: "var(--ink-3)" };
/** The mark of a segment that is not filled, laid over its colour, so that no state is told by colour alone (a stripe each: diagonal, steep, upright, level, dots). */
const HATCH: Partial<Record<Segment, string>> = {
  working: "repeating-linear-gradient(135deg, var(--sheet) 0 1.5px, transparent 1.5px 5px)",
  needs: "repeating-linear-gradient(45deg, var(--sheet) 0 2px, transparent 2px 5px)",
  failed: "repeating-linear-gradient(90deg, var(--sheet) 0 1.5px, transparent 1.5px 4px)",
  stopped: "repeating-linear-gradient(0deg, var(--sheet) 0 1.5px, transparent 1.5px 4px)",
  waiting: "radial-gradient(var(--sheet) 0 1px, transparent 1.5px) 0 0 / 4px 4px",
};
/** The most runs of marks drawn on one bar; a bar of more alternations is colour alone, its words saying the rest. */
const MOST_MARKS = 60;
/** A long goal's bar as paint: one stripe for each step, and over each run of steps that are not finished the mark of its state. */
export function paintOf(segments: readonly Segment[]): { readonly image: string; readonly size: string; readonly position: string } {
  const base = stripes(segments.map((segment) => SEGMENT_COLOR[segment]));
  const runs: Array<{ segment: Segment; from: number; to: number }> = [];
  segments.forEach((segment, index) => { const last = runs.at(-1); if (last && last.segment === segment) last.to = index + 1; else runs.push({ segment, from: index, to: index + 1 }); });
  const marked = runs.filter((run) => HATCH[run.segment] !== undefined && run.to - run.from < segments.length);
  if (marked.length === 0 || marked.length > MOST_MARKS) return { image: base, size: "100% 100%", position: "0 0" };
  const part = 100 / segments.length;
  const layers = marked.map((run) => ({ image: HATCH[run.segment] as string, width: (run.to - run.from) * part, left: run.from * part }));
  return {
    image: [...layers.map((layer) => layer.image), base].join(", "),
    size: [...layers.map((layer) => `${layer.width.toFixed(3)}% 100%`), "100% 100%"].join(", "),
    position: [...layers.map((layer) => `${(layer.left / (100 - layer.width) * 100).toFixed(3)}% 0`), "0 0"].join(", "),
  };
}
/** What is finished, whether or not it was checked. */
export const finished = (step: Pick<Step, "state">): boolean => step.state === "verified" || step.state === "done" || step.state === "skipped";

export interface Tally { readonly total: number; readonly verified: number; readonly done: number }
export function tally(steps: readonly Step[]): Tally {
  return { total: steps.length, verified: steps.filter((step) => step.state === "verified").length, done: steps.filter((step) => step.state === "verified" || step.state === "done" || step.state === "skipped").length };
}

/** The steps that were verified: what a direction or a pause keeps. */
export const keptVerified = (record: Task): number => tally(leafSteps(record)).verified;
/** The attempts of a goal that a runner holds now. */
export const underWay = (record: Pick<Task, "attempts">): Attempt[] => record.attempts.filter((attempt) => UNDER_WAY.includes(attempt.state));
/** The running attempts that a direction or a pause ends where they stand: the work of a task. */
export const workUnderWay = (record: Pick<Task, "attempts">): Attempt[] => underWay(record).filter((attempt) => attempt.kind === "work");

/**
 * The one thing a goal's status says first. `replanning`: the planner is changing its plan. `outside`: nothing runs, and what is queued waits for something outside Brain. `finishing`: paused, with work still saving. `others`: a decision waits that the reader cannot
 * take. `unmade`: done, with a call that had an effect and did not go through.
 */
export type Headline = "planning" | "replanning" | "running" | "queued" | "outside" | "finishing" | "paused" | "needs" | "others" | "done" | "verified" | "waived" | "unmade" | "failed" | "stopped";
/** The plan attempt of a goal that is changing its plan, while it is queued or runs. */
export const replanning = (record: Pick<Task, "attempts">): Attempt | undefined => record.attempts.find((attempt) => attempt.replan && (attempt.state === "queued" || UNDER_WAY.includes(attempt.state)));
export function headlineOf(record: Task, canDecide: boolean): Headline {
  if (record.state === "done") {
    if (record.waived || record.subtasks.some((sub) => sub.waived)) return "waived";
    // What its proof leaves open as not made is said before how well the rest was checked.
    return record.proof?.summary?.calls ? "unmade" : recordVerified(record) ? "verified" : "done";
  }
  if (record.state === "failed" || record.state === "stopped") return record.state;
  if (record.state === "needs_you" || record.waitingForYou > 0) return canDecide ? "needs" : "others";
  if (record.paused) return underWay(record).length > 0 ? "finishing" : "paused";
  if (replanning(record)) return "replanning";
  if (underWay(record).length === 0) {
    const queued = record.attempts.filter((attempt) => attempt.state === "queued");
    return queued.length > 0 && queued.every((attempt) => attempt.wait) ? "outside" : "queued";
  }
  return record.subtasks.length === 0 && record.agent === null ? "planning" : "running";
}

/**
 * What Brain is doing in a goal at this moment: who is on it, in which step (when that is not the goal's own), the last thing it did, and how
 * many more steps are under way beside it. Nothing for a goal that ended and nothing about work that waits for a person: that is said by the
 * status and its decision.
 */
export interface Now { readonly step: SubtaskSummary | null; readonly agent: string; readonly verify: boolean; readonly deed: QueueAction | null; readonly more: number }
export function nowOf(record: Task): Now | undefined {
  if (hasEnded(record)) return undefined;
  const working = stepsOf(record).filter((step) => step.state === "working" && step.working);
  const first = working[0];
  if (first?.working) {
    const own = first.task.id === record.id || first.task.title === record.title;
    return { step: own ? null : (first.task as SubtaskSummary), agent: first.working.agent, verify: first.working.verify, deed: first.working.doing, more: working.length - 1 };
  }
  if (record.needs !== null) return undefined;
  /** An attempt of the goal itself, as its plan or its check, or of a task that has no step of its own. */
  const other = record.attempts.filter((attempt) => attempt.state === "running" && [record, ...record.subtasks].find((task) => task.id === attempt.taskId)?.needs === null).at(-1);
  return other ? { step: null, agent: other.agent, verify: other.verify === true, deed: lastDeed(other), more: 0 } : undefined;
}

/** The time agents and checks ran for a goal, runs that are under way counted until now, and those the record leaves out by their sum. */
export const activeMs = (record: Pick<Task, "attempts" | "omitted">, now: number): number =>
  record.attempts.reduce((sum, attempt) => sum + (attempt.startedAt === null ? 0 : Math.max(0, (attempt.finishedAt ?? (attempt.state === "running" ? now : attempt.startedAt)) - attempt.startedAt)), record.omitted?.activeMs ?? 0);

/** Everything under a task, itself included, that waits for a person, the longest waiting first. */
export const needsOf = (record: Task): (SubtaskSummary | Task)[] =>
  [record, ...record.subtasks].filter((task) => task.needs !== null).sort((a, b) => a.updatedAt - b.updatedAt);

/**
 * When the work under way anywhere in a goal (queued, offered or running, in its round) was last saved, the oldest of those savings: what a
 * lost runner would cost is what came after it. Undefined when none was.
 */
export function savedAt(record: Pick<Task, "attempts">): number | undefined {
  const work = record.attempts.filter((attempt) => attempt.kind === "work");
  const open = new Set(work.filter((attempt) => attempt.state === "queued" || attempt.state === "offered" || attempt.state === "running").map((attempt) => `${attempt.taskId}:${attempt.round}`));
  const latest = new Map<string, number>();
  for (const attempt of work) {
    const key = `${attempt.taskId}:${attempt.round}`;
    if (open.has(key) && attempt.savepointAt !== null) latest.set(key, Math.max(latest.get(key) ?? 0, attempt.savepointAt));
  }
  return latest.size === 0 ? undefined : Math.min(...latest.values());
}

/** Whether the decision a task waits for shows the result and the files it is about, to be judged: they are not shown a second time beside it. */
export const judgesResult = (need: TaskNeed | null): boolean => need?.kind === "sign-off" || (need?.kind === "check" && (!need.cause || need.cause === "unchanged"));

/** The files a goal and what is under it kept as results: a name saved by several attempts once, as the last left it. */
export const resultFiles = (record: Pick<Task, "artifacts">): Task["artifacts"][number][] => {
  const latest = new Map<string, Task["artifacts"][number]>();
  // A file saved again takes its newer place, so the list runs from the oldest saved to the newest.
  for (const artifact of record.artifacts) if (artifact.kind === "output") { latest.delete(artifact.name); latest.set(artifact.name, artifact); }
  return [...latest.values()];
};

/** The same files with what was asked for first: one saved at the top before one in a folder (pages, data, charts), and of each the last saved. */
export const handedOver = (record: Pick<Task, "artifacts">): Task["artifacts"][number][] =>
  resultFiles(record).toReversed().sort((a, b) => Number(a.name.includes("/")) - Number(b.name.includes("/")));

/** A record narrowed to what one task of it did itself: its attempts, and what they and their checks left. */
export function partOf(record: Task, taskId: string): Task {
  // What a long record leaves out is said of the goal; of one task of it only how many earlier runs there were, which numbers the rest.
  const { omitted, ...whole } = record;
  const earlier = omitted?.runsOf[taskId];
  const attempts = record.attempts.filter((attempt) => attempt.taskId === taskId);
  const mine = new Set(attempts.map((attempt) => attempt.id));
  return {
    ...whole, id: taskId, subtasks: [], attempts,
    ...(earlier ? { omitted: { attempts: earlier.all, checks: 0, toolCalls: 0, approvals: 0, notes: 0, artifacts: 0, activeMs: 0, runsOf: { [taskId]: earlier } } } : {}),
    checks: record.checks.filter((check) => check.taskId === taskId), approvals: record.approvals.filter((approval) => approval.taskId === taskId),
    toolCalls: record.toolCalls.filter((call) => mine.has(call.attemptId)), unknownCalls: record.unknownCalls.filter((call) => mine.has(call.attemptId)),
    artifacts: record.artifacts.filter((artifact) => artifact.attemptId !== null && mine.has(artifact.attemptId)), pullRequests: record.pullRequests.filter((pull) => pull.taskId === taskId),
  };
}
