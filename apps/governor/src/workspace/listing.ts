import { packContents, BrainError, type Digest, type FileEntry } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { blobSize, lastCommits, listHead, readBlobAt } from "./git";
import { readPack, releasedDirOf } from "./files";
import { getWorkspace, manifestOf, workspaceDir } from "./store";
import { startOfArtifact } from "../trust/artifacts";
import { evaluationDraft } from "../evaluation/draft";

/** The source of a file that is a task's result, not part of the folder: read only, listed under `out/` and `work/`. */
const RESULTS = "results";
interface Kept { readonly path: string; readonly digest: string; readonly bytes: number; readonly title: string; readonly atMs: number }

/** How many results and changes the listing holds, and apart from them how many files of proofs. */
const LISTED = 1000;

/**
 * What tasks kept (docs/model.md, "A workspace folder"): the files an attempt saved in `/out` as `out/<task>/<name>`, the proof of a goal that
 * ended as `out/<goal>/proof.md` and `proof.json`, and the diff of the changes it made to a project as `work/<task>/changes.patch`. The newest
 * of two with the same path wins. The two files of each goal's proof do not push results out of the list: each is bounded on its own, among
 * the `3 x LISTED` newest kept files, so that the read costs the same however long the history is.
 */
function keptBy(gov: Gov, workspaceId: string): Kept[] {
  const rows = gov.db.prepare(
    `SELECT l.digest, l.name, l.kind, l.task_id AS taskId, l.created_at_ms AS atMs, a.bytes, t.title FROM artifact_links l JOIN artifacts a ON a.digest=l.digest JOIN tasks t ON t.id=l.task_id
     WHERE l.workspace_id=? AND l.kind IN ('output','patch','proof') ORDER BY l.created_at_ms DESC, l.id DESC LIMIT ?`,
  ).all(workspaceId, 3 * LISTED) as Array<{ digest: string; name: string; kind: string; taskId: string; atMs: number; bytes: number; title: string }>;
  const seen = new Map<string, Kept>();
  const held = { proof: 0, result: 0 };
  for (const row of rows) {
    const path = row.kind === "patch" ? `work/${row.taskId}/changes.patch` : `out/${row.taskId}/${row.name}`;
    const kind = row.kind === "proof" ? "proof" : "result";
    if (seen.has(path) || held[kind] >= LISTED) continue;
    held[kind] += 1;
    seen.set(path, { path, digest: row.digest, bytes: row.bytes, title: row.title, atMs: row.atMs });
  }
  return [...seen.values()];
}

/**
 * What a workspace holds, without loading and validating the folder (docs/architecture.md section 4): the folder's files from HEAD's tree,
 * and the files of its packs, in the order `loadWorkspace` applies them (required packs first, a later pack over an earlier one, the folder over all).
 */
async function placed(gov: Gov, workspaceId: string): Promise<{ dir: string; commit: string; blobs: Map<string, string>; packs: Map<string, { source: string; bytes: Uint8Array }> }> {
  const workspace = getWorkspace(gov.db, workspaceId);
  const dir = workspaceDir(gov, workspace.slug);
  const head = await listHead(dir);
  const packs = new Map<string, { source: string; bytes: Uint8Array }>();
  const manifest = manifestOf(gov, workspace.snapshotDigest);
  for (const name of manifest.packs) {
    for (const [path, bytes] of packContents(readPack(gov.packsDir, name, manifest.pins?.[name], releasedDirOf(gov.dataDir)) ?? new Map<string, Uint8Array>()).files) packs.set(path, { source: name, bytes });
  }
  return { dir, ...head, packs };
}

export async function listFiles(gov: Gov, workspaceId: string): Promise<FileEntry[]> {
  const { dir, commit, blobs, packs } = await placed(gov, workspaceId);
  const commits = await lastCommits(dir, commit, new Set(blobs.keys()));
  const entries: FileEntry[] = [];
  for (const [path, oid] of blobs) {
    const replaced = packs.get(path)?.source;
    const last = commits.get(path);
    entries.push({ path, bytes: await blobSize(dir, oid, path), source: "workspace", ...(replaced ? { replaces: replaced } : {}), ...(last ? { lastCommit: last } : {}) });
  }
  for (const [path, file] of packs) if (!blobs.has(path)) entries.push({ path, bytes: file.bytes.length, source: file.source });
  for (const kept of keptBy(gov, workspaceId)) if (!blobs.has(kept.path)) entries.push({ path: kept.path, bytes: kept.bytes, source: RESULTS, lastCommit: { message: kept.title, atMs: kept.atMs } });
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** What a goal kept that is listed under `path`; none for a path of the folder or a pack. */
const keptAt = (gov: Gov, workspaceId: string, path: string) => (/^(?:out|work)\//u.test(path) ? keptBy(gov, workspaceId).find((entry) => entry.path === path) : undefined);
/** The stored bytes behind a listed path, when it is a file a goal kept: they are sent from the store. */
export const keptDigest = (gov: Gov, workspaceId: string, path: string): Digest | undefined => keptAt(gov, workspaceId, path)?.digest as Digest | undefined;

/**
 * One file as it is shown: at most its first `max` bytes, how many it has, where it comes from and its last commit. A file a goal kept can
 * be large and is never held whole.
 */
export async function startOfFile(gov: Gov, workspaceId: string, path: string, max: number): Promise<{ bytes: number; start: Uint8Array } & FileEntryOrigin> {
  const kept = keptAt(gov, workspaceId, path);
  if (kept) return { ...(await startOfArtifact(gov, kept.digest as Digest, max)), source: RESULTS, lastCommit: { message: kept.title, atMs: kept.atMs } };
  const { bytes, ...origin } = await readFileOf(gov, workspaceId, path);
  return { bytes: bytes.length, start: bytes.subarray(0, max), ...origin };
}

/** One file of the folder or a pack (small files): its bytes, where it comes from and, for a folder file, its last commit; the folder's own file wins over a pack's. */
export async function readFileOf(gov: Gov, workspaceId: string, path: string): Promise<{ bytes: Uint8Array } & FileEntryOrigin> {
  const workspace = getWorkspace(gov.db, workspaceId);
  // Written from the record each time it is read, and kept nowhere (evaluation/draft.ts).
  const drafted = /^work\/(t_[A-Za-z0-9]+)\/evaluation\.md$/u.exec(path)?.[1];
  if (drafted !== undefined) return { bytes: new TextEncoder().encode(evaluationDraft(gov, workspaceId, drafted)), source: RESULTS };
  const dir = workspaceDir(gov, workspace.slug);
  const head = await listHead(dir);
  let pack: { source: string; bytes: Uint8Array } | undefined;
  const manifest = manifestOf(gov, workspace.snapshotDigest);
  for (const name of manifest.packs) {
    const held = readPack(gov.packsDir, name, manifest.pins?.[name], releasedDirOf(gov.dataDir));
    const bytes = held && packContents(held).files.get(path);
    if (bytes) pack = { source: name, bytes };
  }
  const own = head.blobs.has(path) ? await readBlobAt(dir, head.commit, path) : undefined;
  if (own) {
    const last = (await lastCommits(dir, head.commit, new Set(head.blobs.keys()))).get(path);
    return { bytes: own, source: "workspace", ...(pack ? { replaces: pack.source } : {}), ...(last ? { lastCommit: last } : {}) };
  }
  if (!pack) throw new BrainError("NOT_FOUND", `The workspace has no file ${path}`);
  return pack;
}
interface FileEntryOrigin { readonly source: string; readonly replaces?: string; readonly lastCommit?: { readonly message: string; readonly atMs: number } }
