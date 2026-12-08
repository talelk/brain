import type { Digest } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace } from "./work";
import { factsOf, manifestOf, manifestsKept, MANIFEST_BYTES } from "../../apps/governor/src/workspace/store";

/** What the Governor keeps in memory is bounded by bytes (docs/architecture.md, "What the process keeps is bounded by bytes, not by count"). */
let harness: Harness;

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness.close(); });

describe("the manifests kept", () => {
  it("never pass their bytes, however many snapshots a workspace's work names, and what access needs of a snapshot stays", async () => {
    // A workspace of large Plays, edited again and again: each edit is a snapshot of its own, each manifest some hundred KB.
    const plays = Object.fromEntries(Array.from({ length: 12 }, (_, at) => [`play-${at}`, `title = "Play ${at}"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "${"Look at the state of things and say what you see. ".repeat(160)}"\n`]));
    const { workspaceId } = await makeWorkspace(harness, "Spread", { agents: { dev: {} }, plays });
    const digests: Digest[] = [];
    for (let edit = 0; edit < 60; edit += 1) {
      const changed = await harness.admin.command("file.write", { workspaceId, files: [{ path: "plays/play-0.toml", content: `title = "Play 0"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "${"Edit ".concat(String(edit), " ").repeat(1600)}"\n` }] });
      digests.push(changed.snapshotDigest);
    }
    const { gov } = harness.governor;
    const first = structuredClone(manifestOf(gov, digests[0] as Digest));
    for (const digest of digests) manifestOf(gov, digest);
    const kept = manifestsKept();
    expect(kept.bytes).toBeLessThanOrEqual(MANIFEST_BYTES);
    expect(kept.count).toBeLessThan(digests.length);
    expect(factsOf(gov, digests[0] as Digest)).toMatchObject({ platform: null, visibility: "private" });
    // An evicted manifest is read again as it was.
    expect(manifestOf(gov, digests[0] as Digest)).toEqual(first);
    expect(manifestsKept().bytes).toBeLessThanOrEqual(MANIFEST_BYTES);
  });
});
