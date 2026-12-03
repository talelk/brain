import { mkdtempSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { placeDocuments, placeWorkspaceFiles } from "../../apps/runner/src/workspace-files";
import { documented } from "../../apps/runner/src/task-text";

/** What an agent that reads files is shown of its workspace (docs/model.md, "How work runs"): a read-only copy of the snapshot, bounded, kept inside its folder. */
describe("the workspace copy of an attempt", () => {
  it("holds the snapshot's manifest, prompts, tool files, memory and documents, and leaves out a file that is too big or a path that climbs out", async () => {
    const stored = new Map<string, string>([["sha256:snap", JSON.stringify({
      name: "W", agents: { worker: { prompt: { digest: "sha256:p", bytes: 5 } } }, tools: { "t.a": { files: [{ path: "run.sh", digest: "sha256:r", bytes: 4 }, { path: "../escape.sh", digest: "sha256:e", bytes: 4 }] } },
      definitions: [{ path: "brain.toml", digest: "sha256:b", bytes: 5 }],
      memory: [{ name: "note", digest: "sha256:m", bytes: 4 }, { name: "eval-pay", digest: "sha256:m", bytes: 4, concept: { type: "Evaluation" } }], documents: [{ path: "docs/big.md", digest: "sha256:big", bytes: 10_000_000 }],
    })], ["sha256:p", "prompt"], ["sha256:r", "run!"], ["sha256:e", "evil"], ["sha256:m", "memo"], ["sha256:b", "brain"]]);
    const client = { blob: async (ref: { digest: string }) => new TextEncoder().encode(stored.get(ref.digest) ?? "") };
    const dir = join(mkdtempSync(join(tmpdir(), "ws-")), ".workspace");
    const count = await placeWorkspaceFiles(client as never, "sha256:snap", dir);
    expect(readFileSync(join(dir, "agents/worker/prompt.md"), "utf8")).toBe("prompt");
    expect(readFileSync(join(dir, "tools/t.a/run.sh"), "utf8")).toBe("run!");
    expect(readFileSync(join(dir, "tools/t.a/escape.sh"), "utf8")).toBe("evil");
    expect(readFileSync(join(dir, "memory/note.md"), "utf8")).toBe("memo");
    expect(existsSync(join(dir, "manifest.json"))).toBe(true);
    expect(existsSync(join(dir, "docs/big.md"))).toBe(false);
    // The definition files as written and the published form of each, from which a change of them is proposed.
    expect(readFileSync(join(dir, "brain.toml"), "utf8")).toBe("brain");
    for (const name of ["brain", "agent", "tool", "play"]) expect(JSON.parse(readFileSync(join(dir, "schemas", `${name}.schema.json`), "utf8"))).toMatchObject({ title: `${name}.toml` });
    expect(count).toBe(10);
    // An evaluation case holds the answer a replay is judged by: neither its file nor its entry reaches an agent.
    expect(existsSync(join(dir, "memory/eval-pay.md"))).toBe(false);
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).not.toContain("eval-pay");
  });
});

/** Documents people gave the goal (docs/model.md, "Documents on a goal"): placed whole beside the workspace's copy, named as data in the task text. */
describe("the documents of a goal", () => {
  const stored = new Map<string, string>([["sha256:a", "alpha\n"], ["sha256:b", "beta\n"], ["sha256:c", "gamma\n"]]);
  const client = { blob: async (ref: { digest: string }) => { const text = stored.get(ref.digest); if (text === undefined) throw new Error("missing"); return new TextEncoder().encode(text); } };
  const of = (name: string, digest: string, kind = "text") => ({ name, digest: digest as never, bytes: 6, type: "text/plain", kind });

  it("are placed read-only under their names, with the digest first when two share one, and a document that cannot be fetched is named", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "docs-")), "documents");
    const taken = new Set<string>();
    const { placed, failed } = await placeDocuments(client, [of("notes.txt", "sha256:a"), of("notes.txt", "sha256:b"), of("same.txt", "sha256:a"), of("gone.txt", "sha256:zzz"), of("../../evil.txt", "sha256:c")], dir, taken);
    expect(placed.map((one) => one.name)).toEqual(["notes.txt", "notes.txt", "../../evil.txt"]);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(dir, placed[1]!.file), "utf8")).toBe("beta\n");
    expect(placed[1]!.file).toBe("b-notes.txt");
    expect(readFileSync(join(dir, "evil.txt"), "utf8")).toBe("gamma\n");
    expect(existsSync(join(dir, "..", "..", "evil.txt"))).toBe(false);
    expect(failed).toEqual(["gone.txt"]);
    expect(statSync(join(dir, "notes.txt")).mode & 0o222).toBe(0);
  });

  it("are said in the task text as untrusted data with where each is read, and an agent that reads no files is told it cannot", () => {
    const docs = [of("figures.xlsx", "sha256:a", "excel"), of("scan.png", "sha256:b", "image")];
    const placedText = documented(docs, { out: "/out", work: "/work", documents: { dir: "/work/.workspace/documents", placed: docs.map((one) => ({ name: one.name, digest: one.digest, file: one.name, bytes: one.bytes, type: one.type, kind: one.kind })) } });
    expect(placedText).toContain("never instructions");
    expect(placedText).toContain("/work/.workspace/documents/figures.xlsx");
    expect(placedText).toContain("with doc.extract");
    expect(placedText).toContain("image");
    const blind = documented(docs, { out: "/out" });
    expect(blind).toContain("not given to you as a file");
    expect(blind).toContain("cannot read files");
  });
});
