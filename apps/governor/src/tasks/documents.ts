import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { BrainError, MAX_FILE_BYTES, MAX_WRITE_BYTES, sha256Digest, type Actor, type AttachedDocument, type CommandInput, type TaskDocument } from "@brain/contracts";
import { ATTACHED_DIR, ATTACHED_WARN_BYTES, attachedFolder, attachedPath, cleanDocumentName, documentProblem, refOf, type DocumentRef } from "@brain/contracts/documents";
import type { Db } from "../db";
import type { Ctx, Gov } from "../dispatch";
import { append } from "../events";
import { putArtifact } from "../trust/artifacts";
import { listHead } from "../workspace/git";
import { activate, commitFolder, getWorkspace, workspaceDir, type Committed } from "../workspace/store";

/**
 * Documents on a goal (docs/model.md, "Documents on a goal"). A call that attaches documents checks them, commits the new ones to the
 * workspace's folder (the same bytes are one file, by digest), and in its transaction makes that commit the active snapshot and records the
 * attachment as the event `task.documented` of the goal. The folder is the store; the record is what the goal was given.
 */

type Sent = NonNullable<CommandInput<"task.create">["documents"]>;
/** What `prepare` hands to `run`: the documents as the goal records them, their bytes, and the folder's commit when a file is new. */
export interface Attached { readonly refs: readonly DocumentRef[]; readonly bytes: ReadonlyMap<string, Uint8Array>; readonly committed?: Committed }

function bytesOf(sent: Sent): Array<{ name: string; bytes: Uint8Array }> {
  const refused: Array<{ path: string; message: string }> = [];
  const found: Array<{ name: string; bytes: Uint8Array }> = [];
  let total = 0;
  sent.forEach((one, at) => {
    const where = `documents.${at}`;
    const name = cleanDocumentName(one.name);
    if (one.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(one.content)) { refused.push({ path: where, message: `${name || "a document"}: the content is not valid base64` }); return; }
    const bytes = Buffer.from(one.content, "base64");
    if (bytes.length > MAX_FILE_BYTES) { refused.push({ path: where, message: `${name}: a document is at most ${MAX_FILE_BYTES / 1024 / 1024} MB` }); return; }
    total += bytes.length;
    const problem = documentProblem(name, bytes);
    if (problem) { refused.push({ path: where, message: `${name === "" ? "A document" : name}: ${problem}` }); return; }
    found.push({ name, bytes });
  });
  if (total > MAX_WRITE_BYTES) refused.push({ path: "documents", message: `one call takes at most ${MAX_WRITE_BYTES / 1024 / 1024} MB of documents in all` });
  if (refused.length > 0) throw new BrainError("INVALID_INPUT", refused.length === 1 ? (refused[0] as { message: string }).message : "The documents cannot be attached", refused);
  return found;
}

/** What the documents attached to goals weigh in a workspace's folder: walked at most once a minute (Health reads it), and afresh when a call attaches. */
const weighed = new Map<string, { at: number; bytes: number }>();
export function attachedBytes(gov: Gov, workspaceId: string, fresh = false): number {
  const dir = workspaceDir(gov, getWorkspace(gov.db, workspaceId).slug);
  const known = weighed.get(dir);
  if (!fresh && known && Date.now() - known.at < 60_000) return known.bytes;
  let bytes = 0;
  const root = join(dir, ATTACHED_DIR);
  if (existsSync(root)) for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) if (entry.isFile()) bytes += statSync(join(entry.parentPath, entry.name)).size;
  weighed.set(dir, { at: Date.now(), bytes });
  return bytes;
}

