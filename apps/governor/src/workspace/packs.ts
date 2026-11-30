import { BrainError, PACK_MANIFEST, packContents, packPath, PLATFORM_PACK, readPackManifest, withPins, writePackManifest, type CommandOutputs, type Digest, type JsonValue, type PackImport, type PackInfo, type PackUpdate, type SnapshotManifest } from "@brain/contracts";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { log } from "../log";
import { readSecret } from "../trust/secrets";
import { listPacks, packDigest, readPack, readRelease, RELEASE_DIGEST, releasedDirOf, releasedNames, releasedVersions, summaryOf, type Files } from "./files";
import { checkImported, fetchPack } from "./pack-import";
import { readFolderAt, readHead, tagCommit, tags } from "./git";
import { loadWorkspace } from "./load";
import { packShapeProblems } from "./pack-shape";
import { lastRelease, releaseContent, releaseFirst } from "./pack-content";
import { adminWorkspace } from "./platform";
import { isCase, isCaseFile } from "../evaluation/case";
import { evaluatedPack, packEvaluation } from "../evaluation/results";
import { activate, commitFolder, getWorkspace, manifestOf, workspaceDir, type Committed } from "./store";

/**
 * Packs kept and delivered by the platform workspace (docs/model.md, "Packs are kept and delivered here"). A workspace pins a release in `brain.toml`;
 * a release is the content of `packs/<name>/` of the platform folder at one commit, frozen as `<data>/released/<name>@<n>/` and tagged `<name>@<n>`.
 */
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The packs the workspace uses that have a newer release than the one it is pinned to (the baseline is 0). */
export function updatesOf(gov: Gov, manifest: SnapshotManifest): PackUpdate[] {
  return manifest.packs.flatMap((pack) => {
    const latest = lastRelease(gov, pack);
    const pinned = manifest.pins?.[pack] ?? 0;
    return latest > pinned ? [{ pack, pinned, latest }] : [];
  });
}

/** The text of a brain.toml with each pack in `updates` pinned to its latest release; the rest of the file is as it was. */
function pinned(text: string, updates: readonly PackUpdate[]): string {
  const start = text.search(/^packs[ \t]*=[ \t]*\[/mu);
  const end = start < 0 ? -1 : text.indexOf("]", start);
  if (end < 0) return text;
  const list = text.slice(text.indexOf("[", start) + 1, end);
  const refs = [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1] as string);
  const next = withPins(refs, updates);
  // Each entry is replaced where it stands, so the way the list is written is kept; added entries follow the last one.
  let at = 0;
  const kept = list.replace(/"([^"]+)"/gu, () => JSON.stringify(next[at++]));
  const added = next.slice(refs.length).map((ref) => JSON.stringify(ref)).join(", ");
  const after = added === "" ? kept : kept.replace(/("[^"]*")(?![\s\S]*")/u, (last: string) => `${last}, ${added}`);
  return text.slice(0, text.indexOf("[", start) + 1) + after + text.slice(end);
}

/** `packs/<name>/<path>` for every file of every shipped pack: what the platform workspace starts with. */
export function seedPacks(gov: Gov): Map<string, Uint8Array> {
  const seed = new Map<string, Uint8Array>();
  for (const pack of listPacks(gov.packsDir)) for (const [path, bytes] of readPack(gov.packsDir, pack.name) ?? []) seed.set(`packs/${pack.name}/${path}`, bytes);
  return seed;
}

/** The files of a pack compared without the version its manifest names. */
const sameFiles = (a: Files, b: Files): boolean => {
  const without = (bytes: Uint8Array): string => (readPackManifest(decode(bytes)).pack ? writePackManifest(decode(bytes), { version: 0 }) : decode(bytes));
  const plain = (files: Files): Array<[string, string]> => [...files].map(([path, bytes]): [string, string] => [path, path === PACK_MANIFEST ? without(bytes) : Buffer.from(bytes).toString("base64")]).sort(([x], [y]) => (x < y ? -1 : 1));
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b));
};
const packOf = (files: Files, prefix: string): Files => new Map([...files].filter(([path]) => path.startsWith(prefix)).map(([path, bytes]) => [path.slice(prefix.length), bytes] as const));

