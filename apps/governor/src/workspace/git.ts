import { isIndexedDocument, MAX_INDEXED_BYTES } from "@brain/contracts";
import git from "isomorphic-git";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { classifyPath, type Files } from "./files";

/** A workspace folder is a git repository; these are the only git operations Brain does on it. */
export interface Author { readonly name: string; readonly email: string }
export interface Change { readonly write: ReadonlyMap<string, Uint8Array>; readonly remove: readonly string[]; readonly message: string; readonly author: Author }

/** What stands for the bytes of a file that was not read: no snapshot, check or listing looks at them (see `readHead`). */
export const UNREAD: Uint8Array = new Uint8Array(0);
/** A document that is only stored: Brain reads nothing of it, unlike a pack's files in the platform folder, which `classifyPath` calls documents too. */
const stored = (path: string): boolean => !path.startsWith("packs/") && classifyPath(path)?.kind === "document";
const sizeIn = (dir: string, path: string): number | undefined => {
  try { return fs.statSync(join(dir, path)).size; } catch { return undefined; }
};

/**
 * The files of a commit that `wanted` takes, in the order of their paths; those `unread` takes are listed and not read. The folders are read
 * once and each file by its id: git finds a file by its path by reading every folder above it, for each file anew.
 */
async function filesAt(dir: string, commit: string, wanted: (path: string) => boolean, unread: (path: string) => boolean = () => false): Promise<Array<[path: string, bytes: Uint8Array]>> {
  const found: Array<[string, Uint8Array]> = [];
  await git.walk({
    fs, dir, trees: [git.TREE({ ref: commit })],
    map: async (path, [entry]) => {
      if (entry && (await entry.type()) === "blob" && wanted(path)) found.push([path, unread(path) ? UNREAD : (await entry.content()) as Uint8Array]);
      return path;
    },
  });
  return found.sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * The commit HEAD names and every file of it, or those `only` takes. A change of the folder reads it whole, so a document nothing that follows
 * looks into is listed and not read: one that is not indexed (what a person uploaded, what goals were given under `attached/`), or one larger
 * than what is indexed. Its entry is `UNREAD`; whoever needs it reads the folder or the artifact store.
 */
export async function readHead(dir: string, only?: (path: string) => boolean): Promise<{ commit: string; files: Files }> {
  const commit = await git.resolveRef({ fs, dir, ref: "HEAD" });
  const unread = (path: string): boolean => stored(path) && (!isIndexedDocument(path) || (sizeIn(dir, path) ?? 0) > MAX_INDEXED_BYTES);
  return { commit, files: new Map(await filesAt(dir, commit, only ?? (() => true), unread)) };
}

/** Writes and removes files in the folder and commits exactly that. Returns the new commit. */
export async function commitChange(dir: string, change: Change): Promise<string> {
  if (!fs.existsSync(join(dir, ".git"))) await git.init({ fs, dir, defaultBranch: "main" });
  const cache = {};
  for (const [path, bytes] of change.write) {
    fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
    fs.writeFileSync(join(dir, path), bytes);
  }
  // All at once: git's list of files is written again for each call.
  if (change.write.size > 0) await git.add({ fs, dir, filepath: [...change.write.keys()], cache });
  for (const path of change.remove) {
    fs.rmSync(join(dir, path), { force: true });
    await git.remove({ fs, dir, filepath: path, cache });
  }
  return git.commit({ fs, dir, message: change.message, author: change.author, cache });
}

/** HEAD's commit and, for every file, its blob id: no file is read. */
export async function listHead(dir: string): Promise<{ commit: string; blobs: Map<string, string> }> {
  const commit = await git.resolveRef({ fs, dir, ref: "HEAD" });
  const blobs = new Map<string, string>();
  await git.walk({
    fs, dir, trees: [git.TREE({ ref: commit })],
    map: async (filepath, [entry]) => {
      if (entry && (await entry.type()) === "blob") blobs.set(filepath, await entry.oid());
      return filepath;
    },
  });
  return { commit, blobs };
}

const sizes = new Map<string, number>();
/**
 * The size of a blob; a blob never changes, so what git says is read once. A document that is only stored is measured where the folder holds
 * it (`path`), so that listing a workspace never reads them; that size is not kept, because a listing that races a commit sees the folder
 * ahead of HEAD, and the size of one is not the size of the other.
 */
export async function blobSize(dir: string, oid: string, path: string): Promise<number> {
  const kept = sizes.get(oid);
  if (kept !== undefined) return kept;
  const there = stored(path) ? sizeIn(dir, path) : undefined;
  if (there !== undefined) return there;
  const size = (await git.readBlob({ fs, dir, oid })).blob.length;
  if (sizes.size > 20_000) sizes.clear();
  sizes.set(oid, size);
  return size;
}

/** One file of a commit. */
export async function readBlobAt(dir: string, commit: string, filepath: string): Promise<Uint8Array | undefined> {
  try {
    return (await git.readBlob({ fs, dir, oid: commit, filepath })).blob;
  } catch {
    return undefined;
  }
}

/** The commit with this message made on `parent`, among the last 300 up to `head`; undefined when there is none. */
export async function findCommit(dir: string, head: string, parent: string, message: string): Promise<string | undefined> {
  const found = (await git.log({ fs, dir, ref: head, depth: 300 })).find((entry) => entry.commit.parent[0] === parent && entry.commit.message.trim() === message.trim());
  return found?.oid;
}

export interface LastCommit { readonly message: string; readonly atMs: number }
const history = new Map<string, Map<string, LastCommit>>();
/** For each file of a commit, the last commit that changed it: one pass over the last 300 commits, kept per head commit. A file older than that has none. */
export async function lastCommits(dir: string, head: string, paths: ReadonlySet<string>): Promise<Map<string, LastCommit>> {
  const key = `${dir}\0${head}`;
  const kept = history.get(key);
  if (kept) return kept;
  const found = new Map<string, LastCommit>();
  try {
    for (const entry of await git.log({ fs, dir, ref: head, depth: 300 })) {
      const parent = entry.commit.parent[0];
      const changed: string[] = [];
      await git.walk({
        fs, dir, trees: [git.TREE({ ref: entry.oid }), ...(parent ? [git.TREE({ ref: parent })] : [])],
        map: async (filepath, [now, before]) => {
          if (now && (await now.type()) === "blob" && (!before || (await now.oid()) !== (await before.oid()))) changed.push(filepath);
          return filepath;
        },
      });
      for (const path of changed) if (paths.has(path) && !found.has(path)) found.set(path, { message: entry.commit.message.trim().split("\n")[0] ?? "", atMs: entry.commit.committer.timestamp * 1000 });
      if (found.size === paths.size) break;
    }
  } catch { /* a folder without history lists without commits */ }
  if (history.size >= 32) history.clear();
  history.set(key, found);
  return found;
}

/** Marks a commit with a name (`base@2`) that is never moved. */
export async function tagCommit(dir: string, name: string, commit: string): Promise<void> {
  await git.tag({ fs, dir, ref: name, object: commit });
}
/** The tags of the folder with the commit each names. */
export async function tags(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!fs.existsSync(join(dir, ".git"))) return found;
  for (const name of await git.listTags({ fs, dir })) found.set(name, await git.resolveRef({ fs, dir, ref: `refs/tags/${name}` }));
  return found;
}
/** The files of a commit under a folder, with paths relative to it. */
export async function readFolderAt(dir: string, commit: string, prefix: string): Promise<Files> {
  return new Map((await filesAt(dir, commit, (path) => path.startsWith(prefix))).map(([path, bytes]) => [path.slice(prefix.length), bytes]));
}
