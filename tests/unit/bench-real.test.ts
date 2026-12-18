import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import { capsOf, headlineOf, leftOf, readSuite, reportMarkdown, spentThisMonth, workspaceToml, type Report, type Row } from "../../scripts/bench/real";

/** The pure parts of the real-work benchmark (docs/architecture.md section 1, "The real-work benchmark"): the suite, the caps, the report. */
const example = readFileSync(new URL("../../scripts/bench/suites/example.toml", import.meta.url), "utf8");
const USD = 1_000_000;

describe("a suite", () => {
  test("the example is three tasks on public repositories, each pinned to a full commit", () => {
    const suite = readSuite(example);
    expect(suite.task.map((one) => one.name)).toEqual(["camelcase-separators", "ms-fractional-units", "escape-dash-in-class"]);
    for (const task of suite.task) {
      expect(Object.values(task.commits).every((sha) => /^[0-9a-f]{40}$/u.test(sha))).toBe(true);
      expect(task.expect.verify.length + task.expect.acceptance.length).toBeGreaterThan(0);
    }
    expect(suite.project.every((one) => one.repo.startsWith("https://github.com/") && one.credential === undefined)).toBe(true);
  });

  test("is refused when a task pins nothing, names a project the suite lacks, or has no cost limit", () => {
    const head = 'name = "s"\nworkspace = "w"\n[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\n';
    const sha = "a".repeat(40);
    expect(() => readSuite(`${head}[[task]]\nname = "t"\ngoal = "g"\ncommits = {}\n[task.expect]\nmax_usd = 1\n`)).toThrow("pins at least one project");
    expect(() => readSuite(`${head}[[task]]\nname = "t"\ngoal = "g"\ncommits = { site = "${sha}" }\n[task.expect]\nmax_usd = 1\n`)).toThrow("the project site, which the suite does not declare");
    expect(() => readSuite(`${head}[[task]]\nname = "t"\ngoal = "g"\ncommits = { shop = "${sha}" }\n[task.expect]\n`)).toThrow("max_usd");
    expect(() => readSuite(`${head}[[task]]\nname = "t"\ngoal = "g"\ncommits = { shop = "main" }\n[task.expect]\nmax_usd = 1\n`)).toThrow("a full commit id");
  });
});

describe("the caps", () => {
  test("nothing runs without a monthly and a per-run cap, and a run may not be allowed more than the month", () => {
    expect(() => capsOf({ BRAIN_BENCH_RUN_USD: "5" })).toThrow("BRAIN_BENCH_MONTHLY_USD is not set");
    expect(() => capsOf({ BRAIN_BENCH_MONTHLY_USD: "50" })).toThrow("BRAIN_BENCH_RUN_USD is not set");
    expect(() => capsOf({ BRAIN_BENCH_MONTHLY_USD: "0", BRAIN_BENCH_RUN_USD: "5" })).toThrow("above 0");
    expect(() => capsOf({ BRAIN_BENCH_MONTHLY_USD: "fifty", BRAIN_BENCH_RUN_USD: "5" })).toThrow("above 0");
    expect(() => capsOf({ BRAIN_BENCH_MONTHLY_USD: "5", BRAIN_BENCH_RUN_USD: "10" })).toThrow("more than");
    expect(capsOf({ BRAIN_BENCH_MONTHLY_USD: "50", BRAIN_BENCH_RUN_USD: "10" })).toEqual({ monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD });
  });

  test("the month counts every report of this UTC month, and a run may spend the least of what both caps leave", () => {
    const now = Date.UTC(2026, 11, 18);
    expect(spentThisMonth([{ at: "2026-12-01T00:00:00.000Z", spentMicroUsd: 3 * USD }, { at: "2026-12-11T09:00:00.000Z", spentMicroUsd: 4 * USD }, { at: "2026-11-30T23:59:59.000Z", spentMicroUsd: 9 * USD }], now)).toBe(7 * USD);
    const caps = { monthlyMicroUsd: 50 * USD, runMicroUsd: 10 * USD };
    expect(leftOf(caps, 0, 2 * USD)).toBe(8 * USD);
    expect(leftOf(caps, 45 * USD, 2 * USD)).toBe(3 * USD);
  });
});