async function platformFiles(gov: Gov): Promise<Files | undefined> {
  const platform = adminWorkspace(gov);
  return platform ? (await readHead(workspaceDir(gov, platform.slug))).files : undefined;
}

/** The content a release of the copy would hold; undefined while its manifest cannot be read. */
const contentOf = (gov: Gov, name: string, working: Files): { readonly digest: Digest } | undefined => {
  try { return releaseContent(gov, name, working); } catch { return undefined; }
};
/** The evaluation cases a pack's copy holds. */
const casesIn = (working: Files): number => [...packContents(working).files].filter(([path, bytes]) => /^memory\/[^/]+\.md$/u.test(path) && isCaseFile(path, decode(bytes))).length;

/** What the platform workspace shows of each shipped pack. */
async function infos(gov: Gov): Promise<PackInfo[]> {
  const folder = await platformFiles(gov);
  const admin = adminWorkspace(gov);
  const workspaces = (gov.db.prepare("SELECT slug, name, active_snapshot AS snapshot FROM workspaces WHERE active_snapshot != '' ORDER BY slug").all() as Array<{ slug: string; name: string; snapshot: string }>).map((row) => ({ ...row, manifest: manifestOf(gov, row.snapshot as never) }));
  const shipped = listPacks(gov.packsDir);
  // The packs the admin workspace wrote or imported, listed as their last release holds them, or their copy when none was made.
  const others = [...new Set([...[...(folder?.keys() ?? [])].flatMap((path) => /^packs\/([^/]+)\/plugin\.json$/u.exec(path)?.[1] ?? []), ...releasedNames(releasedDirOf(gov.dataDir))])]
    .filter((name) => !shipped.some((pack) => pack.name === name)).sort().flatMap((name) => {
      const latest = releasedVersions(releasedDirOf(gov.dataDir), name).at(-1);
      const files = latest === undefined ? packOf(folder ?? new Map(), `packs/${name}/`) : readPack(gov.packsDir, name, latest, releasedDirOf(gov.dataDir));
      const summary = files ? summaryOf(name, files, false) : undefined;
      return summary ? [summary] : [];
    });
  return [...shipped, ...others].map((pack): PackInfo => {
    const released = releasedVersions(releasedDirOf(gov.dataDir), pack.name);
    const working = folder ? packOf(folder, `packs/${pack.name}/`) : undefined;
    const last = released.at(-1);
    const base = last === undefined ? (pack.shipped ? readPack(gov.packsDir, pack.name) : undefined) : readPack(gov.packsDir, pack.name, last, releasedDirOf(gov.dataDir));
    const content = working && working.size > 0 ? contentOf(gov, pack.name, working) : undefined;
    const tested = admin ? packEvaluation(gov.db, admin.id, pack.name, content?.digest) : undefined;
    return {
      ...pack, version: last ?? 0, released,
      ...(working && working.size > 0 ? { working: { changed: !base || !sameFiles(working, base), cases: casesIn(working), tests: [...packContents(working).files.keys()].filter((path) => /^tools\/[^/]+\/test\.sh$/u.test(path)).length } } : {}),
      ...(tested ? { evaluation: tested } : {}),
      usedBy: workspaces.filter((row) => row.manifest.packs.includes(pack.name)).map((row) => ({ slug: row.slug, name: row.name, pin: row.manifest.pins?.[pack.name] ?? 0 })),
    };
  });
}

/** Writes a release's files under `<released>/<name>@<n>/` with the digest they have, and reads them back; nothing is written over an existing release. */
function freeze(gov: Gov, name: string, version: number, files: Files): { readonly target: string; readonly digest: Digest } {
  const released = releasedDirOf(gov.dataDir);
  const target = join(released, `${name}@${version}`);
  if (existsSync(target)) throw new BrainError("CONFLICT", `${name}@${version} is already released`);
  const digest = packDigest(files);
  for (const [path, bytes] of [...files, [RELEASE_DIGEST, encode(`${digest}\n`)] as const]) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), bytes, { mode: 0o444 });
  }
  if ("problem" in readRelease(released, name, version)) {
    unfreeze(target);
    throw new BrainError("INTERNAL", `${name}@${version} was not written as it should be, so nothing was released`);
  }
  return { target, digest };
}
const unfreeze = (target: string): void => {
  if (!existsSync(target)) return;
  for (const entry of readdirSync(target, { recursive: true, withFileTypes: true })) if (entry.isFile()) rmSync(join(entry.parentPath, entry.name), { force: true });
  rmSync(target, { recursive: true, force: true });
};

