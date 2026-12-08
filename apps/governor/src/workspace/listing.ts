import { packContents, BrainError, type Digest, type FileEntry, type FolderEntry } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { blobSize, lastCommits, listHead, readBlobAt, type LastCommit } from "./git";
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
async function placed(gov: Gov, workspaceId: string): Promise<{ dir: string; commit: string; blobs: Map<string, string>; packs: ReadonlyMap<string, PackFile> }> {
  const workspace = getWorkspace(gov.db, workspaceId);
  const dir = workspaceDir(gov, workspace.slug);
  const head = await listHead(dir);
  return { dir, ...head, packs: packFiles(gov, workspace.snapshotDigest) };
}

interface PackFile { readonly source: string; readonly bytes: number }
/** The files of a snapshot's packs with their sizes, read once for the snapshot: a page, a keystroke or a folder opened does not read the packs again. */
const packTables = new Map<string, ReadonlyMap<string, PackFile>>();
function packFiles(gov: Gov, snapshotDigest: Parameters<typeof manifestOf>[1]): ReadonlyMap<string, PackFile> {
  const key = `${gov.dataDir}\0${snapshotDigest}`;
  const known = packTables.get(key);
  if (known) return known;
  const packs = new Map<string, PackFile>();
  const manifest = manifestOf(gov, snapshotDigest);
  for (const name of manifest.packs) {
    for (const [path, bytes] of packContents(readPack(gov.packsDir, name, manifest.pins?.[name], releasedDirOf(gov.dataDir)) ?? new Map<string, Uint8Array>()).files) packs.set(path, { source: name, bytes: bytes.length });
  }
  // Only a snapshot whose packs are all pinned to a release cannot change under the same digest.
  if (manifest.packs.every((name) => manifest.pins?.[name] !== undefined)) {
    if (packTables.size >= 16) packTables.clear();
    packTables.set(key, packs);
  }
  return packs;
}

/** Where a listed path comes from: the folder (its blob), a pack, or what a goal kept. */
type Origin = { readonly kind: "own"; readonly oid: string } | { readonly kind: "pack"; readonly source: string; readonly bytes: number } | { readonly kind: "kept"; readonly entry: Kept };

const isKeep = (path: string): boolean => path === ".gitkeep" || path.endsWith("/.gitkeep");
/** The order of paths and of the cursors that stand between two pages: plain code order, the same wherever the list is read. */
const before = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface FilesAsk { readonly prefix?: string | undefined; readonly search?: string | undefined; readonly folder?: string | undefined; readonly cursor?: string | undefined; readonly limit?: number | undefined }

/**
 * The files a question names (`workspace.files`), as the folder, its packs and what goals kept hold them. Only the paths are worked out for
 * all of them; the size and last change are read for the page that is returned.
 */
export async function listFiles(gov: Gov, workspaceId: string, ask: FilesAsk = {}): Promise<{ files: FileEntry[]; total: number; next: string | null; folders?: FolderEntry[] }> {
  const { dir, commit, blobs, packs } = await placed(gov, workspaceId);
  const origins = new Map<string, Origin>();
  for (const [path, oid] of blobs) origins.set(path, { kind: "own", oid });
  for (const [path, file] of packs) if (!blobs.has(path)) origins.set(path, { kind: "pack", source: file.source, bytes: file.bytes });
  for (const kept of keptBy(gov, workspaceId)) if (!blobs.has(kept.path)) origins.set(kept.path, { kind: "kept", entry: kept });
  const commits = await lastCommits(dir, commit, new Set(blobs.keys()));
  const words = ask.search?.toLowerCase();
  const base = ask.folder === undefined ? "" : ask.folder === "" ? "" : `${ask.folder.replace(/\/+$/u, "")}/`;
  const prefix = ask.prefix ?? "";
  const hidden = words !== undefined || ask.folder !== undefined;
  const wanted = [...origins.keys()].filter((path) => path.startsWith(prefix) && path.startsWith(base) && (!hidden || !isKeep(path)) && (words === undefined || path.toLowerCase().includes(words))).sort(before);
  // A folder: what is directly in it, and the folders in it with what they hold.
  const direct: string[] = [];
  const folders = new Map<string, { files: number; sources: Set<string>; last: LastCommit | undefined }>();
  if (ask.folder !== undefined && words === undefined) {
    for (const path of [...origins.keys()].filter((one) => one.startsWith(base) && one.startsWith(prefix)).sort(before)) {
      const rest = path.slice(base.length);
      const slash = rest.indexOf("/");
      if (slash < 0) { if (!isKeep(path)) direct.push(path); continue; }
      const name = rest.slice(0, slash);
      const held = folders.get(name) ?? { files: 0, sources: new Set<string>(), last: undefined };
      const origin = origins.get(path) as Origin;
      if (!isKeep(path)) held.files += 1;
      held.sources.add(origin.kind === "pack" ? origin.source : origin.kind === "kept" ? RESULTS : "workspace");
      const last = origin.kind === "own" ? commits.get(path) : origin.kind === "kept" ? { message: origin.entry.title, atMs: origin.entry.atMs } : undefined;
      if (last && (!held.last || last.atMs > held.last.atMs)) held.last = last;
      folders.set(name, held);
    }
  }
  const listed = ask.folder !== undefined && words === undefined ? direct : wanted;
  const after = ask.cursor === undefined ? 0 : listed.findIndex((path) => before(path, ask.cursor as string) > 0);
  const start = after < 0 ? listed.length : after;
  const page = ask.limit === undefined ? listed.slice(start) : listed.slice(start, start + ask.limit);
  const files: FileEntry[] = [];
  for (const path of page) {
    const origin = origins.get(path) as Origin;
    if (origin.kind === "own") {
      const replaced = packs.get(path)?.source;
      const last = commits.get(path);
      files.push({ path, bytes: await blobSize(dir, origin.oid, path), source: "workspace", ...(replaced ? { replaces: replaced } : {}), ...(last ? { lastCommit: last } : {}) });
    } else if (origin.kind === "pack") files.push({ path, bytes: origin.bytes, source: origin.source });
    else files.push({ path, bytes: origin.entry.bytes, source: RESULTS, lastCommit: { message: origin.entry.title, atMs: origin.entry.atMs } });
  }
  const next = start + page.length < listed.length ? (page.at(-1) ?? null) : null;
  return {
    files, total: listed.length, next,
    ...(ask.folder !== undefined ? { folders: [...folders].sort(([a], [b]) => before(a, b)).map(([name, held]): FolderEntry => ({ path: `${base}${name}`, files: held.files, source: held.sources.size === 1 ? ([...held.sources][0] as string) : "workspace", ...(held.last ? { lastCommit: held.last } : {}) })) } : {}),
  };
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
