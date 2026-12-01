import type { Harness } from "../core/harness";
import { closeWorld, harness as world, openWorld } from "../e2e/world";

/**
 * One scenario of the Brain Reliability Benchmark (docs/wiki/reliability-benchmark.md): what a governed long-running agent has to
 * demonstrate, how it is put to the test, and what was measured. The words are engine-neutral, so that another system can be put to the
 * same test by whoever runs it; this repository runs Brain only. No paid model is called and time is simulated: the model is a script, and
 * a clock is moved forward by hand.
 */
export interface Scenario {
  readonly id: string;
  /** The scenario's name and what it has to demonstrate, as the benchmark's table names them. */
  readonly title: string;
  readonly required: string;
  /** Set-up, injected fault and assertions, said without Brain's words where another system could be tested the same way. */
  readonly method: string;
  /** Runs the same way on any machine with Node and Git, with no container, network or model: such a scenario runs in CI. */
  readonly deterministic: boolean;
  run(bench: Bench): Promise<Result>;
}

/** What a scenario came to: what it measured, or why it cannot be shown yet. A failed assertion is thrown. */
export type Result = { readonly measures: Measures } | { readonly unsupported: string; readonly measures?: Measures };
export type Measures = Readonly<Record<string, number | string>>;

export interface Bench {
  /** Adds a Governor's record to what the outcome measures of the run are worked out from. Called before the Governor is closed. */
  record(harness: Harness): void;
}

/** Runs a scenario's body in a world of its own (tests/e2e/world.ts), whose record is counted before it ends. */
export async function inWorld(bench: Bench, body: () => Promise<Result>): Promise<Result> {
  await openWorld();
  try {
    const result = await body();
    bench.record(world);
    return result;
  } finally { await closeWorld(); }
}
