import type { Kpi, KpiName } from "@brain/contracts";
import { describe, expect, test } from "vitest";
import { isUnplanned, kpisOf, peopleOf, type GoalFacts, type WindowFacts } from "../../apps/governor/src/tasks/kpi";

/** The outcome measures (docs/model.md, "Outcome measures") as a function of facts: exact values, and never zero for what cannot be measured. */
const goal = (more: Partial<GoalFacts> = {}): GoalFacts => ({
  kind: "goal", withdrawn: false, state: "done", verified: true, criteria: null, microUsd: 0, tokens: 0, wastedTokens: 0, unpriced: false, interrupted: false,
  unplanned: 0, planned: 0, sentBack: false, waitedMs: 0, cpuHours: 0, gbHours: 0, ...more,
});
const window = (goals: readonly GoalFacts[], more: Partial<WindowFacts> = {}): WindowFacts => ({ goals, capabilities: 0, patterns: 0, trials: [], ...more });
const nothing = window([]);
const of = (list: readonly Kpi[], name: KpiName) => list.find((one) => one.name === name)!.now;

describe("the outcome measures", () => {
  test("are eleven, in one order, and an empty record measures none of them", () => {
    const empty = kpisOf(nothing, nothing);
    expect(empty.map((one) => one.name)).toEqual(["verified-success", "cost-per-verified", "attention", "recovery", "wasted", "intervention", "autonomous", "capitalization", "learning", "resource", "evidence"]);
    expect(empty.flatMap((one) => [one.now, one.before]).map((figure) => figure.value)).toEqual(Array.from({ length: 22 }, () => null));
    expect(empty.map((one) => one.now.missing)).toEqual(["no-goals", "no-goals", "no-goals", "no-goals", "no-usage", "no-goals", "no-goals", "no-patterns", "no-trials", "no-goals", "no-criteria"]);
  });

  test("count what was attempted: Brain's upkeep is no goal but costs, and a goal a person stopped was not attempted to the end", () => {
    const kpis = kpisOf(window([
      goal({ microUsd: 300, tokens: 30 }),
      goal({ state: "failed", verified: false, microUsd: 100, tokens: 10, sentBack: true }),
      goal({ state: "stopped", verified: false, withdrawn: true, microUsd: 50, tokens: 5 }),
      goal({ kind: "upkeep", verified: true, microUsd: 50, tokens: 5 }),
    ]), nothing);
    expect(of(kpis, "verified-success")).toEqual({ value: 0.5, part: 1, of: 2, sentBack: 0.5 });
    // All of what was spent, over the verified goals.
    expect(of(kpis, "cost-per-verified")).toEqual({ value: 500, of: 1 });
  });

  test("leave out of the verification measures a goal whose record does not say whether it was verified", () => {
    const kpis = kpisOf(window([goal({ verified: null }), goal()]), window([goal({ verified: null })]));
    expect(of(kpis, "verified-success")).toMatchObject({ value: 1, of: 1 });
    expect(kpis[0]!.before).toEqual({ value: null, missing: "no-goals" });
  });

  test("say a real nothing as a number and a missing input as not measured", () => {
    const failed = kpisOf(window([goal({ state: "failed", verified: false, tokens: 100 })]), nothing);
    expect(of(failed, "verified-success").value).toBe(0);
    expect(of(failed, "wasted").value).toBe(0);
    expect(of(failed, "autonomous").value).toBe(0);
    expect(of(failed, "cost-per-verified")).toEqual({ value: null, missing: "no-verified" });
    expect(of(failed, "intervention")).toEqual({ value: null, missing: "no-verified" });
    expect(of(failed, "recovery")).toEqual({ value: null, missing: "no-interrupted" });
    // Work that used tokens but no price costs an unknown amount, not nothing; work that used no model cost none that can be told.
    expect(of(kpisOf(window([goal({ tokens: 100, unpriced: true })]), nothing), "cost-per-verified")).toEqual({ value: null, missing: "no-price" });
    expect(of(kpisOf(window([goal()]), nothing), "cost-per-verified")).toEqual({ value: null, missing: "no-usage" });
    expect(of(kpisOf(window([goal({ tokens: 100, microUsd: 10 }), goal({ tokens: 5, unpriced: true })]), nothing), "cost-per-verified")).toEqual({ value: 5, of: 2, unpriced: true });
  });

  test("count verified goals per minute the goals waited for a person, of the goals whose proof says how long", () => {
    const kpis = kpisOf(window([
      goal({ waitedMs: 120_000 }),
      goal({ waitedMs: 0 }),
      goal({ state: "failed", verified: false, waitedMs: 180_000 }),
      // Its proof was written before proofs said how long a goal waited: it counts on neither side.
      goal({ waitedMs: null }),
    ]), nothing);
    expect(of(kpis, "attention")).toEqual({ value: 2 / 5, part: 2, of: 5 });
    // Goals no person was asked about: there is no minute to divide by, which is not shown as a number.
    expect(of(kpisOf(window([goal()]), nothing), "attention")).toEqual({ value: null, missing: "no-wait" });
    expect(of(kpisOf(window([goal({ state: "failed", verified: false, waitedMs: 60_000 })]), nothing), "attention")).toEqual({ value: null, missing: "no-verified" });
    // A goal that waited seconds counts as one minute: the measure does not run to hundreds on a short wait.
    expect(of(kpisOf(window([goal({ waitedMs: 4_000 })]), nothing), "attention")).toEqual({ value: 1, part: 1, of: 1 });
  });

  test("tell from the changes of state how often a person was asked and how long the goal waited for one", () => {
    const change = (task: string, to: string, from: string, at: number, need?: string) => ({ task, to, from, at, ...(need ? { need } : {}) });
    expect(peopleOf([], 100)).toEqual({ asked: 0, waitedMs: 0 });
    expect(peopleOf([
      change("a", "needs_you", "running", 0, "confirm-plan"), change("a", "running", "needs_you", 60_000),
      // A need of another kind while it still needs a person is another decision, and the same kind again is not.
      change("b", "needs_you", "running", 30_000, "check"), change("b", "needs_you", "needs_you", 40_000, "check"), change("b", "needs_you", "needs_you", 50_000, "answer"), change("b", "done", "needs_you", 90_000),
      // One that never ended waits until the goal ended.
      change("c", "needs_you", "running", 200_000, "answer"),
    ], 260_000)).toEqual({ asked: 4, waitedMs: 90_000 + 60_000 });
  });

  test("measure recovery, waste, decisions, autonomy and the evidence of the criteria", () => {
    const kpis = kpisOf(window([
      goal({ interrupted: true, tokens: 900, wastedTokens: 90, criteria: { met: 2, total: 2 } }),
      goal({ interrupted: true, state: "failed", verified: false, tokens: 100, wastedTokens: 10, unplanned: 3, criteria: { met: 0, total: 2 } }),
      goal({ unplanned: 1, planned: 2 }),
      goal({ planned: 1 }),
    ]), nothing);
    expect(of(kpis, "recovery")).toEqual({ value: 0.5, part: 1, of: 2 });
    expect(of(kpis, "wasted")).toEqual({ value: 0.1, part: 100, of: 1000 });
    // Four unplanned decisions over three verified goals; the planned ones are said beside them.
    expect(of(kpis, "intervention")).toEqual({ value: 4 / 3, part: 4, of: 3, planned: 3 });
    expect(of(kpis, "autonomous")).toEqual({ value: 0.5, part: 2, of: 4 });
    expect(of(kpis, "evidence")).toEqual({ value: 0.5, part: 2, of: 4 });
  });

  test("measure capabilities per recurring work, what tried changes did and what the reserved resources came to", () => {
    const kpis = kpisOf(window([goal({ cpuHours: 0.5, gbHours: 0.25 }), goal({ state: "failed", verified: false, cpuHours: 0.5, gbHours: 0.75 })], {
      capabilities: 3, patterns: 2,
      trials: [{ candidate: { passed: 3, runs: 4 }, baseline: { passed: 1, runs: 4 } }, { candidate: { passed: 0, runs: 0 }, baseline: { passed: 0, runs: 0 } }],
    }), nothing);
    expect(of(kpis, "capitalization")).toEqual({ value: 1.5, part: 3, of: 2 });
    expect(of(kpis, "learning")).toEqual({ value: 0.5, of: 1 });
    expect(of(kpis, "resource")).toEqual({ value: 1, perGbHour: 1, of: 1 });
    expect(of(kpisOf(window([goal()]), nothing), "resource")).toEqual({ value: null, missing: "no-reservations" });
    expect(of(kpisOf(window([goal()], { patterns: 4 }), nothing), "capitalization").value).toBe(0);
  });

  test("count a decision as unplanned only when the work was not set up to ask it", () => {
    for (const asked of [{ kind: "answer" }, { kind: "failed-subtask" }, { kind: "reconcile" }, { kind: "checkpoint", reason: "budget" }, { kind: "checkpoint", reason: "stalled" },
      { kind: "confirm-plan", stalled: true }, { kind: "check", reviewer: "checker" }, { kind: "check", found: true }, { kind: "judge", judge: "critic" }] as const) expect(isUnplanned(asked)).toBe(true);
    for (const asked of [{ kind: "approval" }, { kind: "sign-off" }, { kind: "checkpoint", reason: "scheduled" }, { kind: "confirm-plan" },
      { kind: "check", reviewer: null }, { kind: "check", reviewer: "person" }, { kind: "judge", judge: "person" }, { kind: "judge", judge: null }] as const) expect(isUnplanned(asked)).toBe(false);
  });
});