/**
 * At start: a release whose directory is gone is written again from its tag in the platform folder. One whose bytes are not those it was
 * released with is left as it is and used by nothing; it is said in the log, and removing its directory has it written again.
 */
export async function restoreReleases(gov: Gov): Promise<void> {
  const platform = adminWorkspace(gov);
  if (!platform) return;
  const dir = workspaceDir(gov, platform.slug);
  for (const [tag, commit] of await tags(dir)) {
    const match = /^([a-z][a-z0-9-]*)@([1-9][0-9]*)$/u.exec(tag);
    if (!match) continue;
    const [, name, version] = match as unknown as [string, string, string];
    const found = readRelease(releasedDirOf(gov.dataDir), name, Number(version));
    if (!("problem" in found)) continue;
    if (found.problem === "damaged") { log("error", "pack.release_damaged", { release: tag, message: "its files differ from release.digest, so it is not used; remove its directory to have it written again from its tag" }); continue; }
    const files = await readFolderAt(dir, commit, `packs/${name}/`);
    files.delete(RELEASE_DIGEST);
    freeze(gov, name, Number(version), files);
  }
}

/** What the audit log says of a release's test: what was tested, and why it went on all the same. */
type Gate = { readonly contentDigest: Digest; readonly evaluation?: string; readonly override?: string };

/**
 * A release is refused when the latest test of exactly this content failed, or when the pack holds evaluation cases and this content was
 * never tested; a person may release it all the same by saying why.
 */
function testedAs(gov: Gov, name: string, contentDigest: Digest, cases: number, override: string | undefined): Gate {
  const tested = evaluatedPack(gov.db, name, contentDigest);
  const refusal = tested && tested.failed > 0 ? { message: "failed", said: `The latest test of ${name} as it is now failed, so nothing was released` }
    : !tested && cases > 0 ? { message: "missing", said: `${name} has evaluation cases and was not tested as it is now, so nothing was released` } : undefined;
  if (refusal && override === undefined) throw new BrainError("CONFLICT", `${refusal.said}. Test it, or release it all the same by saying why`, [{ path: "evaluation", message: refusal.message }]);
  return { contentDigest, ...(tested ? { evaluation: tested.run } : {}), ...(refusal && override !== undefined ? { override } : {}) };
}