describe("the workspace of a task", () => {
  test("holds the suite's projects read-only, verified by their commands and the task's, the task's goal limits, no upkeep and the caps' day; the rest is kept", () => {
    const suite = readSuite(example);
    const task = suite.task[1]!;
    const before = 'name = "Bench"\npacks = ["base"]\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "m"\nkey = "secret:model"\n[[project]]\nname = "ms"\nrepo = "https://example.com/old.git"\n[[project]]\nname = "own"\nrepo = "https://example.com/own.git"\n[limits]\ndaily_spend_usd = 20\n';
    const after = parse(workspaceToml(before, suite, task, 7.5)) as { model: unknown[]; project: Array<Record<string, unknown>>; limits: Record<string, unknown>; healing: unknown; learning: unknown };
    expect(after.model).toHaveLength(1);
    expect(after.project.map((one) => one["name"])).toEqual(["own", "camelcase", "ms", "escape-string-regexp"]);
    expect(after.project.find((one) => one["name"] === "ms")).toMatchObject({ repo: "https://github.com/vercel/ms.git", access: "read", verify: ["corepack pnpm run test:nodejs"] });
    expect(after.project.find((one) => one["name"] === "camelcase")?.["verify"]).toBeUndefined();
    // Brain's own day cap is what the bench's caps leave; no heal or learning goal spends outside them or changes the agents mid-suite.
    expect(after.limits).toEqual({ daily_spend_usd: 7.5, goal_spend_usd: 2, goal_tokens: 0 });
    expect(after.healing).toEqual({ mode: "off" });
    expect(after.learning).toEqual({ mode: "off", auto_accept: false });
  });
});

describe("the report", () => {
  const row = (more: Partial<Row>): Row => ({ task: "a", repeat: 1, goalId: "t_1", state: "done", verified: true, attempts: 3, microUsd: USD, unpriced: false, wallMs: 600_000, decisions: 1, waitedMs: 120_000, ...more });
  const report = (rows: Row[], more: Partial<Report> = {}): Report => ({ suite: "s", at: "2026-12-18T09:00:00.000Z", brain: "https://brain.example", commit: "abc", caps: { monthlyUsd: 50, runUsd: 10, monthSpentBeforeUsd: 0 }, spentMicroUsd: rows.reduce((t, one) => t + one.microUsd, 0), partial: null, rows, notRun: [], ...more });

  test("its headline is verified goals per person-minute waited, the success rate and the cost per verified goal", () => {
    expect(headlineOf([row({}), row({ task: "b", verified: false, state: "failed", waitedMs: 240_000 }), row({ task: "c", waitedMs: 0, decisions: 0 })])).toEqual({
      goals: 3, verified: 2, successRate: 2 / 3, costPerVerifiedMicroUsd: 1.5 * USD, decisions: 2, waitedMinutes: 6, verifiedPerPersonMinute: 2 / 6,
    });
    // No minute waited is not a number to divide by, and nothing verified has no cost per verified goal.
    expect(headlineOf([row({ waitedMs: 0 })]).verifiedPerPersonMinute).toBeNull();
    expect(headlineOf([row({ verified: false })])).toMatchObject({ costPerVerifiedMicroUsd: null, verifiedPerPersonMinute: null });
    expect(headlineOf([row({ microUsd: 0 })]).costPerVerifiedMicroUsd).toBeNull();
  });

  test("says what changed since the suite's previous report, and that a partial run stopped and why", () => {
    const before = report([row({}), row({ task: "b", verified: true })], { at: "2026-12-11T09:00:00.000Z" });
    const now = report([row({ microUsd: 2 * USD }), row({ task: "b", verified: false, state: "failed" })], { partial: "run-cap", notRun: ["c"] });
    const text = reportMarkdown(now, before);
    expect(text).toContain("# Real-work benchmark: s, 2026-12-18");
    expect(text).toContain("**Partial**: the run stopped because the run reached BRAIN_BENCH_RUN_USD; 1 not run.");
    expect(text).toContain("| Success rate (verified goals) | 50% (1 of 2) | 100% (2 of 2) |");
    expect(text).toContain("| Verified per person-minute waited | 0.25 | 0.5 |");
    expect(text).toContain("| b | t_1 | no (was yes) |");
    expect(text).toContain("$2.0000 (was $1.0000, up)");
    expect(text).toContain("Not run: c.");
    expect(reportMarkdown(now, null)).toContain("| Spent | $3.0000 | no earlier report |");
  });
});
