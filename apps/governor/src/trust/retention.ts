import { signStoreGrant, STORE_RETENTION_ATTEMPT, RETENTION_DEFAULTS, type Digest, type Health, type SnapshotManifest, gitAuthorization } from "@brain/contracts";
import type { Governor } from "../app";
import { tx, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { log } from "../log";
import { activeManifest } from "../workspace/store";
import { forgetUnnamed, removeFiles } from "./artifacts";

/**
 * Retention (docs/model.md, "How long Brain keeps what is large"), in two stages after a goal ended, by the workspace's `[retention]` as it
 * is now. At `bytes_days` what was produced in bulk goes: files, diffs and logs in the content store, the events of the attempts, the states
 * in the git store. The goal's proof and what it lists stay (links of kind `proof` and `proven`, trust/proof.ts) until `proof_days`, or for
 * as long as a person keeps them. What stays for good is the record: the tasks and their results, the checks, the approvals with their
 * digests, the evidence digests of each attempt and the whole audit chain. A goal that has not ended is never touched, and neither is one
 * Brain archived: it was stopped for being idle, not finished, and a retry takes it up again where it stood. A person who closes it for good
 * makes it a goal that ended then.
 */
const DAY_MS = 86_400_000;
/** The most goals of one workspace a stage takes in one look. */
const PER_ROUND = 20;

/** How long after a goal ended its bulk, and then its proof, are kept; null keeps for good. The proof is never forgotten before the rest. */
export function retentionOf(gov: Gov, workspaceId: string): { readonly bytesMs: number | null; readonly proofMs: number | null } {
  // A snapshot made before `[retention]` existed has none.
  const { bytes_days: bytes, proof_days: proof } = (activeManifest(gov, workspaceId) as Partial<SnapshotManifest>).retention ?? RETENTION_DEFAULTS;
  return { bytesMs: bytes === 0 ? null : bytes * DAY_MS, proofMs: bytes === 0 || proof === 0 ? null : Math.max(bytes, proof) * DAY_MS };
}

/** Whether an event of this type says something of a goal since it last ended, which wrote its proof. */
const since = (type: string): string => `EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || tasks.id AND e.type = '${type}'
  AND e.seq > COALESCE((SELECT MAX(p.seq) FROM events p WHERE p.subject = 'task:' || tasks.id AND p.type = 'task.proved'), 0))`;
/**
 * Whether a goal ended because Brain archived it and nobody has taken it up or closed it since: the latest of that, of its going on and of its
 * being stopped by a person, along `events_subject` (archiving stops the goal first and says so after).
 */
const ARCHIVED = `(SELECT a.type FROM events a WHERE a.subject = 'task:' || tasks.id AND a.type IN ('task.archived','task.waiting','task.ready','task.running','task.needs_you','task.done','task.failed','task.stopped') ORDER BY a.seq DESC LIMIT 1) IS 'task.archived'`;
/** The goals of a workspace that ended before a moment, read along `tasks_workspace_finished`. */
const ENDED = `SELECT id FROM tasks WHERE workspace_id=? AND finished_at_ms < ? AND parent_id IS NULL AND state IN ('done','failed','stopped') AND NOT ${ARCHIVED}`;
/** Stage one is still to do. */
export const TO_FORGET = `${ENDED} AND NOT ${since("retention.forgot")} ORDER BY finished_at_ms LIMIT ${PER_ROUND}`;
/** Stage two is due: stage one is done, and the last word of a person is not to keep the proof. */
export const TO_EXPIRE = `${ENDED} AND ${since("retention.forgot")} AND NOT ${since("retention.expired")}
  AND COALESCE((SELECT json_extract(k.payload_json, '$.keep') FROM events k WHERE k.subject = 'task:' || tasks.id AND k.type = 'task.kept' ORDER BY k.seq DESC LIMIT 1), 0) = 0 ORDER BY finished_at_ms LIMIT ${PER_ROUND}`;

const GOAL_LINKS = "SELECT l.id, l.digest FROM tasks t JOIN artifact_links l ON l.task_id = t.id WHERE t.root_id=?";
interface Link { readonly id: number; readonly digest: Digest }

/** Whether Brain archived a goal that nobody took up since, so that nothing of it is forgotten. */
export const isArchived = (db: Db, rootId: string): boolean => db.prepare(`SELECT 1 FROM tasks WHERE id=? AND ${ARCHIVED}`).get(rootId) !== undefined;

/** The most archived goals named; `count` says how many there are. */
const NAMED = 5;
/** The goals of a workspace that are archived, the longest kept first, and the bytes they hold in the content store, each stored thing once. */
export function archivedGoals(db: Db, workspaceId: string): Health["archived"] {
  const goals = db.prepare(`SELECT id AS taskId, title FROM tasks WHERE workspace_id=? AND state='stopped' AND parent_id IS NULL AND ${ARCHIVED} ORDER BY finished_at_ms`)
    .all(workspaceId) as Array<{ taskId: string; title: string }>;
  const bytes = goals.length === 0 ? 0 : (db.prepare(`SELECT COALESCE(SUM(a.bytes), 0) AS n FROM artifacts a WHERE a.digest IN
    (SELECT l.digest FROM tasks t JOIN artifact_links l ON l.task_id = t.id WHERE t.root_id IN (SELECT value FROM json_each(?)))`).get(JSON.stringify(goals.map((goal) => goal.taskId))) as { n: number }).n;
  return { count: goals.length, bytes, goals: goals.slice(0, NAMED) };
}

/**
 * Whether trying an ended goal again would go on without changes its tasks had made: retention forgot what it held since it ended, and some
 * of its work had left a change to a project.
 */
export function lostChanges(db: Db, rootId: string): boolean {
  return db.prepare(`SELECT 1 FROM tasks WHERE id=@root AND state IN ('done','failed','stopped') AND ${since("retention.forgot")}
    AND EXISTS (SELECT 1 FROM tasks t JOIN attempts a ON a.task_id = t.id, json_each(a.payload_json, '$.stateCommits') s WHERE t.root_id = @root AND a.kind = 'work')`).get({ root: rootId }) !== undefined;
}

/** Deletes links and, with them, the bytes nothing else names: bytes that another goal still names, or a snapshot holds, stay. */
function forgetLinks(gov: Gov, links: readonly Link[]): { readonly digests: Digest[]; readonly bytes: number } {
  for (const link of links) gov.db.prepare("DELETE FROM artifact_links WHERE id=?").run(link.id);
  return forgetUnnamed(gov.db, links.map((link) => link.digest));
}

/** Stage one of a goal: everything but its record, its proof and what the proof lists. */
async function forgetBulk(gov: Gov, workspaceId: string, goal: string): Promise<void> {
  const { db } = gov;
  // The git store first: if it cannot be reached the goal is tried again at the next round, and nothing of it is half forgotten.
  if (gov.store) {
    const token = signStoreGrant({ workspaceId, goalId: goal, attemptId: STORE_RETENTION_ATTEMPT, expiresAt: Math.floor(gov.clock.nowMs() / 1000) + 300 }, gov.store.privateKeyPem);
    const answer = await gov.fetch(`${gov.store.url}/${workspaceId}/_goals/${goal}`, { method: "DELETE", signal: AbortSignal.timeout(120_000), headers: { authorization: gitAuthorization(token) } });
    if (!answer.ok) throw new Error(`the git store answered ${answer.status}`);
  }
  const gone = tx(db, () => {
    const events = db.prepare("DELETE FROM attempt_events WHERE attempt_id IN (SELECT a.id FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id=?)").run(goal).changes;
    db.prepare("UPDATE attempts SET working_copy=NULL WHERE task_id IN (SELECT id FROM tasks WHERE root_id=?)").run(goal);
    const links = db.prepare(`${GOAL_LINKS} AND l.kind NOT IN ('proof','proven') AND l.digest NOT IN (SELECT p.digest FROM artifact_links p WHERE p.task_id=? AND p.kind='proven')`).all(goal, goal) as Link[];
    const { digests, bytes } = forgetLinks(gov, links);
    append(db, { type: "retention.forgot", workspaceId, subject: `task:${goal}`, payload: { events, artifacts: digests.length, bytes }, actor: SYSTEM });
    return digests;
  });
  removeFiles(gov, gone);
}

/** Stage two of a goal: its proof and what it lists. */
function forgetProof(gov: Gov, workspaceId: string, goal: string): void {
  const gone = tx(gov.db, () => {
    const { digests, bytes } = forgetLinks(gov, gov.db.prepare(GOAL_LINKS).all(goal) as Link[]);
    append(gov.db, { type: "retention.expired", workspaceId, subject: `task:${goal}`, payload: { artifacts: digests.length, bytes }, actor: SYSTEM });
    return digests;
  });
  removeFiles(gov, gone);
}

/** Carries out what each workspace's retention says is due; returns how many stages of goals it carried out. */
export async function forgetEnded(gov: Gov): Promise<number> {
  let forgot = 0;
  for (const { id: workspace } of gov.db.prepare("SELECT id FROM workspaces ORDER BY id").all() as Array<{ id: string }>) {
    const keptFor = retentionOf(gov, workspace);
    for (const [limit, due, forget] of [[keptFor.bytesMs, TO_FORGET, forgetBulk], [keptFor.proofMs, TO_EXPIRE, forgetProof]] as const) {
      if (limit === null) continue;
      for (const { id: goal } of gov.db.prepare(due).all(workspace, gov.clock.nowMs() - limit) as Array<{ id: string }>) {
        try {
          await forget(gov, workspace, goal);
          forgot += 1;
        } catch (e) {
          log("warn", "retention.failed", { goal, reason: e instanceof Error ? e.message : "unknown" });
        }
      }
    }
  }
  return forgot;
}

/** An hourly look at what is due. */
export function registerRetention(governor: Governor): void {
  governor.every(3_600_000, () => void forgetEnded(governor.gov));
}
