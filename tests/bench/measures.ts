import { strictEqual } from "node:assert/strict";
import { casPath } from "../../apps/governor/src/trust/artifacts";
import { db, harness, runs, takeBack, cost, lostTokens, startRunner } from "../e2e/world";

/** What several scenarios measure of the world they ran in, from the Governor's record and the marks the tools left. */

/** What the runs a scenario cut cost: how many were cut, how many of their attempts still came to an end of their own, and the tokens lost. */
export function cuts(name: string): { interrupted: number; attempts: number; recovered: number; lostTokens: number } {
  const entry = cost.get(name) ?? { interrupted: 0, attempts: new Set<string>() };
  const attempts = [...entry.attempts];
  const recovered = attempts.filter((id) => db().prepare("SELECT 1 FROM attempts WHERE id=? AND state IN ('succeeded','held')").get(id)).length;
  return { interrupted: entry.interrupted, attempts: attempts.length, recovered, lostTokens: attempts.reduce((sum, id) => sum + lostTokens(id), 0) };
}

/**
 * How often the effects of these marks were carried out beyond once: counted from the marks the tools wrote each time they ran, never from
 * what was asked. Each name must have run.
 */
export function duplicates(...names: string[]): number {
  return names.reduce((sum, name) => {
    const times = runs(name).length;
    strictEqual(times > 0, true, `${name} never ran`);
    return sum + times - 1;
  }, 0);
}

/** The audit log verified from its first event. */
export async function auditHolds(): Promise<void> {
  strictEqual((await harness.admin.query("audit.verify", {})).ok, true, "the audit log does not verify");
}

/** Flips one byte of what the store holds under a digest. */
export function pathOf(digest: string): string { return casPath(harness.dataDir, digest as `sha256:${string}`); }

/** Runs one attempt on a runner that is expected to die in it, and takes the work back as the Governor would. */
export async function dieOnce(name: string, options: Parameters<typeof startRunner>[0] = {}): Promise<void> {
  const runner = await startRunner(options);
  strictEqual((await runner.run()).died, true, "the runner did not die");
  takeBack(name);
}