export function registerPacks({ gov: { registry } }: Governor): void {
  registry.query("packs.list", async (ctx) => ({ packs: await infos(ctx.gov) }));

  registry.query("pack.files", async (ctx, input) => {
    const workspace = getWorkspace(ctx.db, input.workspaceId);
    const manifest = manifestOf(ctx.gov, workspace.snapshotDigest);
    let files: Files | undefined;
    if (manifest.platform === "admin") {
      files = input.version === "working" ? packOf((await platformFiles(ctx.gov)) ?? new Map(), `packs/${input.name}/`) : readPack(ctx.gov.packsDir, input.name, input.version, releasedDirOf(ctx.gov.dataDir));
    } else if (manifest.packs.includes(input.name) && input.version !== "working") {
      files = readPack(ctx.gov.packsDir, input.name, input.version, releasedDirOf(ctx.gov.dataDir));
    } else throw new BrainError("NOT_FOUND", `This workspace does not use the pack ${input.name}`);
    if (!files || files.size === 0) throw new BrainError("NOT_FOUND", `There is no such version of ${input.name}`);
    return { files: [...files].filter(([, bytes]) => bytes.length <= 1_000_000 && !bytes.includes(0)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => ({ path, content: decode(bytes) })) };
  });

  registry.command<"pack.release", { readonly committed: Committed; readonly version: number; readonly name: string; readonly digest: Digest; readonly closure: SnapshotManifest["closure"]; readonly gate: Gate }>("pack.release", {
    async prepare(ctx, input) {
      const workspace = getWorkspace(ctx.db, input.workspaceId);
      if (manifestOf(ctx.gov, workspace.snapshotDigest).platform !== "admin") throw new BrainError("FORBIDDEN", "Only the admin workspace releases packs");
      const dir = workspaceDir(ctx.gov, workspace.slug);
      const content = releaseContent(ctx.gov, input.name, packOf((await readHead(dir)).files, `packs/${input.name}/`));
      const manifestPath = `packs/${input.name}/${PACK_MANIFEST}`;
      // A release names the release of each pack it requires, so what it holds never moves under it: one with no release is released first.
      if (content.unreleased.length > 0) throw releaseFirst(input.name, content.unreleased, "nothing was released");
      const version = Math.max(content.manifest.version, lastRelease(ctx.gov, input.name)) + 1;
      const files = content.files;
      const bumped = encode(writePackManifest(decode(files.get(PACK_MANIFEST) as Uint8Array), { version }));
      files.set(PACK_MANIFEST, bumped);
      const { target, digest } = freeze(ctx.gov, input.name, version, files);
      try {
        const check = loadWorkspace(new Map([["brain.toml", encode(`name = "Check"\n${input.name === PLATFORM_PACK ? "platform = \"admin\"\n" : ""}packs = ["${input.name}@${version}"]\n`)]]), ctx.gov.packsDir, releasedDirOf(ctx.gov.dataDir));
        if (!check.manifest) throw new BrainError("INVALID_WORKSPACE", `${input.name} would not be a valid pack as it is, so nothing was released`, check.problems);
        const shape = packShapeProblems(check.manifest, input.name);
        if (shape.length > 0) throw new BrainError("INVALID_WORKSPACE", `${input.name} leaves the shape of a pack, so nothing was released`, shape.map((one) => ({ path: `packs/${input.name}/${packPath(one.path)}`, message: one.message })));
        const cases = check.manifest.memory.filter((entry) => entry.source === input.name && isCase(entry)).length;
        const gate = testedAs(ctx.gov, input.name, content.digest, cases, input.override);
        const committed = await commitFolder(ctx.gov, workspace.slug, {
          write: new Map([[manifestPath, bumped]]), remove: [], message: `Release ${input.name} ${version}`, author: { name: ctx.user?.name ?? "Brain", email: ctx.user?.email ?? "brain@localhost" }, instanceAdmin: ctx.user?.instanceAdmin === true,
        });
        await tagCommit(dir, `${input.name}@${version}`, committed.commit);
        return { committed, version, name: input.name, digest, closure: check.manifest.closure, gate };
      } catch (e) {
        unfreeze(target);
        throw e;
      }
    },
    run(ctx, input, { committed, version, name, digest, closure, gate }): CommandOutputs["pack.release"] {
      activate(ctx.gov, ctx.db, input.workspaceId, committed, ctx.actor, "workspace.changed");
      // The audit chain holds the digest of what was released, and of what it names.
      append(ctx.db, { type: "pack.released", workspaceId: input.workspaceId, subject: `pack:${name}`, payload: { name, version, commit: committed.commit, digest, closure: closure as unknown as JsonValue, ...gate }, actor: ctx.actor });
      return { version };
    },
  });

  registry.command<"pack.import", { readonly committed: Committed; readonly imported: PackImport }>("pack.import", {
    async prepare(ctx, input) {
      const workspace = getWorkspace(ctx.db, input.workspaceId);
      if (manifestOf(ctx.gov, workspace.snapshotDigest).platform !== "admin") throw new BrainError("FORBIDDEN", "Only the admin workspace imports packs");
      const credential = input.credential === undefined ? undefined : readSecret(ctx.gov, workspace.id, input.credential);
      if (input.credential !== undefined && credential === undefined) throw new BrainError("INVALID_INPUT", `The secret ${input.credential} is not set`);
      const { commit, files } = await fetchPack(ctx.gov, { repo: input.repo, ref: input.ref, path: input.path, credential });
      const imported = { commit, ...checkImported(ctx.gov, files) };
      const prefix = `packs/${imported.name}/`;
      const before = (await readHead(workspaceDir(ctx.gov, workspace.slug))).files;
      // The pack's folder becomes what the repository holds: a file it no longer has goes too.
      const committed = await commitFolder(ctx.gov, workspace.slug, {
        write: new Map([...files].map(([path, bytes]) => [`${prefix}${path}`, bytes])),
        remove: [...before.keys()].filter((path) => path.startsWith(prefix) && !files.has(path.slice(prefix.length))),
        message: `Import ${imported.name} from ${input.repo} at ${commit.slice(0, 12)}`, author: { name: ctx.user?.name ?? "Brain", email: ctx.user?.email ?? "brain@localhost" }, instanceAdmin: ctx.user?.instanceAdmin === true,
      });
      return { committed, imported };
    },
    run(ctx, input, { committed, imported }): CommandOutputs["pack.import"] {
      activate(ctx.gov, ctx.db, input.workspaceId, committed, ctx.actor, "workspace.changed");
      append(ctx.db, { type: "pack.imported", workspaceId: input.workspaceId, subject: `pack:${imported.name}`, payload: { name: imported.name, repo: input.repo, commit: imported.commit, path: input.path, folderCommit: committed.commit }, actor: ctx.actor });
      return imported;
    },
  });

  registry.command<"packs.updateAll", { readonly done: Array<{ readonly workspaceId: string; readonly slug: string; readonly name: string; readonly packs: PackUpdate[]; readonly committed: Committed }>; readonly failed: Array<{ readonly slug: string; readonly message: string }> }>("packs.updateAll", {
    async prepare(ctx, input) {
      const platform = getWorkspace(ctx.db, input.workspaceId);
      if (manifestOf(ctx.gov, platform.snapshotDigest).platform !== "admin") throw new BrainError("FORBIDDEN", "Only the admin workspace updates the other workspaces");
      const rows = ctx.gov.db.prepare("SELECT id, slug, name, active_snapshot AS snapshot FROM workspaces WHERE status = 'active' AND active_snapshot != '' ORDER BY slug").all() as Array<{ id: string; slug: string; name: string; snapshot: string }>;
      const done: Array<{ workspaceId: string; slug: string; name: string; packs: PackUpdate[]; committed: Committed }> = [];
      const failed: Array<{ slug: string; message: string }> = [];
      for (const row of rows) {
        const packs = updatesOf(ctx.gov, manifestOf(ctx.gov, row.snapshot as never));
        if (packs.length === 0) continue;
        try {
          const dir = workspaceDir(ctx.gov, row.slug);
          const brain = (await readHead(dir)).files.get("brain.toml");
          if (!brain) throw new BrainError("NOT_FOUND", "The workspace has no brain.toml");
          const committed = await commitFolder(ctx.gov, row.slug, {
            write: new Map([["brain.toml", encode(pinned(decode(brain), packs))]]), remove: [], message: `Update ${packs.map((one) => `${one.pack} to v${one.latest}`).join(", ")}`,
            author: { name: ctx.user?.name ?? "Brain", email: ctx.user?.email ?? "brain@localhost" }, instanceAdmin: ctx.user?.instanceAdmin === true,
          });
          done.push({ workspaceId: row.id, slug: row.slug, name: row.name, packs, committed });
        } catch (e) {
          failed.push({ slug: row.slug, message: e instanceof Error ? e.message : String(e) });
        }
      }
      return { done, failed };
    },
    run(ctx, input, { done, failed }): CommandOutputs["packs.updateAll"] {
      for (const one of done) {
        activate(ctx.gov, ctx.db, one.workspaceId, one.committed, ctx.actor, "workspace.changed");
        append(ctx.db, { type: "packs.updated", workspaceId: one.workspaceId, subject: `workspace:${one.workspaceId}`, payload: { packs: one.packs.map((pack) => `${pack.pack}@${pack.latest}`), commit: one.committed.commit, by: input.workspaceId }, actor: ctx.actor });
      }
      return { updated: done.map(({ slug, name, packs }) => ({ slug, name, packs })), failed };
    },
  });
}
