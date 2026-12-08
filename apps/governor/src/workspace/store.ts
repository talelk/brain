import { BrainError, canonicalJsonBytes, pathProblem, type Actor, type Digest, type JsonValue, type PlatformKind, type Problem, type SnapshotManifest, restamped } from "@brain/contracts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tx, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { putArtifact, readArtifact } from "../trust/artifacts";
import { classifyPath, releasedDirOf, type Files } from "./files";
import { commitChange, findCommit, readBlobAt, readHead, type Author, UNREAD } from "./git";
import { loadWorkspace, type Loaded } from "./load";
import { seedPacks } from "./packs";
import { guardPlatform, guardRunnerDomain } from "./platform";
import { log } from "../log";

/** Workspace folders on disk and their snapshots in the database: validate, commit, activate. */
export interface WorkspaceRow { readonly id: string; readonly slug: string; readonly name: string; readonly description: string; readonly status: "active" | "archived"; readonly snapshotDigest: Digest }

export const workspaceDir = (gov: Gov, slug: string): string => join(gov.dataDir, "workspaces", slug);

export function getWorkspace(db: Db, workspaceId: string): WorkspaceRow {
  const row = db.prepare("SELECT id, slug, name, description, status, active_snapshot AS snapshotDigest FROM workspaces WHERE id=?").get(workspaceId) as WorkspaceRow | undefined;
  if (!row) throw new BrainError("NOT_FOUND", "Workspace not found");
  return row;
}

/**
 * The manifests read lately, least recently used first out: every queued attempt asks for that of its task's snapshot. A manifest is some
 * hundred KB of text and several times that parsed, and a goal keeps the snapshot it began on, so work spread over days names hundreds of
 * them: what is kept is bounded by the bytes they were read from, not by their number.
 */
const manifests = new Map<Digest, { readonly manifest: SnapshotManifest; readonly bytes: number }>();
export const MANIFEST_BYTES = 4 * 1024 * 1024;
let manifestBytes = 0;
/** What is kept of manifests now: how many, and the bytes of text they were parsed from. */
export const manifestsKept = (): { readonly count: number; readonly bytes: number } => ({ count: manifests.size, bytes: manifestBytes });
/**
 * What a snapshot says of who may see its workspace: asked of every workspace on every request, so kept for every snapshot seen (two words
 * each) and not lost with the manifest it came from. A digest names one content, so it never changes.
 */
export interface SnapshotFacts {
  readonly platform: PlatformKind | null; readonly visibility: "private" | "public";
  /** What the lists of every workspace ask of each one (the overview, the health of the models, the queue's paused workspaces): worked out once for a digest, so that three hundred workspaces are not three hundred parses of a manifest of some hundred KB each. */
  readonly packs: readonly string[]; readonly pins: Readonly<Record<string, number>>; readonly projects: readonly string[]; readonly models: SnapshotManifest["models"]; readonly paused: boolean; readonly capMicroUsd: number;
}
const facts = new Map<Digest, SnapshotFacts>();
const FACTS = 4096;
/** The facts of the workspace's active snapshot. */
export const activeFacts = (gov: Gov, workspaceId: string): SnapshotFacts => factsOf(gov, getWorkspace(gov.db, workspaceId).snapshotDigest);
export function factsOf(gov: Gov, digest: Digest): SnapshotFacts {
  const known = facts.get(digest);
  if (known) return known;
  const manifest = manifestOf(gov, digest);
  return facts.get(digest) ?? learn(digest, manifest);
}
function learn(digest: Digest, manifest: SnapshotManifest): SnapshotFacts {
  const one: SnapshotFacts = {
    platform: manifest.platform ?? null, visibility: (manifest as Partial<SnapshotManifest>).visibility ?? "private",
    packs: manifest.packs, pins: manifest.pins ?? {}, projects: manifest.projects.map((project) => project.name), models: manifest.models, paused: (manifest.limits as { paused?: boolean }).paused === true, capMicroUsd: Math.round(manifest.limits.daily_spend_usd * 1_000_000),
  };
  if (facts.size >= FACTS) facts.delete(facts.keys().next().value as Digest);
  facts.set(digest, one);
  return one;
}
/** The manifest a snapshot digest names. Work created on a snapshot keeps reading it through this, whatever the workspace becomes. */
export function manifestOf(gov: Gov, digest: Digest): SnapshotManifest {
  const kept = manifests.get(digest);
  if (kept) {
    manifests.delete(digest);
    manifests.set(digest, kept);
    return kept.manifest;
  }
  const bytes = readArtifact(gov, digest);
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as SnapshotManifest;
  learn(digest, manifest);
  // One larger than the whole bound is never kept: the bound holds for every state, not for all but the newest.
  if (bytes.byteLength > MANIFEST_BYTES) return manifest;
  manifests.set(digest, { manifest, bytes: bytes.byteLength });
  manifestBytes += bytes.byteLength;
  for (const [old, entry] of manifests) {
    if (manifestBytes <= MANIFEST_BYTES || old === digest) break;
    manifests.delete(old);
    manifestBytes -= entry.bytes;
  }
  return manifest;
}
export const activeManifest = (gov: Gov, workspaceId: string): SnapshotManifest => manifestOf(gov, getWorkspace(gov.db, workspaceId).snapshotDigest);

