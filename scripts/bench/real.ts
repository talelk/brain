import { parse, stringify } from "smol-toml";
import { z } from "zod";
import type { Task } from "../../packages/contracts/src/api";
import { BrainFile, CommitPins, OutcomeInput } from "../../packages/contracts/src/files";

/**
 * The real-work benchmark (docs/architecture.md section 1, "The real-work benchmark"): a suite of real tasks, each a goal pinned to commits of
 * public repositories, run as real goals on a Brain with a real model, under a monthly and a per-run cost cap. What it collects of each goal
 * is what the Governor's record says (state, proof, cost, times), and the report's headline is worked out as Insights works the outcome
 * measures out. This module holds the suite format, the caps, the run and the report; `scripts/bench-real.ts` is the command.
 */

const USD = 1_000_000;
const Project = BrainFile.shape.project.unwrap().element;
const name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u, "a name is lower-case letters, digits and dashes, starting with a letter");

/** One task of a suite: the fields of an evaluation case a real run uses (docs/model.md, "Evaluation cases"), with a name. */
const SuiteTask = z.strictObject({
  name,
  description: z.string().trim().max(2000).default(""),
  goal: z.string().trim().min(1).max(20_000),
  /** Each project it works on, at one commit: the same code every week. */
  commits: CommitPins.refine((pins) => Object.keys(pins).length > 0, "a task of a suite pins at least one project to a commit"),
  repeat: z.int().min(1).max(5).default(1),
  /** The longest the goal may take, waiting for people included, before the bench stops it. */
  minutes: z.int().min(1).max(24 * 60).default(120),
  expect: z.strictObject({
    ...OutcomeInput.shape,
    /** Commands that prove the work, run on what it left in their project (they become that project's `verify` for this goal). */
    verify: z.array(z.strictObject({ command: z.string().trim().min(1).max(2000), project: name })).max(10).default([]),
    /** What one goal of it may cost; the workspace's `goal_spend_usd` for it, and what the caps keep free before it starts. */
    max_usd: z.number().positive().max(1000),
    max_tokens: z.int().min(0).default(0),
  }),
});
export type SuiteTask = z.infer<typeof SuiteTask>;

export const Suite = z.strictObject({
  name,
  description: z.string().trim().max(2000).default(""),
  /** The workspace the goals run in: its id or its address. Its brain.toml holds the model; the bench writes its projects and goal limits. */
  workspace: z.string().min(1).max(100),
  project: z.array(Project).min(1).max(30),
  task: z.array(SuiteTask).min(1).max(30),
}).superRefine((suite, ctx) => {
  const projects = new Set(suite.project.map((one) => one.name));
  const seen = new Set<string>();
  suite.task.forEach((task, index) => {
    if (seen.has(task.name)) ctx.addIssue({ code: "custom", path: ["task", index, "name"], message: `two tasks are named ${task.name}` });
    seen.add(task.name);
    for (const project of [...Object.keys(task.commits), ...task.expect.verify.map((one) => one.project)]) {
      if (!projects.has(project)) ctx.addIssue({ code: "custom", path: ["task", index], message: `names the project ${project}, which the suite does not declare` });
    }
  });
});
export type Suite = z.infer<typeof Suite>;

