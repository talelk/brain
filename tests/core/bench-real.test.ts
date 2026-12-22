import type { JsonValue } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { readSuite, reportMarkdown, runSuite, type Brain, type Caps, type Report } from "../../scripts/bench/real";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace, pass, testClock } from "./work";

/**
 * The real-work benchmark (docs/architecture.md section 1, "The real-work benchmark") run on the fixture engine: real goals pinned to commits,
 * what the record says of each, the caps held before and while a goal runs, and the headline the report and Insights share. No paid model is
 * called: the runner is scripted and prices its own runs.
 */
const SHA = "c".repeat(40);
const OTHER = "d".repeat(40);
const USD = 1_000_000;
const clock = testClock();
let harness: Harness;
let driver: Driver;
let brain: Brain;
/** The cost of each run of `dev`, in micro-USD, and the base commits its offers named. */
let devCost = 400_000;
const seen: Array<Record<string, string | undefined>> = [];
/** The task whose plans nobody confirms; a person confirms every other plan the bench's goals wait on. */
let unanswered = "";
/** How long the machine of the bench has slept. */
let asleep = 0;
/** How long it sleeps at the next look. */
let sleeps = 0;

const suiteText = (workspace: string, tasks: string): string => `name = "fixture"\nworkspace = "${workspace}"\n
[[project]]\nname = "shop"\nrepo = "https://git.example/shop.git"\nverify = ["npm run lint"]\n
[[project]]\nname = "site"\nrepo = "https://git.example/site.git"\n${tasks}`;
const task = (name: string, more = ""): string => `
[[task]]\nname = "${name}"\ngoal = "Do the ${name} work."\ncommits = { shop = "${SHA}" }\n${more}
[task.expect]\nacceptance = ["The ${name} work is done"]\nverify = [{ command = "npm test", project = "shop" }]\nmax_usd = 0.5\n`;

const checker = (turn: Turn): Reply => (turn.offer.task.goalCheck
  ? { output: { pass: true, score: 0.9, findings: "met", criteria: (turn.offer.context.outcome?.acceptance ?? []).map((one) => ({ id: one.id, status: "met", evidence: "seen" })) } as unknown as JsonValue }
  : pass());

/** One step of the world between two looks of the bench: three minutes pass, a person confirms the plans that wait, a runner does one run. */
async function world(workspaceId: string): Promise<void> {
  clock.advance(180_000 + sleeps);
  asleep += sleeps;
  sleeps = 0;
  for (const waiting of (await harness.admin.query("tasks.list", { workspaceId, state: "needs_you" })).tasks) {
    if (waiting.needs?.kind === "confirm-plan" && (unanswered === "" || !waiting.title.endsWith(unanswered))) await harness.admin.command("task.confirm", { workspaceId, taskId: waiting.id, proposal: waiting.needs.proposal });
  }
  await driver.step();
}

/** The brain.toml the bench wrote for its goals, last first. */
const written: string[] = [];
async function run(workspace: string, tasks: string, caps: Caps, monthBefore = 0, ending?: { readonly after: number }): Promise<{ report: Report; saved: Report[] }> {
  const saved: Report[] = [];
  written.length = 0;
  const controller = new AbortController();
  let looks = 0;
  const own: Brain = {
    query: brain.query,
    command: (type, input) => {
      const files = (input as { files?: Array<{ path: string; content: string }>; message?: string }).files;
      if (type === "file.write" && files?.[0]?.path === "brain.toml" && !(input as { message: string }).message.endsWith("own settings again")) written.unshift(files[0].content);
      return brain.command(type, input);
    },
  };
  const report = await runSuite({
    brain: own, suite: readSuite(suiteText(workspace, tasks)), caps, monthBefore, now: clock.nowMs, awake: () => clock.now - asleep, save: (one) => saved.push(one), signal: controller.signal,
    wait: async () => { looks += 1; if (ending && looks === ending.after) controller.abort(); await world(workspace); },
    report: { suite: "fixture", at: new Date(clock.now).toISOString(), brain: "http://localhost:3100", commit: "test", caps: { monthlyUsd: caps.monthlyMicroUsd / USD, runUsd: caps.runMicroUsd / USD, monthSpentBeforeUsd: monthBefore / USD } },
  });
  return { report, saved };
}

// A healer is there, as in a real workspace: what keeps it from starting is the bench, not its absence.
const workspace = async (name: string): Promise<string> => (await makeWorkspace(harness, name, { agents: { planner: {}, dev: {}, "workspace-healer": { tools: ["workspace.fix", "task.ask"] } } })).workspaceId;

