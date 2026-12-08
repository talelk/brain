import { conceptText } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace } from "./work";

/** The long lists of a workspace are read a page at a time (docs/architecture.md, "Long lists"): its files and its memory entries. */
let harness: Harness;
let workspaceId: string;
const kinds = ["Note", "Decision", "Reference"];
const entry = (index: number, type: string, human: boolean): string =>
  conceptText({ type, title: `Rule ${index}`, ...(human ? { generated: { by: "worker", at: "2026-01-01T00:00:00Z" }, verified: [{ by: "human:Ada", at: "2026-01-02T00:00:00Z" }] } : {}) }, `Text of rule ${index}.`);

beforeAll(async () => {
  harness = await createHarness();
  const memory = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`rule-${String(index).padStart(2, "0")}`, entry(index, kinds[index % 3] as string, index % 5 === 0)]));
  ({ workspaceId } = await makeWorkspace(harness, "Pages", { memory }));
  await harness.admin.command("file.write", {
    workspaceId,
    files: [
      ...Array.from({ length: 6 }, (_, index) => ({ path: `docs/a/note-${index}.md`, content: `# Note ${index}\n` })),
      ...Array.from({ length: 4 }, (_, index) => ({ path: `docs/b/sheet-${index}.md`, content: `# Sheet ${index}\n` })),
      { path: "docs/b/inner/.gitkeep", content: "" },
      { path: "readme.txt", content: "hello\n" },
    ],
  });
});
afterAll(() => harness.close());

describe("the files of a workspace, a page at a time", () => {
  it("answers every file when nothing is asked, and a prefix, a search or a folder when it is", async () => {
    const all = await harness.admin.query("workspace.files", { workspaceId });
    expect(all).toMatchObject({ total: all.files.length, next: null });
    expect(all.files.map((file) => file.path)).toEqual([...all.files.map((file) => file.path)].sort());
    expect(all.files.map((file) => file.path)).toContain("docs/b/inner/.gitkeep");

    const prefixed = await harness.admin.query("workspace.files", { workspaceId, prefix: "docs/a/" });
    expect(prefixed.files.map((file) => file.path)).toEqual(Array.from({ length: 6 }, (_, index) => `docs/a/note-${index}.md`));
    expect(prefixed.files[0]).toMatchObject({ source: "workspace", bytes: 9 });

    // A search is over the whole path, in any case, and never shows a .gitkeep.
    expect((await harness.admin.query("workspace.files", { workspaceId, search: "SHEET-2" })).files.map((file) => file.path)).toEqual(["docs/b/sheet-2.md"]);
    expect((await harness.admin.query("workspace.files", { workspaceId, search: "inner" })).files).toEqual([]);

    // A folder: what is directly in it, and its folders with what they hold.
    const docs = await harness.admin.query("workspace.files", { workspaceId, folder: "docs" });
    expect(docs.files).toEqual([]);
    expect(docs.folders?.map((folder) => [folder.path, folder.files])).toEqual([["docs/a", 6], ["docs/b", 4]]);
    const top = await harness.admin.query("workspace.files", { workspaceId, folder: "" });
    expect(top.files.map((file) => file.path)).toContain("readme.txt");
    expect(top.folders?.map((folder) => folder.path)).toEqual(expect.arrayContaining(["docs", "memory"]));
    expect(top.folders?.find((folder) => folder.path === "docs")?.lastCommit).toMatchObject({ message: expect.any(String) as string });
    // A folder that holds only a .gitkeep is there, with no file.
    expect((await harness.admin.query("workspace.files", { workspaceId, folder: "docs/b" })).folders).toEqual([{ path: "docs/b/inner", files: 0, source: "workspace", lastCommit: expect.any(Object) as object }]);
  });

  it("pages by the last path read, and says where the list ends", async () => {
    const all = (await harness.admin.query("workspace.files", { workspaceId, prefix: "memory/" })).files.map((file) => file.path);
    const read: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await harness.admin.query("workspace.files", { workspaceId, prefix: "memory/", limit: 7, ...(cursor ? { cursor } : {}) });
      expect(page.total).toBe(all.length);
      read.push(...page.files.map((file) => file.path));
      pages += 1;
      if (page.next === null) break;
      expect(page.files).toHaveLength(7);
      cursor = page.next;
    }
    expect(read).toEqual(all);
    expect(pages).toBe(Math.ceil(all.length / 7));
  });
});

describe("the memory entries of a workspace, a page at a time", () => {
  it("lists them by kind and name, a page at a time, with the counts and the proposals on the first page only", async () => {
    const first = await harness.admin.query("memory.list", { workspaceId, limit: 12 });
    expect(first).toMatchObject({ found: 31, total: 31, kinds: { Note: 10, Decision: 10, Reference: 11 }, cases: [] });
    expect(first.entries).toHaveLength(12);
    expect(first.next).not.toBeNull();
    // By kind, then by name.
    expect(first.entries.map((one) => one.concept?.type)).toEqual([...first.entries.map((one) => one.concept?.type)].sort());
    const names: string[] = first.entries.map((one) => one.name);
    for (let cursor = first.next; cursor !== null;) {
      const page = await harness.admin.query("memory.list", { workspaceId, limit: 12, cursor });
      expect(page.proposals).toEqual([]);
      names.push(...page.entries.map((one) => one.name));
      cursor = page.next;
    }
    expect(new Set(names).size).toBe(31);
  });

  it("is searched by words of its names and titles, and narrowed by kind and by trust, each count leaving what the other filters leave", async () => {
    const found = await harness.admin.query("memory.list", { workspaceId, search: "rule 1" });
    expect(found.entries.map((one) => one.title).sort()).toEqual(["Rule 1", ...Array.from({ length: 10 }, (_, index) => `Rule ${10 + index}`)].sort());
    expect(found.found).toBe(found.entries.length);
    expect(found.total).toBe(31);
    const decisions = await harness.admin.query("memory.list", { workspaceId, kind: "Decision" });
    expect(decisions.entries.every((one) => one.concept?.type === "Decision")).toBe(true);
    expect(decisions.found).toBe(10);
    // The counts of the kinds do not narrow themselves, and the trusts follow the kind.
    expect(decisions.kinds).toEqual({ Note: 10, Decision: 10, Reference: 11 });
    expect(Object.values(decisions.trusts).reduce((sum, n) => sum + n, 0)).toBe(10);
    const reviewed = await harness.admin.query("memory.list", { workspaceId, trust: "human-reviewed" });
    expect(reviewed.found).toBe(6);
    expect(reviewed.entries.every((one) => one.concept?.trust === "human-reviewed")).toBe(true);
    expect(Object.values(reviewed.kinds).reduce((sum, n) => sum + n, 0)).toBe(6);
    expect((await harness.admin.query("memory.list", { workspaceId, search: "no such words" })).entries).toEqual([]);
  });

  it("answers one entry by its name, and none for a name it does not hold", async () => {
    expect((await harness.admin.query("memory.list", { workspaceId, name: "rule-07" })).entries.map((one) => one.name)).toEqual(["rule-07"]);
    expect((await harness.admin.query("memory.list", { workspaceId, name: "rule-99" })).entries).toEqual([]);
  });
});