/** Checks and stores what a call attaches; throws before anything is written when one document is refused. */
export async function prepareDocuments(ctx: Ctx, workspaceId: string, sent: Sent): Promise<Attached> {
  const found = bytesOf(sent);
  const workspace = getWorkspace(ctx.db, workspaceId);
  const dir = workspaceDir(ctx.gov, workspace.slug);
  const held = await listHead(dir);
  const refs: DocumentRef[] = [];
  const write = new Map<string, Uint8Array>();
  const bytes = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  for (const { name, bytes: content } of found) {
    const digest = sha256Digest(content);
    // The same bytes, whatever they were called and whoever sent them, are one file; the same bytes twice in a call are one document.
    if (seen.has(digest)) continue;
    seen.add(digest);
    const folder = attachedFolder(digest);
    const stored = [...held.blobs.keys()].find((path) => path.startsWith(folder));
    const path = stored ?? attachedPath(digest, name);
    if (!stored) write.set(path, content);
    refs.push(refOf(name, path, content, digest));
    bytes.set(digest, content);
  }
  if (write.size === 0) return { refs, bytes };
  // The folder is read whole into memory by every change of it, and git keeps what is committed: a workspace takes documents only up to the weight it warns of.
  const added = [...write.values()].reduce((sum, content) => sum + content.length, 0);
  if (attachedBytes(ctx.gov, workspaceId, true) + added > ATTACHED_WARN_BYTES) throw new BrainError("INVALID_INPUT", `This workspace holds ${ATTACHED_WARN_BYTES / 1024 / 1024} MB of attached documents already: remove the ones that are not needed in Files first`, [{ path: "documents", message: "the workspace's documents are at their limit" }]);
  const person = { name: ctx.user?.name ?? "Brain", email: ctx.user?.email ?? "brain@localhost" };
  const committed = await commitFolder(ctx.gov, workspace.slug, { write, remove: [], message: `Attach ${[...write.keys()].map((path) => path.split("/").at(-1)).join(", ")}`.slice(0, 200), author: person, instanceAdmin: ctx.user?.instanceAdmin === true });
  weighed.delete(workspaceDir(ctx.gov, workspace.slug));
  return { refs, bytes, committed };
}

/** In the command's transaction, first: the folder's commit becomes the active snapshot, so the goal made after it is made on the folder that holds them. */
export function activateAttached(gov: Gov, db: Db, workspaceId: string, attached: Attached, actor: Actor): void {
  if (attached.committed) activate(gov, db, workspaceId, attached.committed, actor, "workspace.changed");
}

/** The bytes are kept for the runners that will read them, and the goal records what it was given (`note`: the direction that came with them). */
export function recordDocuments(gov: Gov, db: Db, input: { workspaceId: string; rootId: string; title: string; note: number | null }, attached: Attached, actor: Actor): void {
  for (const content of attached.bytes.values()) putArtifact(gov, content, true);
  append(db, { type: "task.documented", workspaceId: input.workspaceId, subject: `task:${input.rootId}`, payload: { title: input.title, documents: attached.refs.map((ref) => ({ ...ref })), note: input.note }, actor });
}

interface Row { readonly payload_json: string; readonly created_at_ms: number; readonly actor_id: string; readonly actor_kind: string; readonly name: string | null }
/** The documents a goal was given, oldest first, as the events hold them. */
export function documentsOf(gov: Gov, root: { readonly id: string; readonly workspace_id: string }): TaskDocument[] {
  const rows = gov.db.prepare(`SELECT e.payload_json, e.created_at_ms, e.actor_id, e.actor_kind, u.name FROM events e LEFT JOIN "user" u ON u.id = e.actor_id AND e.actor_kind = 'person' WHERE e.subject = ? AND e.type = 'task.documented' ORDER BY e.seq`).all(`task:${root.id}`) as Row[];
  if (rows.length === 0) return [];
  const dir = workspaceDir(gov, getWorkspace(gov.db, root.workspace_id).slug);
  // The same bytes given again, with a direction or without, are one document: the first attachment stands.
  const listed = new Set<string>();
  return rows.flatMap((row) => {
    const said = JSON.parse(row.payload_json) as { documents: DocumentRef[]; note: number | null };
    return said.documents.filter((ref) => !listed.has(ref.digest) && listed.add(ref.digest)).map((ref): TaskDocument => ({ ...ref, by: row.name ?? (row.actor_kind === "token" ? "an API token" : row.actor_id), at: row.created_at_ms, direction: said.note !== null, present: existsSync(join(dir, ref.path)) }));
  });
}

