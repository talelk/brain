import type { CaseLast, Digest, PackEvaluation, ProposalOutcome } from "@brain/contracts";
import type { Db } from "../db";
import type { TaskRow } from "../tasks/store";

/** What evaluations came to, read from the audit log (`eval.finished`, `pack.evaluated`) and the runs that are still under way. */

/** The runs of a workspace that have not ended: the goals marked as holding their own report. Read along `tasks_workspace_state`. */
const openRuns = (db: Db, workspaceId: string): TaskRow[] =>
  db.prepare("SELECT * FROM tasks INDEXED BY tasks_workspace_state WHERE workspace_id=? AND state IN ('waiting','ready','running','needs_you') AND parent_id IS NULL AND created_by = 'eval:' || id ORDER BY rowid").all(workspaceId) as TaskRow[];
/** One case a proposal is tried on. `recorded` is how it did without the change, where the record says; else it is run on `base`. */
export interface TriedCase { readonly name: string; readonly title: string; readonly source?: "failed" | "succeeded"; readonly recorded?: ProposalOutcome }
/**
 * What the run of a proposal tries it on: the snapshot without the change (`base`; none where there was nothing before it), the cases, and why
 * not all of it could be tried: the files would not load (`unreadable`), or the change itself breaks them (`invalid`).
 */
export interface ProposalSpec { readonly base?: Digest; readonly tried: readonly TriedCase[]; readonly invalid?: string; readonly unreadable?: string; /** The script tools whose files the change adds or alters: it is approved only once each one's `test.sh` passed. */ readonly mustProve?: readonly string[]; /** The tools whose `test.sh` the change rewrites. */ readonly retested?: readonly string[]; /** The change rewrites an agent that judges the trial's work, or a step's `sample` or an agent's `started_by`, which no replay meets. */ readonly judges?: true; /** The change rewrites the planner. */ readonly planner?: true }
export interface RunSpec { readonly pack?: string; readonly contentDigest?: Digest; readonly cases: readonly string[]; readonly proposal?: ProposalSpec }
export const specOf = (run: Pick<TaskRow, "inputs_json">): RunSpec => (JSON.parse(run.inputs_json ?? "{}") as { evaluation?: RunSpec }).evaluation ?? { cases: [] };

/** The latest result of each case of a workspace: of a run under way, else of the last one that ended. */
export function lastCases(db: Db, workspaceId: string): ReadonlyMap<string, CaseLast> {
  const last = new Map<string, CaseLast>();
  // What tries a proposal runs on files the workspace does not have: it says nothing of how its cases stand.
  for (const run of openRuns(db, workspaceId)) if (!specOf(run).proposal) for (const name of specOf(run).cases) last.set(name, { run: run.id, state: "running", passed: 0, runs: 0, at: run.created_at_ms });
  const rows = db.prepare("SELECT payload_json AS payload, created_at_ms AS at FROM events WHERE subject=? AND type='eval.finished' ORDER BY seq DESC LIMIT 100").all(`workspace:${workspaceId}`) as Array<{ payload: string; at: number }>;
  for (const row of rows) {
    const { run, cases, proposal } = JSON.parse(row.payload) as { run: string; cases: Array<{ name: string; runs: number; passed: number }>; proposal?: true };
    if (proposal) continue;
    for (const one of cases) if (!last.has(one.name)) last.set(one.name, { run, state: one.passed === one.runs ? "passed" : "failed", passed: one.passed, runs: one.runs, at: row.at });
  }
  return last;
}

/**
 * How a case did on exactly the snapshot `digest`, from the latest evaluation that ran it there to its end (a proposal's runs of the files
 * without its change among them): what a proposal made on that snapshot compares with, without running it again.
 */
export function baselineOf(db: Db, workspaceId: string, digest: Digest, name: string): ProposalOutcome | undefined {
  const rows = db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='eval.finished' ORDER BY seq DESC LIMIT 100").all(`workspace:${workspaceId}`) as Array<{ payload: string }>;
  for (const row of rows) {
    type Ran = ReadonlyArray<{ name: string; runs: number; passed: number; tokens: number; microUsd: number }>;
    const payload = JSON.parse(row.payload) as { digest: Digest; cases: Ran; base?: Digest; baseline?: Ran };
    const found = (payload.digest === digest ? payload.cases : payload.base === digest ? payload.baseline : undefined)?.find((one) => one.name === name && one.runs > 0);
    if (found) return { state: found.passed === found.runs ? "passed" : "failed", runs: found.runs, passed: found.passed, tokens: found.tokens, microUsd: found.microUsd, recorded: true };
  }
  return undefined;
}

export interface Evaluated { readonly run: string; readonly contentDigest: Digest; readonly passed: number; readonly failed: number; readonly at: number }
/** The latest test of a pack that came to its end, or with `digest` the latest of exactly that content. */
export function evaluatedPack(db: Db, pack: string, digest?: Digest): Evaluated | undefined {
  const row = db.prepare(`SELECT payload_json AS payload, created_at_ms AS at FROM events WHERE subject=? AND type='pack.evaluated' AND (? IS NULL OR json_extract(payload_json, '$.contentDigest') = ?) ORDER BY seq DESC LIMIT 1`)
    .get(`pack:${pack}`, digest ?? null, digest ?? null) as { payload: string; at: number } | undefined;
  return row ? { ...(JSON.parse(row.payload) as Omit<Evaluated, "at">), at: row.at } : undefined;
}

/** A pack's test as the Packs tab says it: the one under way, else the latest that ended. `digest`: what a release would hold now. */
export function packEvaluation(db: Db, adminId: string, pack: string, digest: Digest | undefined): PackEvaluation | undefined {
  const running = openRuns(db, adminId).findLast((run) => specOf(run).pack === pack);
  if (running) return { run: running.id, state: "running", passed: 0, failed: 0, current: specOf(running).contentDigest === digest, at: running.created_at_ms };
  const done = evaluatedPack(db, pack);
  return done ? { run: done.run, state: done.failed > 0 ? "failed" : "passed", passed: done.passed, failed: done.failed, current: done.contentDigest === digest, at: done.at } : undefined;
}
