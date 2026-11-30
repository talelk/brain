import { LIMIT_DEFAULTS, MEGABYTE, type Digest, type SnapshotManifest, type TaskNeed } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { activeManifest } from "../workspace/store";
import { markDue, taskOf, type TaskRow } from "./store";

/**
 * The storage of a goal (docs/model.md, "The limits of a goal"): the bytes its tasks hold, each stored thing once, may not pass
 * `goal_storage_mb`. The copies Brain keeps of what it cut from an agent's text (kind `context`) are not the goal's files. An upload there is no room for is refused, and the goal then waits for a person at its next step, until it has room for
 * the largest file refused. A refusal is the audit event `task.storage_refused`; what ends it is a raise or an answer at a checkpoint, or
 * Brain letting the goal go on because it has the room again (`task.storage_freed`).
 */

/** What a goal's tasks hold: each digest linked to one of them, once. Reads along `tasks_root` and `artifact_links_task`. */
export const GOAL_BYTES = "SELECT COALESCE(SUM(a.bytes), 0) AS n FROM artifacts a WHERE a.digest IN (SELECT l.digest FROM tasks t JOIN artifact_links l ON l.task_id = t.id WHERE t.root_id=? AND l.kind <> 'context')";
const bytesOf = (db: Db, rootId: string): number => (db.prepare(GOAL_BYTES).get(rootId) as { n: number }).n;

/** The most a goal may hold: the file's value as the workspace is now and what admins added at checkpoints; null for no limit. */
function limitOf(gov: Gov, root: Pick<TaskRow, "id" | "workspace_id">): number | null {
  const mb = (activeManifest(gov, root.workspace_id).limits as Partial<SnapshotManifest["limits"]>).goal_storage_mb ?? LIMIT_DEFAULTS.goal_storage_mb;
  if (mb === 0) return null;
  const raised = gov.db.prepare("SELECT COALESCE(SUM(json_extract(payload_json, '$.storageMb')), 0) AS n FROM events WHERE subject=? AND type='task.budget_raised'").get(`task:${root.id}`) as { n: number };
  return (mb + raised.n) * MEGABYTE;
}

export const storageOf = (gov: Gov, root: TaskRow): { readonly bytes: number; readonly limitBytes: number | null } => ({ bytes: bytesOf(gov.db, root.id), limitBytes: limitOf(gov, root) });

export const megabytes = (bytes: number): string => `${(bytes / MEGABYTE).toLocaleString("en-US", { maximumFractionDigits: bytes < 10 * MEGABYTE ? 1 : 0 })} MB`;

/** Of the refusals nothing answered yet, the one of the largest file: room for it is room for each of them. Undefined when there is none. */
function refusalOf(db: Db, rootId: string): { readonly used: number; readonly bytes: number } | undefined {
  const row = db.prepare(`SELECT payload_json AS payload FROM events WHERE subject=@subject AND type='task.storage_refused'
    AND seq > COALESCE((SELECT MAX(seq) FROM events WHERE subject=@subject AND type IN ('task.storage_freed','task.budget_raised','task.checkpointed')), 0)
    ORDER BY json_extract(payload_json, '$.bytes') DESC, seq DESC LIMIT 1`).get({ subject: `task:${rootId}` }) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as { used: number; bytes: number }) : undefined;
}

/** Whether a goal waits for room: an upload was refused and the limit still has none for it. With what it holds, the file and the limit. */
export function storageHeld(gov: Gov, root: Pick<TaskRow, "id" | "workspace_id">): { readonly used: number; readonly bytes: number; readonly limit: number } | null {
  const refused = refusalOf(gov.db, root.id);
  if (!refused) return null;
  const limit = limitOf(gov, root);
  // A limit raised or removed in the file lets the goal go on by itself.
  if (limit === null || bytesOf(gov.db, root.id) + refused.bytes <= limit) return null;
  return { ...refused, limit };
}

/**
 * `storageHeld` where a goal's work moves on, in its transaction: a goal that has the room again is let go, which ends what was refused, so
 * that a later upload is judged afresh.
 */
export function storageStop(gov: Gov, root: TaskRow): ReturnType<typeof storageHeld> {
  const held = storageHeld(gov, root);
  if (!held && refusalOf(gov.db, root.id)) append(gov.db, { type: "task.storage_freed", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { title: root.title }, actor: SYSTEM });
  return held;
}

/** The checkpoint a goal with no room opens. */
export function storageNeed(held: { readonly used: number; readonly bytes: number; readonly limit: number }): TaskNeed {
  return {
    kind: "checkpoint", reason: "budget", until: null, limit: "storage", value: held.limit, used: held.used,
    summary: `The goal's files take ${megabytes(held.used)} of the ${megabytes(held.limit)} it may use (goal_storage_mb), and a file of ${megabytes(held.bytes)} was not kept. Nothing more of it starts until an admin raises the limit, or stop the goal.`,
  };
}

/**
 * Whether an upload of a goal has room; the words of the refusal when it has none. A refusal of a file larger than any that stands refused is
 * recorded in the caller's transaction. Bytes the goal already holds cost it nothing.
 */
export function refuseUpload(gov: Gov, taskId: string, digest: Digest, size: number): string | null {
  const { db } = gov;
  const root = taskOf(db, taskOf(db, taskId).root_id);
  const limit = limitOf(gov, root);
  if (limit === null) return null;
  if (db.prepare("SELECT 1 FROM artifact_links l JOIN tasks t ON t.id = l.task_id WHERE l.digest=? AND t.root_id=? AND l.kind <> 'context' LIMIT 1").get(digest, root.id)) return null;
  const used = bytesOf(db, root.id);
  if (used + size <= limit) return null;
  if (size > (refusalOf(db, root.id)?.bytes ?? -1)) append(db, { type: "task.storage_refused", workspaceId: root.workspace_id, subject: `task:${root.id}`, payload: { used, bytes: size, limit, title: root.title }, actor: SYSTEM });
  // The timer holds the goal if nothing else of it changes first.
  markDue(db, root.id);
  return `The goal has no storage left for this file: its files take ${megabytes(used)} of ${megabytes(limit)} (goal_storage_mb in brain.toml), and this one is ${megabytes(size)}.`;
}
