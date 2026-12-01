import { parentPort, workerData } from "node:worker_threads";
import type { AuditVerifyResult } from "@brain/contracts";
import { openReadOnly } from "../db";
import { runsOf } from "../tasks/stats";
import { newLogCheck, verifying, type LogCheck } from "../trust/audit";
import { archivedGoals, proofBytes } from "./held";
import { computeInsights, type InsightsAsked } from "./insights";
import { computeKpis } from "./kpis";
import { packWork } from "./scores";

/**
 * The reads that grow with history, done beside the Governor so that it goes on answering (docs/architecture.md section 5): verifying the
 * audit log, Insights, what Health says of a workspace's proofs and archived goals, and the work scorecards are made of. It has read-only
 * connections of its own and writes nothing. A verification has one to itself and is set aside every few thousand events for whatever else
 * is asked, so that nothing waits for the length of the log; verifications themselves run one after another.
 */
const { dataDir, carried } = workerData as { readonly dataDir: string; readonly carried?: LogCheck };
const db = openReadOnly(dataDir);
/** The verification's own connection: it holds one state of the database until it ends. */
const checked = openReadOnly(dataDir);
/** The time of the Governor that asked, by its clock. */
let now = 0;

/** The verification the next pass goes on from, handed from a thread that ended to the next; a pass over the whole log replaces it. */
let log = carried;

/** The verification under way, which the next one follows. */
let last: Promise<unknown> = Promise.resolve();
async function pass(whole: boolean): Promise<AuditVerifyResult> {
  if (whole || !log) log = newLogCheck();
  const steps = verifying(checked, log);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await new Promise((done) => setImmediate(done));
  }
}

const jobs = {
  verify: ({ whole }: { readonly whole: boolean }): Promise<AuditVerifyResult> => {
    const next = last.then(() => pass(whole));
    last = next.catch(() => undefined);
    return next;
  },
  insights: (asked: InsightsAsked) => computeInsights(db, asked, now),
  kpis: ({ ids, since, earlier }: { readonly ids: readonly string[]; readonly since: number; readonly earlier: number }) => computeKpis(db, ids, since, earlier),
  packWork: ({ since }: { readonly since: number }) => packWork(db, since),
  agentRuns: ({ workspaceId, agents }: { readonly workspaceId: string; readonly agents: readonly string[] }) => agents.map((agent) => runsOf(db, workspaceId, agent, now)),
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
  new Promise((done) => done((jobs[asked.job] as (input: unknown) => unknown)(asked.input))).then(
    (output) => parentPort?.postMessage({ id: asked.id, output } satisfies Answered),
    (error: unknown) => parentPort?.postMessage({ id: asked.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) } satisfies Answered),
  );
});
