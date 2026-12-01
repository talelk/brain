import { writeFileSync } from "node:fs";
import { describe, test } from "vitest";
import { windowFacts } from "../../apps/governor/src/reader/kpis";
import { kpisOf, type WindowFacts } from "../../apps/governor/src/tasks/kpi";
import type { Bench, Measures, Scenario } from "./scenario";
import { SCENARIOS } from "./scenarios";

/**
 * Runs the scenarios `scripts/bench.ts` asked for (`BRAIN_BENCH`, a list of ids; all when empty), each as a test of its own, and writes
 * what they came to, with the outcome measures of the record they left, to the file `BRAIN_BENCH_OUT` names.
 */
const wanted = (process.env["BRAIN_BENCH"] ?? "").split(",").filter(Boolean);
const deterministicOnly = process.env["BRAIN_BENCH_DETERMINISTIC"] === "1";
const chosen = SCENARIOS.filter((one) => (wanted.length === 0 || wanted.includes(one.id)) && (!deterministicOnly || one.deterministic));

export interface Ran { readonly id: string; readonly title: string; readonly required: string; readonly method: string; readonly status: "pass" | "fail" | "not yet supported" | "not run"; readonly reason?: string; readonly measures: Measures; readonly seconds: number }
const results: Ran[] = [];
const facts: WindowFacts[] = [];
const bench: Bench = {
  record(harness) {
    const { db } = harness.governor.gov;
    const ids = (db.prepare("SELECT id FROM workspaces").all() as Array<{ id: string }>).map((row) => row.id);
    facts.push(windowFacts(db, ids, 0, Number.MAX_SAFE_INTEGER));
  },
};
const together = (): WindowFacts => ({
  goals: facts.flatMap((one) => one.goals), trials: facts.flatMap((one) => one.trials),
  capabilities: facts.reduce((sum, one) => sum + one.capabilities, 0), patterns: facts.reduce((sum, one) => sum + one.patterns, 0),
});
const write = (): void => {
  const all = SCENARIOS.map((scenario): Ran => results.find((one) => one.id === scenario.id) ?? { ...said(scenario), status: "not run", reason: chosen.includes(scenario) ? "it did not come to an end" : "not asked for", measures: {}, seconds: 0 });
  const out = process.env["BRAIN_BENCH_OUT"];
  if (out) writeFileSync(out, `${JSON.stringify({ scenarios: all, kpis: kpisOf(together(), { goals: [], capabilities: 0, patterns: 0, trials: [] }).map((one) => ({ name: one.name, ...one.now })) }, null, 2)}\n`);
};
const said = (scenario: Scenario): Pick<Ran, "id" | "title" | "required" | "method"> => ({ id: scenario.id, title: scenario.title, required: scenario.required, method: scenario.method });

describe("Brain Reliability Benchmark", () => {
  for (const scenario of chosen) {
    test(scenario.id, { timeout: 180_000 }, async () => {
      const from = performance.now();
      const done = (more: Pick<Ran, "status" | "measures"> & { reason?: string }): void => { results.push({ ...said(scenario), ...more, seconds: Math.round((performance.now() - from) / 100) / 10 }); write(); };
      try {
        const result = await scenario.run(bench);
        if ("unsupported" in result) done({ status: "not yet supported", reason: result.unsupported, measures: result.measures ?? {} });
        else done({ status: "pass", measures: result.measures });
      } catch (error) {
        done({ status: "fail", reason: error instanceof Error ? error.message : String(error), measures: {} });
        throw error;
      }
    });
  }
});