/** The folder as it is committed, read with its packs. */
async function loadFolder(gov: Gov, slug: string): Promise<Loaded & { commit: string }> {
  const head = await readHead(workspaceDir(gov, slug));
  return { ...loadWorkspace(head.files, gov.packsDir, releasedDirOf(gov.dataDir)), commit: head.commit };
}

/** Stores a valid folder's manifest and the bytes it names; the manifest's digest is the snapshot digest. */
export function storeSnapshot(gov: Gov, loaded: Loaded & { manifest: SnapshotManifest }): Digest {
  for (const bytes of loaded.blobs.values()) putArtifact(gov, bytes, true);
  return putArtifact(gov, canonicalJsonBytes(loaded.manifest as unknown as JsonValue), true);
}

const queues = new Map<string, Promise<unknown>>();
/** One change to a folder at a time. */
function inTurn<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const turn = (queues.get(dir) ?? Promise.resolve()).then(work);
  const settled = turn.catch(() => undefined);
  queues.set(dir, settled);
  void settled.then(() => { if (queues.get(dir) === settled) queues.delete(dir); });
  return turn;
}

export interface FolderChange {
  readonly write: ReadonlyMap<string, Uint8Array>; readonly remove: readonly string[]; readonly message: string; readonly author: Author;
  /** Whether an instance admin makes the change: only then may it add, change or remove `platform` or `runner_domain` (workspace/platform.ts). */
  readonly instanceAdmin: boolean;
  /** The commit the change was made against: when the folder has moved on by the time it is the change's turn, nothing is written and the error says so. */
  readonly onlyAtCommit?: { readonly commit: string; readonly refusal: Error };
}
/** A committed, valid folder, ready to be made the active snapshot. */
export interface Committed { readonly commit: string; readonly snapshotDigest: Digest; readonly manifest: SnapshotManifest; readonly paths: readonly string[] }