/** Whether a document is still in the workspace's folder: one removed from Files is withdrawn from the goal's later attempts. */
const standing = (gov: Gov, workspaceId: string): ((path: string) => boolean) => {
  const dir = workspaceDir(gov, getWorkspace(gov.db, workspaceId).slug);
  return (path) => existsSync(join(dir, path));
};

/**
 * What an attempt is given: the goal's own documents, and those of the directions it reads (`readable`: the ids of the notes it is given), as
 * the runner places them. The same bytes are given once, and one removed from Files is not given.
 */
export function givenDocuments(gov: Gov, root: { readonly id: string; readonly workspace_id: string }, readable: ReadonlySet<number>): AttachedDocument[] {
  const rootId = root.id;
  const rows = gov.db.prepare("SELECT payload_json FROM events WHERE subject = ? AND type = 'task.documented' ORDER BY seq").all(`task:${rootId}`) as Array<{ payload_json: string }>;
  const given = new Map<string, AttachedDocument>();
  const kept = standing(gov, root.workspace_id);
  for (const row of rows) {
    const said = JSON.parse(row.payload_json) as { documents: DocumentRef[]; note: number | null };
    if (said.note !== null && !readable.has(said.note)) continue;
    for (const ref of said.documents) if (!given.has(ref.digest) && kept(ref.path)) given.set(ref.digest, { name: ref.name, digest: ref.digest as AttachedDocument["digest"], bytes: ref.bytes, type: ref.type, kind: ref.kind });
  }
  return [...given.values()];
}

/** The documents that came with each direction of a goal, by the direction's note, for a runner that hears one while it works. */
export function documentsByNote(gov: Gov, rootId: string): Map<number, AttachedDocument[]> {
  const kept = standing(gov, (gov.db.prepare("SELECT workspace_id FROM tasks WHERE id = ?").get(rootId) as { workspace_id: string }).workspace_id);
  const rows = gov.db.prepare("SELECT payload_json FROM events WHERE subject = ? AND type = 'task.documented' AND json_type(payload_json, '$.note') = 'integer' ORDER BY seq").all(`task:${rootId}`) as Array<{ payload_json: string }>;
  const found = new Map<number, AttachedDocument[]>();
  for (const row of rows) {
    const said = JSON.parse(row.payload_json) as { documents: DocumentRef[]; note: number };
    found.set(said.note, [...(found.get(said.note) ?? []), ...said.documents.filter((ref) => kept(ref.path)).map((ref) => ({ name: ref.name, digest: ref.digest as AttachedDocument["digest"], bytes: ref.bytes, type: ref.type, kind: ref.kind }))]);
  }
  return found;
}

/** Whether a runner that holds an attempt of this goal may fetch these bytes: they were given to the goal and are still in its folder. */
export function documentOfGoal(gov: Gov, taskId: string, digest: string): boolean {
  const root = gov.db.prepare("SELECT id, workspace_id FROM tasks WHERE id = (SELECT root_id FROM tasks WHERE id = ?)").get(taskId) as { id: string; workspace_id: string } | undefined;
  if (!root) return false;
  const paths = gov.db.prepare(`SELECT json_extract(j.value, '$.path') AS path FROM events e, json_each(e.payload_json, '$.documents') j
    WHERE e.subject = ? AND e.type = 'task.documented' AND json_extract(j.value, '$.digest') = ?`).all(`task:${root.id}`, digest) as Array<{ path: string }>;
  const kept = standing(gov, root.workspace_id);
  return paths.some((row) => kept(row.path));
}
