import { log } from "./log";

/**
 * A Governor that is starved says so (docs/architecture.md section 9): a timer or a transaction that took over a second is logged and
 * counted, and `/metrics` gives the counts. A transaction holds the one writer and the process for all of its time.
 */
const SLOW_MS = 1000;
export type SlowKind = "timer" | "transaction";
const counts: Record<SlowKind, number> = { timer: 0, transaction: 0 };

export function noteSlow(kind: SlowKind, name: string, ms: number): void {
  if (ms <= SLOW_MS) return;
  counts[kind] += 1;
  log("warn", "governor.slow", { kind, name, ms: Math.round(ms) });
}

/** How many of each kind were slow since the process started. */
export const slowCounts = (): Readonly<Record<SlowKind, number>> => counts;
