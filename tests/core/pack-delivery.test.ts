import { cpSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { deliverPacks } from "../../scripts/deliver-packs";
import { tempDir, writeFiles } from "../runner/git-repo";
import { createHarness, type Harness } from "./harness";

/** A new version's shipped packs reach a workspace pinned to a release through the admin workspace's copy (docs/architecture.md section 4). */
let harness: Harness;
afterAll(() => harness.close());

describe("delivering the shipped packs", () => {
  it("writes them into the admin workspace's copy, releases what changed and moves the pinned workspaces; again, it changes nothing", async () => {
    const packsDir = fileURLToPath(new URL("../../packs", import.meta.url));
    harness = await createHarness({ packsDir });
    const admin = await harness.createWorkspace({ name: "Brain admin", packs: ["base", "platform"], platform: "admin" });
    await harness.admin.command("pack.release", { workspaceId: admin.workspaceId, name: "base" });
    const pinned = await harness.createWorkspace({ name: "Pinned", packs: ["base"] });
    const toml = (await harness.admin.query("file.read", { workspaceId: pinned.workspaceId, path: "brain.toml" })).content;
    await harness.admin.command("file.write", { workspaceId: pinned.workspaceId, files: [{ path: "brain.toml", content: toml.replace('"base"', '"base@1"') }] });
    const shipped = join(tempDir("shipped"), "packs");
    cpSync(packsDir, shipped, { recursive: true });
    writeFiles(shipped, { "base/io.github.talelk.brain/agents/planner/prompt.md": "Plan in short steps.\n" });
    const prompt = async (): Promise<string> => (await harness.admin.query("file.read", { workspaceId: pinned.workspaceId, path: "agents/planner/prompt.md" })).content;
    const releases = async (): Promise<number> => (await harness.admin.query("packs.list", {})).packs.find((pack) => pack.name === "base")!.version;
    const brain = { command: (type: string, input: unknown) => harness.admin.command(type as never, input as never), query: (type: string, input: unknown = {}) => harness.admin.query(type as never, input as never) };
    expect(await prompt()).not.toBe("Plan in short steps.\n");
    await deliverPacks(brain, shipped);
    expect(await prompt()).toBe("Plan in short steps.\n");
    const released = await releases();
    await deliverPacks(brain, shipped);
    expect(await releases()).toBe(released);
    // Every shipped pack is written, released and rolled out twice: 17 s on a quiet machine, 33 s alone at a load of 10, over a minute beside
    // three other test files there.
  }, 240_000);
});
