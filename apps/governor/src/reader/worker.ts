import { parentPort, workerData } from "node:worker_threads";
import { openReadOnly } from "../db";
import { newLogCheck, verifyOn, type LogCheck } from "../trust/audit";
import { archivedGoals, proofBytes } from "./held";
import { computeInsights, type InsightsAsked } from "./insights";
import { packWork } from "./scores";

/**
 * The reads that grow with history, done beside the Governor so that it goes on answering (docs/architecture.md section 5): verifying the
 * audit log, Insights, and what Health says of a workspace's proofs and archived goals. It has its own read-only connection and writes
 * nothing. Jobs run one after another, in the order they are asked.
 */
const { dataDir, carried } = workerData as { readonly dataDir: string; readonly carried?: LogCheck };
const db = openReadOnly(dataDir);
/** The time of the Governor that asked, by its clock. */
let now = 0;

/** The verification the next pass goes on from, handed from a thread that ended to the next; a pass over the whole log replaces it. */
let log = carried;

const jobs = {
  verify: ({ whole }: { readonly whole: boolean }) => {
    if (whole || !log) log = newLogCheck();
    return verifyOn(db, log);
  },
  insights: (asked: InsightsAsked) => computeInsights(db, asked, now),
  packWork: ({ since }: { readonly since: number }) => packWork(db, since),
  workspaceHeld: ({ workspaceId }: { readonly workspaceId: string }) => ({ proofBytes: proofBytes(db, workspaceId), archived: archivedGoals(db, workspaceId) }),
};

export type Jobs = typeof jobs;
export interface Asked { readonly id: number; readonly job: keyof Jobs; readonly input: unknown; readonly now: number }
export type Answered = { readonly id: number; readonly output: unknown } | { readonly id: number; readonly error: string };
/** Asked of a thread that is to end: it hands back the verification it holds. */
export interface Ending { readonly end: true }
export interface Ended { readonly carried: LogCheck | undefined }

parentPort?.on("message", (asked: Asked | Ending) => {
  if ("end" in asked) { parentPort?.postMessage({ carried: log } satisfies Ended); return; }
  now = asked.now;
  try {
    parentPort?.postMessage({ id: asked.id, output: (jobs[asked.job] as (input: unknown) => unknown)(asked.input) } satisfies Answered);
  } catch (error) {
    parentPort?.postMessage({ id: asked.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) } satisfies Answered);
  }
});