/** Reads a suite file; throws with every problem when it is not valid. */
export function readSuite(text: string): Suite {
  const found = Suite.safeParse(parse(text));
  if (!found.success) throw new Error(`The suite is not valid:\n${found.error.issues.map((issue) => `- ${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
  return found.data;
}

// --- the caps ---

export interface Caps { readonly monthlyMicroUsd: number; readonly runMicroUsd: number }

/** The caps from the environment. Without both, nothing runs: a real model spends money. */
export function capsOf(env: Readonly<Record<string, string | undefined>>): Caps {
  const read = (variable: string): number => {
    const text = env[variable]?.trim() ?? "";
    if (text === "") throw new Error(`${variable} is not set: the real-work benchmark spends money and runs only under a cap in USD (docs/architecture.md, "The real-work benchmark").`);
    const value = Number(text);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${variable} must be an amount in USD above 0, not "${text}".`);
    return Math.round(value * USD);
  };
  const caps = { monthlyMicroUsd: read("BRAIN_BENCH_MONTHLY_USD"), runMicroUsd: read("BRAIN_BENCH_RUN_USD") };
  if (caps.runMicroUsd > caps.monthlyMicroUsd) throw new Error("BRAIN_BENCH_RUN_USD is more than BRAIN_BENCH_MONTHLY_USD: one run may not spend more than the month.");
  return caps;
}

/** What the reports of this UTC month spent, whatever their suite. */
export function spentThisMonth(reports: readonly Pick<Report, "at" | "spentMicroUsd">[], now: number): number {
  const month = new Date(now).toISOString().slice(0, 7);
  return reports.filter((one) => one.at.slice(0, 7) === month).reduce((total, one) => total + one.spentMicroUsd, 0);
}

/** What the run may still spend: the least of what its cap and the month's leave. */
export const leftOf = (caps: Caps, monthBefore: number, run: number): number => Math.min(caps.runMicroUsd - run, caps.monthlyMicroUsd - monthBefore - run);

// --- the workspace a task runs in ---

/**
 * The workspace's brain.toml for one task: the suite's projects (read-only: no pull request is opened on a public repository) in place of any
 * of the same name, each verified by its own commands and the task's, and the goal limits the task names. Healing and learning are off, so
 * no goal the bench does not see spends money or changes the agents between two tasks, and the day's cap is `dailyUsd`: Brain itself refuses
 * any run past what the bench's caps leave. The rest is kept as it is.
 */
export function workspaceToml(current: string, suite: Suite, task: SuiteTask, dailyUsd: number): string {
  const file = parse(current) as Record<string, unknown> & { project?: Array<Record<string, unknown>>; limits?: Record<string, unknown> };
  const ours = new Set(suite.project.map((one) => one.name));
  const projects = suite.project.map((project) => {
    const verify = [...(project.verify ?? []), ...task.expect.verify.filter((one) => one.project === project.name).map((one) => one.command)];
    const { credential: _credential, ...rest } = project;
    return { ...rest, access: "read", ...(verify.length > 0 ? { verify: verify.slice(0, 10) } : {}) };
  });
  file.project = [...(file.project ?? []).filter((one) => !ours.has(String(one["name"]))), ...projects];
  // Never above a cap of the day the admin set lower: the bench only lowers it to what its caps leave.
  const held = Number(file.limits?.["daily_spend_usd"] ?? 0);
  const daily = Math.max(0.000001, Math.floor(dailyUsd * 1e6) / 1e6);
  file.limits = { ...file.limits, goal_spend_usd: task.expect.max_usd, goal_tokens: task.expect.max_tokens, daily_spend_usd: held > 0 ? Math.min(held, daily) : daily };
  file["healing"] = { ...(file["healing"] as object | undefined), mode: "off" };
  file["learning"] = { ...(file["learning"] as object | undefined), mode: "off", auto_accept: false };
  return stringify(file);
}

// --- what one goal came to ---

/** Why the bench stopped a goal, or the whole run. */
export type Stop = "run-cap" | "month-cap" | "task-cap" | "timeout" | "unpriced" | "interrupted";
export const STOPS: Record<Stop, string> = {
  "run-cap": "the run reached BRAIN_BENCH_RUN_USD",
  "month-cap": "the month reached BRAIN_BENCH_MONTHLY_USD",
  "task-cap": "the goal reached the max_usd of its task",
  timeout: "the goal took longer than the minutes of its task",
  unpriced: "a model used has no price, so no cap can be held",
  interrupted: "the bench was interrupted or failed",
};

export interface Row {
  readonly task: string;
  readonly repeat: number;
  readonly goalId: string;
  readonly state: Task["state"];
  /** As the outcome measures read it: the proof says verified and no call with an effect is left open. */
  readonly verified: boolean;
  /** Runs of the goal that started: its attempts. */
  readonly attempts: number;
  readonly microUsd: number;
  readonly unpriced: boolean;
  readonly wallMs: number;
  /** How long the machine of the bench slept while the goal ran: the minutes of its task leave it out. */
  readonly sleptMs?: number;
  /** Decisions a person was asked for, and the minutes the goal waited for one (the proof's People row). */
  readonly decisions: number;
  readonly waitedMs: number;
  readonly stopped?: Stop;
}

/** What a run came to, as written to `real-<suite>-<day>.json`. */
export interface Report {
  readonly suite: string;
  readonly at: string;
  /** The Brain measured: its address only. */
  readonly brain: string;
  readonly commit: string;
  readonly caps: { readonly monthlyUsd: number; readonly runUsd: number; readonly monthSpentBeforeUsd: number };
  readonly spentMicroUsd: number;
  /** Not every task ran: why. */
  readonly partial: Stop | null;
  readonly rows: readonly Row[];
  /** The tasks (with their repeat) no goal was started for. */
  readonly notRun: readonly string[];
}

export interface Headline {
  readonly goals: number;
  readonly verified: number;
  readonly successRate: number | null;
  readonly costPerVerifiedMicroUsd: number | null;
  readonly decisions: number;
  readonly waitedMinutes: number;
  /** Verified goals per person-minute waited; null when no goal waited for a person (or none was verified). */
  readonly verifiedPerPersonMinute: number | null;
}

/** The headline of a report, worked out as the outcome measures are: cost per verified counts all spent, the minutes are waiting, not attention. */
export function headlineOf(rows: readonly Row[]): Headline {
  const verified = rows.filter((row) => row.verified).length;
  const spent = rows.reduce((total, row) => total + row.microUsd, 0);
  // As Insights counts it (tasks/kpi.ts, waitedMinutes): a goal that waited at all counts as at least one minute.
  const waitedMinutes = rows.reduce((total, row) => total + (row.waitedMs > 0 ? Math.max(1, row.waitedMs / 60_000) : 0), 0);
  return {
    goals: rows.length, verified,
    successRate: rows.length === 0 ? null : verified / rows.length,
    // As Insights says it: nothing priced was spent is not measured, never $0.
    costPerVerifiedMicroUsd: verified === 0 || spent === 0 ? null : spent / verified,
    decisions: rows.reduce((total, row) => total + row.decisions, 0),
    waitedMinutes,
    verifiedPerPersonMinute: verified === 0 || waitedMinutes === 0 ? null : verified / waitedMinutes,
  };
}

/** A difference between the two clocks that is no drift: the machine slept. */
const SLEPT_MS = 60_000;

const usd = (micro: number): string => `$${(micro / USD).toFixed(micro < 10 * USD ? 4 : 2)}`;
const minutes = (ms: number): string => `${Math.round(ms / 6_000) / 10}`;
const share = (value: number | null): string => (value === null ? "not measured" : `${Math.round(value * 1000) / 10}%`);
const cell = (text: string): string => text.replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
const change = (now: number | null, before: number | null, say: (value: number) => string): string =>
  (before === null ? "" : now === null ? ` (was ${say(before)})` : ` (was ${say(before)}, ${now > before ? "up" : now < before ? "down" : "same"})`);

/** The short Markdown report, compared with the previous report of the same suite when there is one. */
export function reportMarkdown(report: Report, previous: Report | null): string {
  const now = headlineOf(report.rows);
  const before = previous ? headlineOf(previous.rows) : null;
  const perMinute = (value: number): string => `${Math.round(value * 1000) / 1000}`;
  const earlier = new Map((previous?.rows ?? []).map((row) => [`${row.task}#${row.repeat}`, row]));
  return [
    `# Real-work benchmark: ${report.suite}, ${report.at.slice(0, 10)}`, "",
    `${report.brain}, checkout ${report.commit}. Caps: ${usd(report.caps.runUsd * USD)} this run, ${usd(report.caps.monthlyUsd * USD)} a month (${usd(report.caps.monthSpentBeforeUsd * USD)} spent this month before it).`,
    report.partial ? `**Partial**: the run stopped because ${STOPS[report.partial]}; ${report.notRun.length} not run.` : "Every task of the suite ran.", "",
    "| Headline | Now | Before |", "|---|---|---|",
    `| Verified per person-minute waited | ${now.verifiedPerPersonMinute === null ? (now.verified > 0 && now.waitedMinutes === 0 ? "no person was waited for" : "not measured") : perMinute(now.verifiedPerPersonMinute)} | ${before ? (before.verifiedPerPersonMinute === null ? "not measured" : perMinute(before.verifiedPerPersonMinute)) : "no earlier report"} |`,
    `| Success rate (verified goals) | ${share(now.successRate)} (${now.verified} of ${now.goals}) | ${before ? `${share(before.successRate)} (${before.verified} of ${before.goals})` : "no earlier report"} |`,
    `| Cost per verified goal | ${now.costPerVerifiedMicroUsd === null ? "not measured" : usd(now.costPerVerifiedMicroUsd)} | ${before ? (before.costPerVerifiedMicroUsd === null ? "not measured" : usd(before.costPerVerifiedMicroUsd)) : "no earlier report"} |`,
    `| Decisions asked, minutes waited | ${now.decisions}, ${Math.round(now.waitedMinutes * 10) / 10} | ${before ? `${before.decisions}, ${Math.round(before.waitedMinutes * 10) / 10}` : "no earlier report"} |`,
    `| Spent | ${usd(report.spentMicroUsd)} | ${previous ? usd(previous.spentMicroUsd) : "no earlier report"} |`, "",
    "Person-minutes are the minutes a goal waited for a person to decide, not the time anyone spent: Brain does not record attention.", "",
    "| Task | Goal | Verified | Attempts | Cost | Minutes | Decisions | Minutes waited | Stopped |", "|---|---|---|---|---|---|---|---|---|",
    ...report.rows.map((row) => {
      const was = earlier.get(`${row.task}#${row.repeat}`);
      return `| ${cell(row.task)}${row.repeat > 1 ? ` #${row.repeat}` : ""} | ${row.goalId} | ${row.verified ? "yes" : "no"}${was && was.verified !== row.verified ? ` (was ${was.verified ? "yes" : "no"})` : ""} | ${row.attempts} | ${usd(row.microUsd)}${row.unpriced ? " (unpriced)" : ""}${change(row.microUsd, was?.microUsd ?? null, usd)} | ${minutes(row.wallMs)} | ${row.decisions} | ${minutes(row.waitedMs)} | ${row.stopped ? cell(STOPS[row.stopped]) : ""} |`;
    }),
    ...(report.rows.some((row) => row.sleptMs !== undefined) ? ["", `The machine of the bench slept while these ran, so their minutes say nothing: ${report.rows.filter((row) => row.sleptMs !== undefined).map((row) => `${cell(row.task)}${row.repeat > 1 ? ` #${row.repeat}` : ""} (${minutes(row.sleptMs ?? 0)} minutes)`).join(", ")}.`] : []),
    ...(report.notRun.length > 0 ? ["", `Not run: ${report.notRun.join(", ")}.`] : []), "",
  ].join("\n");
}

// --- the run ---

/** What the run needs of Brain: an admin's commands and queries (scripts/brain-client.ts, or a test's client). */
export interface Brain {
  command(type: string, input: unknown): Promise<unknown>;
  query(type: string, input?: unknown): Promise<unknown>;
}

export interface RunOptions {
  readonly brain: Brain;
  readonly suite: Suite;
  readonly caps: Caps;
  /** What earlier runs of this UTC month spent. */
  readonly monthBefore: number;
  readonly report: Omit<Report, "spentMicroUsd" | "partial" | "rows" | "notRun">;
  readonly now: () => number;
  /** A clock that stands still while the machine sleeps, in milliseconds. */
  readonly awake: () => number;
  /** Waits between two looks at a goal (the command waits seconds; a test lets its runner work). */
  readonly wait: () => Promise<void>;
  /** Called with the report as it stands after every goal, so a run cut short still says what it spent. */
  readonly save: (report: Report) => void;
  readonly say?: (text: string) => void;
  /** Aborted when the bench is asked to end (SIGINT, SIGTERM): the goal under way is stopped and counted, and the run ends partial. */
  readonly signal?: AbortSignal;
}

/** What the workspace spent this UTC month, as Brain counts it: a run cut short, or reports kept in another folder, are in it too. */
async function monthOf(brain: Brain, workspaceId: string, nowMs: number): Promise<number> {
  const month = new Date(nowMs).toISOString().slice(0, 7);
  const days = Number(new Date(nowMs).toISOString().slice(8, 10));
  const usage = await brain.query("usage.summary", { workspaceId, days }) as { byDay: ReadonlyArray<{ day: string; microUsd: number }> };
  return usage.byDay.filter((one) => one.day.startsWith(month)).reduce((total, one) => total + one.microUsd, 0);
}

/** The workspace's id, from its id or its address among those the account sees. */
async function workspaceIdOf(brain: Brain, wanted: string): Promise<string> {
  const overview = await brain.query("overview", {}) as { workspaces: ReadonlyArray<{ id: string; slug: string }> };
  const found = overview.workspaces.find((one) => one.id === wanted || one.slug === wanted);
  if (!found) throw new Error(`The account sees no workspace ${wanted}.`);
  return found.id;
}

/**
 * Runs the suite's tasks one goal at a time. Before a goal, what the caps leave must cover its task's `max_usd`; while it runs, the bench
 * stops it when the run or the month reaches its cap, when it reaches its own `max_usd`, when it runs out of minutes, or when what it used
 * has no price. A cap reached ends the run there: the report is partial and names the tasks not run.
 */
export async function runSuite(options: RunOptions): Promise<Report> {
  const { brain, suite, caps, now, awake, wait, save, signal, say = () => undefined } = options;
  const workspaceId = await workspaceIdOf(brain, suite.workspace);
  // The month is what the reports say or what Brain says the workspace spent, whichever is more.
  const monthBefore = Math.max(options.monthBefore, await monthOf(brain, workspaceId, now()));
  const rows: Row[] = [];
  const queue = suite.task.flatMap((task) => Array.from({ length: task.repeat }, (_, index) => ({ task, repeat: index + 1 })));
  const label = (one: { task: SuiteTask; repeat: number }): string => `${one.task.name}${one.task.repeat > 1 ? ` #${one.repeat}` : ""}`;
  let partial: Stop | null = null;
  let spent = 0;
  const reportNow = (from: number): Report => ({ ...options.report, caps: { ...options.report.caps, monthSpentBeforeUsd: monthBefore / USD }, spentMicroUsd: spent, partial, rows: [...rows], notRun: queue.slice(from).map(label) });
  // The workspace's brain.toml as it was: written back when the run ends however it ends, so its caps and upkeep are the admin's again.
  const original = (await brain.query("file.read", { workspaceId, path: "brain.toml" }) as { content: string }).content;
  if ((parse(original) as { limits?: { confirm_plans?: unknown } }).limits?.confirm_plans !== "auto") say('Every plan of this workspace waits for a person to confirm it, which counts against the minutes of its task: set confirm_plans = "auto" under [limits] to measure the work alone.');
  let index = 0;
  let under: { taskId: string; row: Omit<Row, "goalId" | "state" | "verified" | "attempts" | "microUsd" | "unpriced" | "wallMs" | "decisions" | "waitedMs">; started: number } | undefined;
  try {
    for (; index < queue.length; index += 1) {
      const { task, repeat } = queue[index]!;
      if (signal?.aborted) { partial = "interrupted"; break; }
      const left = leftOf(caps, monthBefore, spent);
      if (task.expect.max_usd * USD > left) {
        partial = caps.runMicroUsd - spent <= caps.monthlyMicroUsd - monthBefore - spent ? "run-cap" : "month-cap";
        say(`${label(queue[index]!)} is not started: it may cost ${usd(task.expect.max_usd * USD)} and ${usd(Math.max(0, left))} is left (${STOPS[partial]}).`);
        break;
      }
      const current = (await brain.query("file.read", { workspaceId, path: "brain.toml" }) as { content: string }).content;
      // The workspace's own cap of the day: what it spent today and what the bench's caps leave.
      const today = (await brain.query("usage.summary", { workspaceId, days: 1 }) as { spend: { todayMicroUsd: number } }).spend.todayMicroUsd;
      await brain.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: workspaceToml(current, suite, task, (today + left) / USD) }], message: `Real-work benchmark ${suite.name}: ${task.name}` });
      const { taskId } = await brain.command("task.create", {
        workspaceId, goal: task.goal, title: `Bench ${suite.name}: ${task.name}`.slice(0, 200), commits: task.commits,
        outcome: { acceptance: task.expect.acceptance, constraints: task.expect.constraints, deliverables: task.expect.deliverables },
      }) as { taskId: string };
      say(`${label(queue[index]!)}: goal ${taskId}`);
      const started = now();
      const awakeAt = awake();
      under = { taskId, row: { task: task.name, repeat }, started };
      let stopped: Stop | undefined;
      let goal = await brain.query("task.get", { workspaceId, taskId, view: "summary" }) as Task;
      while (!["done", "failed", "stopped"].includes(goal.state)) {
        const total = spent + goal.microUsd;
        const reached: Stop | undefined = signal?.aborted ? "interrupted" : goal.unpriced ? "unpriced"
          : total >= caps.runMicroUsd ? "run-cap"
            : monthBefore + total >= caps.monthlyMicroUsd ? "month-cap"
              : goal.microUsd >= task.expect.max_usd * USD ? "task-cap"
                : awake() - awakeAt >= task.minutes * 60_000 ? "timeout" : undefined;
        // Stopped once; what it was running may take a moment to end.
        if (reached && !stopped) {
          stopped = reached;
          say(`${label(queue[index]!)}: stopped, ${STOPS[stopped]}`);
          // It may have ended between the look and the stop (refused as already ended); anything else is tried again at the next look.
          await brain.command("task.stop", { workspaceId, taskId }).catch((error: unknown) => { say(`could not stop it yet: ${error instanceof Error ? error.message : String(error)}`); stopped = undefined; });
          if (!stopped) await wait();
        } else await wait();
        goal = await brain.query("task.get", { workspaceId, taskId, view: "summary" }) as Task;
      }
      spent += goal.microUsd;
      const sleptMs = now() - started - (awake() - awakeAt);
      const slept = sleptMs >= SLEPT_MS;
      if (slept) say(`${label(queue[index]!)}: this machine slept ${minutes(sleptMs)} minutes meanwhile, so its times say nothing.`);
      rows.push({ ...rowOf(under, goal, now(), stopped), ...(slept ? { sleptMs } : {}) });
      under = undefined;
      // A cap reached, or work no cap can hold, ends the run; a goal over its own limit or its time does not.
      if (stopped === "run-cap" || stopped === "month-cap" || stopped === "unpriced" || stopped === "interrupted") { partial = stopped; index += 1; break; }
      save(reportNow(index + 1));
    }
  } catch (error) {
    // The bench failed under a goal: it is stopped and what it spent is counted, so the month's total misses nothing.
    partial = "interrupted";
    say(`the run failed: ${error instanceof Error ? error.message : String(error)}`);
    if (under) {
      const { taskId } = under;
      await brain.command("task.stop", { workspaceId, taskId }).catch(() => undefined);
      const goal = await brain.query("task.get", { workspaceId, taskId, view: "summary" }).catch(() => undefined) as Task | undefined;
      if (goal) { spent += goal.microUsd; rows.push(rowOf(under, goal, now(), "interrupted")); index += 1; }
    }
    throw error;
  } finally {
    save(reportNow(index));
    await brain.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: original }], message: `Real-work benchmark ${suite.name}: the workspace's own settings again` })
      .catch((error: unknown) => say(`brain.toml could not be written back: ${error instanceof Error ? error.message : String(error)}`));
  }
  return reportNow(index);
}

/** The row of a goal that ended, or was left as it stood. */
function rowOf(under: { taskId: string; row: { task: string; repeat: number } }, goal: Task, nowMs: number, stopped: Stop | undefined): Row {
  const proof = goal.proof?.summary ?? null;
  return {
    ...under.row, goalId: under.taskId, state: goal.state,
    verified: proof !== null && proof.verified && proof.calls === undefined,
    attempts: proof?.receipts.runs ?? 0, microUsd: goal.microUsd, unpriced: goal.unpriced === true,
    wallMs: Math.max(0, (goal.finishedAt ?? nowMs) - goal.createdAt),
    decisions: proof?.people.asked ?? 0, waitedMs: proof?.people.waitedMs ?? 0,
    ...(stopped ? { stopped } : {}),
  };
}