/** The folder as it would be after a change: the files to write (those that differ), or the problems. A folder that would not be valid is refused. */
function applied(head: { readonly files: Files } | undefined, change: Pick<FolderChange, "write" | "remove">, packs: { readonly shipped: string; readonly released: string }): { readonly files: Files; readonly write: Map<string, Uint8Array>; readonly loaded: Loaded & { manifest: SnapshotManifest } } {
  const files: Files = new Map(head?.files);
  const refused: Problem[] = [];
  const write = new Map<string, Uint8Array>();
  for (const [path, bytes] of change.write) {
    if (!classifyPath(path)) refused.push({ path, message: pathProblem(path) ?? "Under agents/, tools/, plays/ and memory/ Brain reads agents/<name>/agent.toml and prompt.md, tools/<name>/<file>, plays/<name>.toml and memory/<name>.md (or memory/<name>.fr.md, .ar.md); this path is none of them" });
    else if ([...files.keys()].some((other) => other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) refused.push({ path, message: "a file and a folder cannot have the same name" });
    const before = files.get(path);
    // A file that was not read (an attached document) is written whatever it is given.
    if (!before || before === UNREAD || Buffer.compare(before, bytes) !== 0) write.set(path, bytes);
    files.set(path, bytes);
  }
  for (const path of change.remove) if (!files.delete(path)) refused.push({ path, message: "the workspace has no such file" });
  if (refused.length > 0) throw new BrainError("INVALID_INPUT", "The change names files that cannot be written or removed", refused);
  const loaded = loadWorkspace(files, packs.shipped, packs.released);
  if (!loaded.manifest) throw new BrainError("INVALID_WORKSPACE", "The workspace would not be valid, so nothing was changed", loaded.problems);
  return { files, write, loaded: { ...loaded, manifest: loaded.manifest } };
}

/** The author of a change as the Open Knowledge Format names an actor: a person, or an agent at the commit it worked from. */
export const actorName = (author: Author, version: string): string => (author.email === "brain@localhost" ? `${author.name}/${version || "brain"}` : `human:${author.email}`);

/** A memory entry whose text changes cannot keep who wrote and checked the text before (okf.ts, `restamped`). */
function honest(head: { readonly files: Files; readonly commit: string } | undefined, change: FolderChange, nowMs: number): FolderChange {
  const write = new Map(change.write);
  for (const [path, bytes] of change.write) {
    const before = head?.files.get(path);
    if (!before || classifyPath(path)?.kind !== "memory") continue;
    const decode = (held: Uint8Array): string => new TextDecoder().decode(held);
    const next = restamped(decode(before), decode(bytes), actorName(change.author, head?.commit.slice(0, 12) ?? ""), new Date(nowMs).toISOString());
    if (next !== undefined) write.set(path, new TextEncoder().encode(next));
  }
  return { ...change, write };
}

/**
 * Validates the folder as it would be after the change; only a valid one is written and committed. An invalid one is refused with the
 * path and message of each problem, and nothing changes. A new folder (no repository yet) is created by its first change.
 */
export function commitFolder(gov: Gov, slug: string, change: FolderChange): Promise<Committed> {
  const dir = workspaceDir(gov, slug);
  return inTurn(dir, async () => {
    const head = existsSync(join(dir, ".git")) ? await readHead(dir) : undefined;
    if (change.onlyAtCommit && head?.commit !== change.onlyAtCommit.commit) throw change.onlyAtCommit.refusal;
    const packs = { shipped: gov.packsDir, released: releasedDirOf(gov.dataDir) };
    const recorded = honest(head, change, gov.clock.nowMs());
    let made = applied(head, recorded, packs);
    guardRunnerDomain(head?.files, made.loaded.manifest, change.instanceAdmin);
    // The commit that makes a workspace the platform workspace also gives it an editable copy of every shipped pack.
    if (guardPlatform(gov, slug, head?.files, made.loaded.manifest, change.instanceAdmin)) {
      const seeds = [...seedPacks(gov)].filter(([path]) => !head?.files.has(path) && !change.write.has(path));
      made = applied(head, { ...recorded, write: new Map([...seeds, ...recorded.write]) }, packs);
    }
    const { write, loaded } = made;
    // A file that was not read is compared here, with itself alone: written as it already is, it makes no commit.
    for (const [path, bytes] of write) {
      if (!head || head.files.get(path) !== UNREAD) continue;
      const kept = await readBlobAt(dir, head.commit, path);
      if (kept && Buffer.compare(kept, bytes) === 0) write.delete(path);
    }
    const paths = [...write.keys(), ...change.remove];
    const commit = head && paths.length === 0 ? head.commit : await commitChange(dir, { ...change, write });
    return { commit, snapshotDigest: storeSnapshot(gov, loaded), manifest: loaded.manifest, paths };
  });
}

/** What a change would make of the folder, without writing anything: the files as they are now and the manifest they would give. */
export function checkFolder(gov: Gov, slug: string, change: Pick<FolderChange, "write" | "remove">): Promise<{ readonly before: Files; readonly manifest: SnapshotManifest }> {
  const dir = workspaceDir(gov, slug);
  return inTurn(dir, async () => {
    const head = await readHead(dir);
    return { before: head.files, manifest: applied(head, change, { shipped: gov.packsDir, released: releasedDirOf(gov.dataDir) }).loaded.manifest };
  });
}

/**
 * A snapshot of the folder as a change would make it, stored for a replay to run on; nothing is written to the folder and nothing becomes
 * active. Without a change it is the folder as committed.
 */
export function candidateSnapshot(gov: Gov, slug: string, change: Pick<FolderChange, "write" | "remove">): Promise<{ readonly commit: string; readonly snapshotDigest: Digest; readonly manifest: SnapshotManifest }> {
  const dir = workspaceDir(gov, slug);
  return inTurn(dir, async () => {
    const head = await readHead(dir);
    const { loaded } = applied(head, change, { shipped: gov.packsDir, released: releasedDirOf(gov.dataDir) });
    return { commit: head.commit, snapshotDigest: storeSnapshot(gov, loaded), manifest: loaded.manifest };
  });
}

/** The folder as it is committed now, ready to be made the active snapshot, when it holds a commit with `message` made on `parent`. */
export function committedWith(gov: Gov, slug: string, parent: string, message: string): Promise<Committed | undefined> {
  const dir = workspaceDir(gov, slug);
  return inTurn(dir, async () => {
    const loaded = await loadFolder(gov, slug);
    if ((await findCommit(dir, loaded.commit, parent, message)) === undefined) return undefined;
    if (!loaded.manifest) throw new BrainError("INVALID_WORKSPACE", "The workspace's folder is not valid, so the change cannot be taken up", loaded.problems);
    return { commit: loaded.commit, snapshotDigest: storeSnapshot(gov, { ...loaded, manifest: loaded.manifest }), manifest: loaded.manifest, paths: [] };
  });
}

/**
 * The workspaces whose folder was not valid when Brain started, so they go on with the files of an earlier commit: Health says it until a
 * valid commit is activated. Found again at each start, so it is kept in memory only.
 */
const invalid = new WeakMap<Gov, Map<string, readonly Problem[]>>();
export const invalidFolder = (gov: Gov, workspaceId: string): readonly Problem[] | undefined => invalid.get(gov)?.get(workspaceId);

/** Makes a committed folder the workspace's active snapshot. Work already created keeps the snapshot it was created with. */
export function activate(gov: Gov, db: Db, workspaceId: string, committed: Committed, actor: Actor, type: "workspace.created" | "workspace.changed"): void {
  invalid.get(gov)?.delete(workspaceId);
  const { manifest, snapshotDigest, commit } = committed;
  db.prepare(`INSERT INTO snapshots(workspace_id, digest, commit_sha, created_at_ms) VALUES (?,?,?,?)
    ON CONFLICT(workspace_id, digest) DO UPDATE SET commit_sha=excluded.commit_sha`).run(workspaceId, snapshotDigest, commit, gov.clock.nowMs());
  const before = (db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(workspaceId) as { digest: string } | undefined)?.digest;
  const wasPublic = before !== undefined && before !== "" && (manifestOf(gov, before as Digest) as { visibility?: string }).visibility === "public";
  db.prepare("UPDATE workspaces SET active_snapshot=?, name=?, description=? WHERE id=?").run(snapshotDigest, manifest.name, manifest.description, workspaceId);
  if (type === "workspace.changed" && wasPublic !== (manifest.visibility === "public")) {
    append(db, { type: "workspace.visibility", workspaceId, subject: `workspace:${workspaceId}`, payload: { visibility: manifest.visibility, commit }, actor });
  }
  for (const hook of gov.onActivate) hook(workspaceId, manifest);
  append(db, { type, workspaceId, subject: `workspace:${workspaceId}`, payload: { commit, snapshotDigest, paths: [...committed.paths] }, actor });
}

export function commitOf(db: Db, workspaceId: string, digest: Digest): string {
  return (db.prepare("SELECT commit_sha FROM snapshots WHERE workspace_id=? AND digest=?").get(workspaceId, digest) as { commit_sha: string }).commit_sha;
}

const BASELINE_CHANGED = "packs.baseline_changed";

/** The shipped packs a workspace uses whose content changed with a version of Brain since it began to use them as shipped, and when. */
export function baselineChanges(db: Db, workspaceId: string, manifest: SnapshotManifest): Array<{ pack: string; at: number }> {
  const seen = new Map<string, { to: string; at: number }>();
  for (const row of db.prepare(`SELECT payload_json AS payload, created_at_ms AS at FROM events WHERE subject=? AND type='${BASELINE_CHANGED}' ORDER BY seq DESC LIMIT 100`).all(`workspace:${workspaceId}`) as Array<{ payload: string; at: number }>) {
    const { pack, to } = JSON.parse(row.payload) as { pack: string; to: string };
    if (!seen.has(pack)) seen.set(pack, { to, at: row.at });
  }
  // Said while the workspace still reads that content: a pin, or another change, says its own.
  return [...seen].flatMap(([pack, change]) => (manifest.closure?.[pack]?.pin === 0 && manifest.closure[pack].digest === change.to ? [{ pack, at: change.at }] : []));
}

/**
 * At start: a folder whose committed content (or whose packs) no longer match the active snapshot is activated again if it is valid. This
 * finishes a change that was committed just before a crash and takes in packs that changed with a new version of Brain.
 */
export async function reconcile(gov: Gov): Promise<void> {
  for (const workspace of gov.db.prepare("SELECT id, slug, active_snapshot AS snapshotDigest FROM workspaces WHERE status='active'").all() as Array<Pick<WorkspaceRow, "id" | "slug" | "snapshotDigest">>) {
    const loaded = await loadFolder(gov, workspace.slug);
    if (!loaded.manifest) {
      // It keeps its earlier snapshot, which may allow what the folder no longer does: Health says so as long as it holds.
      const known = invalid.get(gov) ?? new Map<string, readonly Problem[]>();
      invalid.set(gov, known.set(workspace.id, loaded.problems));
      log("warn", "workspace.reconcile_invalid", { workspace: workspace.slug, problems: loaded.problems.map((problem) => `${problem.path}: ${problem.message}`).join("; ") });
      continue;
    }
    const committed: Committed = { commit: loaded.commit, snapshotDigest: storeSnapshot(gov, { ...loaded, manifest: loaded.manifest }), manifest: loaded.manifest, paths: [] };
    if (committed.snapshotDigest !== workspace.snapshotDigest) {
      const before = manifestOf(gov, workspace.snapshotDigest);
      tx(gov.db, () => {
        activate(gov, gov.db, workspace.id, committed, SYSTEM, "workspace.changed");
        // A pack used as Brain ships it holds what this version ships: that it changed is recorded, since nobody pinned or chose it.
        for (const [pack, { pin, digest }] of Object.entries(committed.manifest.closure)) {
          // A snapshot written before closures were recorded says nothing of what it held.
          const was = (before.closure as SnapshotManifest["closure"] | undefined)?.[pack];
          if (pin === 0 && was?.pin === 0 && was.digest !== digest) append(gov.db, { type: BASELINE_CHANGED, workspaceId: workspace.id, subject: `workspace:${workspace.id}`, payload: { pack, from: was.digest, to: digest }, actor: SYSTEM });
        }
      });
      log("info", "workspace.reconciled", { workspace: workspace.slug, commit: committed.commit.slice(0, 12) });
    }
  }
}