beforeAll(async () => {
  harness = await createHarness({ clock });
  brain = { command: (type, input) => harness.admin.command(type as never, input as never), query: (type, input) => harness.admin.query(type as never, (input ?? {}) as never) };
  driver = await enrolRunner(harness, {
    planner: () => ({ output: { summary: "One task.", tasks: [{ title: "Do it", goal: "Do it.", agent: "dev", after: [] }] } }),
    dev: (turn) => { seen.push(Object.fromEntries(turn.offer.projects.map((project) => [project.name, project.baseCommit]))); return { result: "Done.", usage: { inputTokens: 1000, outputTokens: 100, microUsd: devCost } }; },
    checker,
  });
});
afterAll(() => harness.close());

describe("a suite of real work", () => {
  it("runs each task as a goal pinned to its commits and reports what the record says of it", async () => {
    const workspaceId = await workspace("Bench");
    seen.length = 0;
    const { report, saved } = await run(workspaceId, `${task("alpha", "repeat = 2")}${task("beta")}`, { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
    expect(report).toMatchObject({ partial: null, notRun: [], spentMicroUsd: 3 * devCost });
    expect(report.rows.map((row) => [row.task, row.repeat, row.state, row.verified, row.microUsd, row.decisions, row.stopped])).toEqual([
      ["alpha", 1, "done", true, devCost, 1, undefined], ["alpha", 2, "done", true, devCost, 1, undefined], ["beta", 1, "done", true, devCost, 1, undefined],
    ]);
    // Each goal planned, worked, checked its task and checked itself; a person confirmed its plan three minutes after it was asked.
    for (const row of report.rows) expect(row).toMatchObject({ attempts: 4, waitedMs: 180_000 });
    // The work started from the pinned commit; the project no task pinned is at its head.
    expect(seen).toEqual([{ shop: SHA, site: undefined }, { shop: SHA, site: undefined }, { shop: SHA, site: undefined }]);
    // The report is saved after each goal, so a run cut short still says what it spent.
    expect(saved.map((one) => one.rows.length)).toEqual([1, 2, 3, 3]);

    // The workspace ran it with the suite's projects, read-only, each verified by its own commands and the task's, and the task's limit.
    const toml = parse(written[0]!) as { project: Array<Record<string, unknown>>; limits: Record<string, unknown> };
    expect(toml.project.map((one) => [one["name"], one["access"], one["verify"]])).toEqual([["shop", "read", ["npm run lint", "npm test"]], ["site", "read", undefined]]);
    expect(toml.limits["goal_spend_usd"]).toBe(0.5);
    // Brain refuses runs past what the caps leave: 10 for the run, less the 0.8 spent before the last goal.
    expect(toml.limits["daily_spend_usd"]).toBeCloseTo(10, 5);

    // Insights works out the same headline: three verified goals over nine minutes waited.
    const kpis = (await harness.admin.query("insights", { workspaceId, days: 7 })).kpis;
    expect(kpis.find((one) => one.name === "attention")?.now).toEqual({ value: 3 / 9, part: 3, of: 9 });
    expect(kpis.find((one) => one.name === "cost-per-verified")?.now).toMatchObject({ value: devCost, of: 3 });
  });

  it("a goal's commits name projects of the workspace, and only a goal's own words are pinned", async () => {
    const workspaceId = await workspace("Pins");
    await expect(harness.admin.command("task.create", { workspaceId, goal: "Do it.", commits: { shop: SHA } })).rejects.toThrow("no project shop");
    const refused = (input: object) => harness.admin.command("task.create", { workspaceId, ...input } as never).then(() => "made", (e: Error & { problems?: Array<{ message: string }> }) => (e.problems ?? []).map((problem) => problem.message).join(" "));
    expect(await refused({ play: "anything", commits: { shop: SHA } })).toContain("not a Play");
    expect(await refused({ goal: "Do it.", commits: { shop: "main" } })).toContain("a full commit id");
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${(await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content}\n[[project]]\nname = "shop"\nrepo = "https://git.example/shop.git"\n` }] });
    // The same words on other commits are other work: neither goal is taken for the other.
    const one = await harness.admin.command("task.create", { workspaceId, goal: "Do it.", commits: { shop: SHA } });
    const two = await harness.admin.command("task.create", { workspaceId, goal: "Do it.", commits: { shop: OTHER } });
    const keys = harness.governor.gov.db.prepare("SELECT kind_key FROM tasks WHERE id IN (?, ?)").all(one.taskId, two.taskId) as Array<{ kind_key: string }>;
    expect(new Set(keys.map((row) => row.kind_key)).size).toBe(2);
    for (const id of [one.taskId, two.taskId]) await harness.admin.command("task.stop", { workspaceId, taskId: id });
    while (await driver.step()) { /* what stopping left */ }
  });

  it("stops a goal while it runs when the run reaches its cap, and reports the run as partial with what was not run", async () => {
    const workspaceId = await workspace("Capped");
    devCost = 700_000;
    const { report } = await run(workspaceId, `${task("alpha")}${task("beta")}${task("gamma")}`, { monthlyMicroUsd: 50 * USD, runMicroUsd: 1 * USD });
    devCost = 400_000;
    // The first goal cost 0.7 of the 1.0: 0.3 is left, less than the next task's 0.5, so the run ends before it starts.
    expect(report).toMatchObject({ partial: "run-cap", notRun: ["beta", "gamma"], spentMicroUsd: 700_000 });
    expect((await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks).toHaveLength(1);

    // With 0.6 left at the start, the goal starts and is stopped as soon as what it spent reaches the cap.
    const second = await workspace("Capped again");
    devCost = 700_000;
    const during = await run(second, `${task("alpha")}${task("beta")}`, { monthlyMicroUsd: 50 * USD, runMicroUsd: 0.6 * USD });
    devCost = 400_000;
    expect(during.report).toMatchObject({ partial: "run-cap", notRun: ["beta"], spentMicroUsd: 700_000 });
    expect(during.report.rows).toMatchObject([{ task: "alpha", state: "stopped", verified: false, stopped: "run-cap" }]);
  });

  it("starts nothing when what the month has left does not cover a task", async () => {
    const workspaceId = await workspace("Month");
    const { report, saved } = await run(workspaceId, task("alpha"), { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD }, 49.7 * USD);
    expect(report).toMatchObject({ partial: "month-cap", rows: [], notRun: ["alpha"], spentMicroUsd: 0 });
    expect(saved).toHaveLength(1);
    expect((await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks).toHaveLength(0);
  });

  it("runs with healing and learning off: a task that fails starts no goal the bench does not see", async () => {
    const workspaceId = await workspace("Failing");
    driver.script({ dev: () => ({ outcome: "failed", result: "", failure: { reason: "limit", detail: "Out of turns", infrastructure: false }, usage: { inputTokens: 10, outputTokens: 1, microUsd: 1000 } }) });
    const { report } = await run(workspaceId, task("alpha", "minutes = 60"), { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
    driver.script({ dev: (turn) => { seen.push(Object.fromEntries(turn.offer.projects.map((project) => [project.name, project.baseCommit]))); return { result: "Done.", usage: { inputTokens: 1000, outputTokens: 100, microUsd: devCost } }; } });
    // Its sub-task failed every attempt and waited for a person, who never came; no heal goal was started for it.
    expect(report.rows).toMatchObject([{ task: "alpha", verified: false, state: "stopped", stopped: "timeout" }]);
    const roots = (await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks;
    expect(roots.map((one) => one.title)).toEqual(["Bench fixture: alpha"]);
  });

  it("leaves the time its machine slept out of a task's minutes, and says that it slept", async () => {
    const workspaceId = await workspace("Asleep");
    sleeps = 4 * 3_600_000;
    const { report } = await run(workspaceId, task("alpha", "minutes = 60"), { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
    expect(report.rows).toMatchObject([{ task: "alpha", state: "done", sleptMs: 4 * 3_600_000 }]);
    expect(reportMarkdown(report, null)).toContain("alpha (240 minutes)");
  });

  it("stops a goal that waits for a person longer than its task's minutes, and counts the wait", async () => {
    const workspaceId = await workspace("Waiting");
    unanswered = "alpha";
    const { report } = await run(workspaceId, `${task("alpha", "minutes = 10")}${task("beta")}`, { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
    unanswered = "";
    // A goal over its time ends only itself: the next task runs.
    expect(report.partial).toBeNull();
    expect(report.rows[0]).toMatchObject({ task: "alpha", state: "stopped", verified: false, stopped: "timeout", decisions: 1 });
    expect(report.rows[0]!.waitedMs).toBeGreaterThanOrEqual(9 * 60_000);
    expect(report.rows[1]).toMatchObject({ task: "beta", state: "done", verified: true });
  });

  it("writes brain.toml back as it found it, and never raises a cap of the day the admin set lower", async () => {
    const workspaceId = await workspace("Kept");
    const before = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    const own = `${before}\n[limits]\ndaily_spend_usd = 2\n`;
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: own }] });
    await run(workspaceId, task("alpha"), { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
    expect((parse(written[0]!) as { limits: Record<string, unknown> }).limits["daily_spend_usd"]).toBe(2);
    expect((await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content).toBe(own);
  });

  it("asked to end, stops the goal under way, counts what it spent and says the run was cut short", async () => {
    const workspaceId = await workspace("Interrupted");
    const before = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    const { report, saved } = await run(workspaceId, `${task("alpha")}${task("beta")}`, { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD }, 0, { after: 1 });
    expect(report).toMatchObject({ partial: "interrupted", notRun: ["beta"], rows: [{ task: "alpha", state: "stopped", stopped: "interrupted" }] });
    expect(report.spentMicroUsd).toBe(report.rows[0]!.microUsd);
    expect(saved.at(-1)).toEqual(report);
    expect((await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content).toBe(before);
  });
});
