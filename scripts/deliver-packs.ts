import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PACK_MANIFEST, splitPackRef } from "../packages/contracts/src/packs";
import { readPackManifest, writePackManifest } from "../packages/contracts/src/plugin";
import { signIn, type BrainClient } from "./brain-client";

/**
 * `pnpm packs:deliver [packs folder]`: gives a running Brain the packs shipped with this version. The admin workspace keeps an editable copy
 * of each under `packs/<name>/` and releases come from it, so a change to a shipped pack reaches the workspaces only through that copy. Each
 * shipped pack is written into the copy (a file the pack no longer has is removed, and the copy's `version` stays; what was edited in a copy
 * is replaced and stays in that folder's history), a pack whose copy changed is released (after the packs it requires, one of which is
 * released too when it has no release yet), and every workspace is moved to the latest releases, except a release that did worse than the
 * one before, which is said and left for an admin to roll out. Safe to repeat. Needs an admin workspace.
 *
 * Environment: BRAIN_URL (default http://localhost:3100), BRAIN_ADMIN_EMAIL, BRAIN_ADMIN_PASSWORD (a platform administrator).
 */
export async function deliverPacks({ command, query }: BrainClient, root: string): Promise<void> {
  const workspaces = ((await query("me")) as { workspaces: Array<{ id: string; slug: string; platform: string | null }> }).workspaces;
  const adminId = workspaces.find((one) => one.platform === "admin")?.id;
  if (!adminId) throw new Error("this Brain has no admin workspace this person can see, so no pack can be delivered");
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
  const existing = ((await query("workspace.files", { workspaceId: adminId })) as { files: Array<{ path: string }> }).files.map((file) => file.path);
  const changed: string[] = [];
  for (const pack of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)) {
    const shipped = new Map<string, string>(walk(join(root, pack)).map((path) => [`packs/${pack}/${relative(join(root, pack), path).split(sep).join("/")}`, readFileSync(path, "utf8")]));
    const before = ((await query("pack.files", { workspaceId: adminId, name: pack, version: "working" }).catch(() => ({ files: [] }))) as { files: Array<{ path: string; content: string }> }).files;
    const version = readPackManifest(before.find((file) => file.path === PACK_MANIFEST)?.content ?? "").pack?.version ?? 0;
    const manifest = `packs/${pack}/${PACK_MANIFEST}`;
    if (version > 0 && shipped.has(manifest)) shipped.set(manifest, writePackManifest(shipped.get(manifest)!, { version }));
    const writes = [...shipped].filter(([path, content]) => before.find((file) => `packs/${pack}/${file.path}` === path)?.content !== content);
    const removes = existing.filter((path) => path.startsWith(`packs/${pack}/`) && !shipped.has(path));
    if (writes.length === 0 && removes.length === 0) continue;
    await command("file.write", { workspaceId: adminId, files: writes.map(([path, content]) => ({ path, content })), remove: removes, message: `Deliver the shipped ${pack} pack` });
    changed.push(pack);
  }
  // A release names the release of each pack it requires, so packs are released in that order, and a required one that has none is released too.
  const requires = (pack: string): string[] => {
    const manifest = join(root, pack, PACK_MANIFEST);
    return (readPackManifest(readFileSync(manifest, "utf8")).pack?.requires ?? []).map((ref) => splitPackRef(ref).name);
  };
  const released = new Map(((await query("packs.list", {})) as { packs: Array<{ name: string; version: number }> }).packs.map((pack) => [pack.name, pack.version]));
  const done = new Set<string>();
  const release = async (pack: string): Promise<void> => {
    if (done.has(pack)) return;
    done.add(pack);
    for (const needed of requires(pack)) if (changed.includes(needed) || (released.get(needed) ?? 0) === 0) await release(needed);
    console.log(`released  ${pack}  v${((await command("pack.release", { workspaceId: adminId, name: pack })) as { version: number }).version}`);
  };
  for (const pack of changed) await release(pack);
  const moved = (await command("packs.updateAll", { workspaceId: adminId })) as { updated: unknown[]; failed: Array<{ slug: string; message: string }>; held: Array<{ pack: string; release: number; previous: number }> };
  console.log(`updated   ${moved.updated.length} workspaces${moved.failed.length > 0 ? `, failed: ${moved.failed.map((one) => `${one.slug} (${one.message})`).join(", ")}` : ""}`);
  for (const one of moved.held) console.log(`held back ${one.pack}@${one.release}: it did worse than ${one.previous === 0 ? "the shipped version" : `v${one.previous}`}; roll it out in Knowledge, Packs`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { BRAIN_URL: url = "http://localhost:3100", BRAIN_ADMIN_EMAIL: email, BRAIN_ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error("set BRAIN_ADMIN_EMAIL and BRAIN_ADMIN_PASSWORD");
  await deliverPacks(await signIn(url, email, password), resolve(process.argv[2] ?? fileURLToPath(new URL("../packs", import.meta.url))));
}
