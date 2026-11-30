import { PACK_NAMESPACE, PACK_SCHEMA, packPath } from "../../packages/contracts/src/packs";
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tempDir, writeFiles } from "../runner/git-repo";
import { createHarness, type Harness } from "./harness";

/**
 * What a release and a snapshot depend on is named exactly (docs/model.md, "Packs are kept and delivered here"): each pack's release and the
 * digest of its files, a release only over released packs, and bytes that are those that were released.
 */
const packsDir = join(tempDir("pins"), "packs");
cpSync(fileURLToPath(new URL("../../packs", import.meta.url)), packsDir, { recursive: true });
writeFiles(packsDir, {
  "extra/plugin.json": JSON.stringify({ $schema: PACK_SCHEMA, name: "extra", description: "Notes.", extensions: { [PACK_NAMESPACE]: { requires: ["base"] } } }),
  [`extra/${packPath("memory/note.md")}`]: "---\ntype: Note\ntitle: Note\n---\n\nKeep.\n",
});

let harness: Harness;
let platformId: string;
let alphaId: string;
const workspace = (workspaceId: string) => harness.admin.query("workspace.get", { workspaceId });
const setPacks = async (workspaceId: string, packs: string[]) => {
  const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
  return harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: content.replace(/^packs = .*$/mu, `packs = ${JSON.stringify(packs)}`) }] });
};
const events = <T>(type: string, workspaceId: string): T[] => (harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE type=? AND workspace_id=? ORDER BY seq").all(type, workspaceId) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as T);

beforeAll(async () => {
  harness = await createHarness({ packsDir });
  ({ workspaceId: platformId } = await harness.createWorkspace({ name: "Brain admin", packs: ["base", "platform"], platform: "admin" }));
  ({ workspaceId: alphaId } = await harness.createWorkspace({ name: "Alpha", packs: ["base"] }));
});
afterAll(() => harness.close());

describe("what a snapshot and a release depend on", () => {
  it("names every pack in use with its release and the digest of its files", async () => {
    const { snapshot } = await workspace(alphaId);
    expect(snapshot.closure).toEqual({ base: { pin: 0, digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u) as string } });
  });

  it("releases nothing over a required pack that has no release, and says which to release first", async () => {
    await expect(harness.admin.command("pack.release", { workspaceId: platformId, name: "extra" })).rejects.toMatchObject({
      code: "CONFLICT", message: expect.stringContaining("Release base first") as string, problems: [{ path: "requires.base", message: "base has no release yet" }],
    });
    expect(events("pack.released", platformId)).toEqual([]);
    expect(await harness.admin.command("pack.release", { workspaceId: platformId, name: "base" })).toEqual({ version: 1 });
    expect(await harness.admin.command("pack.release", { workspaceId: platformId, name: "extra" })).toEqual({ version: 1 });
    expect((await harness.admin.query("file.read", { workspaceId: platformId, path: "packs/extra/plugin.json" })).content).toContain('"base@1"');
  });

  it("writes the digest of a release beside its files, in the audit log and in the closure of who uses it", async () => {
    const said = readFileSync(join(harness.dataDir, "released", "extra@1", "release.digest"), "utf8").trim();
    expect(events<{ name: string; digest: string }>("pack.released", platformId).at(-1)).toMatchObject({ name: "extra", digest: said, closure: { base: { pin: 1 }, extra: { pin: 1, digest: said } } });
    await setPacks(alphaId, ["extra@1"]);
    expect((await workspace(alphaId)).snapshot.closure).toMatchObject({ base: { pin: 1 }, extra: { pin: 1, digest: said } });
    expect((await harness.admin.query("pack.files", { workspaceId: platformId, name: "extra", version: 1 })).files.map((file) => file.path)).not.toContain("release.digest");
  });

  it("refuses a release whose bytes differ from what was released, and writes a missing one again from its tag", async () => {
    const note = join(harness.dataDir, "released", "extra@1", packPath("memory/note.md"));
    const before = (await workspace(alphaId)).snapshotDigest;
    await setPacks(alphaId, ["base"]);
    chmodSync(note, 0o644);
    writeFileSync(note, "---\ntype: Note\ntitle: Note\n---\n\nChanged.\n");
    await expect(setPacks(alphaId, ["extra@1"])).rejects.toMatchObject({ code: "INVALID_WORKSPACE", problems: [expect.objectContaining({ message: expect.stringContaining("release.digest") as string })] });
    // Starting again leaves the damaged release as it is: it is never written over.
    await harness.restart();
    expect(readFileSync(note, "utf8")).toContain("Changed.");
    await expect(setPacks(alphaId, ["extra@1"])).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    rmSync(join(harness.dataDir, "released", "extra@1"), { recursive: true, force: true });
    await harness.restart();
    expect(existsSync(join(harness.dataDir, "released", "extra@1", "release.digest"))).toBe(true);
    await setPacks(alphaId, ["extra@1"]);
    expect((await workspace(alphaId)).snapshotDigest).toBe(before);
  });

  it("records, and says, that a pack used as shipped holds something else with a new version of Brain", async () => {
    await setPacks(alphaId, ["base"]);
    const from = (await workspace(alphaId)).snapshot.closure["base"]!.digest;
    expect((await workspace(alphaId)).baselines).toEqual([]);
    writeFiles(packsDir, { [`base/${packPath("agents/worker/prompt.md")}`]: "# Worker\nWork carefully.\n" });
    await harness.restart();
    const after = await workspace(alphaId);
    const to = after.snapshot.closure["base"]!.digest;
    expect(to).not.toBe(from);
    expect(events("packs.baseline_changed", alphaId)).toEqual([{ pack: "base", from, to }]);
    expect(after.baselines).toEqual([{ pack: "base", at: expect.any(Number) as number }]);
    // A workspace that pins a release reads that release: nothing of it changed, and nothing is said.
    await setPacks(alphaId, ["base@1"]);
    expect((await workspace(alphaId)).baselines).toEqual([]);
  });
});
