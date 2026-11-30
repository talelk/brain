import type { Health } from "@brain/contracts";
import type { Db } from "../db";
import { ARCHIVED } from "../sql";

/** What a workspace's ended goals hold that Health says: each read grows with the workspace's history, so the reading worker does it. */

/** The bytes the proofs of a workspace's goals hold, each stored thing once: what its links of kind `proof` and `proven` name. */
export const proofBytes = (db: Db, workspaceId: string): number => (db.prepare(`SELECT COALESCE(SUM(a.bytes), 0) AS n FROM artifacts a WHERE a.digest IN
  (SELECT l.digest FROM artifact_links l WHERE l.workspace_id=? AND l.kind IN ('proof','proven'))`).get(workspaceId) as { n: number }).n;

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

