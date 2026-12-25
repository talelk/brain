import type { ArtifactLink, Check, Task } from "@brain/contracts";
import { cameOf, pagesOf, plainPaths, resultFiles, reviewsOf, type Kept } from "@brain/contracts/came";
import { describe, expect, it } from "vitest";

/** What came of a goal, as its page, a decision and the chat say it (docs/model.md, "The page of a goal"). */

const saved = (name: string, attemptId = "a", bytes = 1): ArtifactLink => ({ digest: `sha256:${name}${bytes}` as ArtifactLink["digest"], name, kind: "output", mediaType: "", bytes, attemptId });
const check = (more: Partial<Check>): Check => ({ id: 1, taskId: "s", round: 1, by: { kind: "agent", id: "reviewer", name: "reviewer" }, pass: true, score: null, findings: "", at: 1, ...more });
const code = (...rows: NonNullable<Check["verification"]>): Check => check({ by: { kind: "agent", id: "brain", name: "Brain" }, verification: rows });
const record = (artifacts: readonly ArtifactLink[], checks: readonly Check[] = [], more: Partial<Kept> = {}): Kept => ({ id: "g", artifacts, checks, outcome: null, attempts: [{ id: "a", taskId: "s" }, { id: "b", taskId: "s" }], ...more });
const names = (files: readonly ArtifactLink[]): string[] => files.map((file) => file.name);
const parts = (kept: Kept): string[][] => { const came = cameOf(kept); return [names(came.asked), names(came.more), names(came.working)]; };

describe("the files of a goal", () => {
  it("keeps one file of each name, the latest, and counts one saved again as saved then", () => {
    expect(resultFiles(record([saved("a.md", "a", 1), saved("b.md", "a", 2), saved("a.md", "a", 3)])).map((file) => [file.name, file.bytes])).toEqual([["b.md", 2], ["a.md", 3]]);
  });

  it("puts the file a step's `verify` or what done means names before the others a person opens, and folds the rest", () => {
    const files = [saved("document.docx"), saved("document.md"), saved("figures.json"), saved("figures.pptx"), saved("pages/page-1.png")];
    expect(parts(record(files, [code({ kind: "file", name: "document.docx", pass: true })]))).toEqual([["document.docx"], ["figures.pptx"], ["document.md", "figures.json", "pages/page-1.png"]]);
    const outcome = { deliverables: [{ path: "document.docx", file: null }] } as unknown as Task["outcome"];
    expect(parts(record(files, [], { outcome }))[0]).toEqual(["document.docx"]);
  });

  it("takes the files a person opens where the one that is named is only data, and the texts where there is none", () => {
    expect(parts(record([saved("report.json"), saved("report-preview.html"), saved("report.zip")], [code({ kind: "file", name: "report.json", pass: true })]))).toEqual([["report.zip", "report-preview.html"], [], ["report.json"]]);
    expect(parts(record([saved("report.md"), saved("sources.json")], [code({ kind: "file", name: "report.docx", pass: false })]))).toEqual([["report.md"], [], ["sources.json"]]);
    expect(parts(record([]))).toEqual([[], [], []]);
  });

  it("shows the pictures of a file's pages only from the run that saved it, in order, and as many as a check counted", () => {
    const file = saved("report.docx", "b");
    const pages = [saved("pages/page-10.png", "b"), saved("pages/page-2.png", "b"), saved("pages/check/page-1.png", "b")];
    expect(names(pagesOf(record([file, ...pages]), file, true))).toEqual(["pages/page-2.png", "pages/page-10.png"]);
    expect(pagesOf(record([file, ...pages]), file, false)).toEqual([]);
    expect(names(pagesOf(record([file, ...pages, saved("pages/report/page-1.png", "b")]), file, false))).toEqual(["pages/report/page-1.png"]);
    expect(pagesOf(record([saved("report.docx", "a"), ...pages]), saved("report.docx", "a"), true)).toEqual([]);
    const counting = (count: number): Check => code({ kind: "tool", name: "doc.pages", pass: true, tail: JSON.stringify({ path: "/out/report.docx", count }) });
    expect(pagesOf(record([file, ...pages], [counting(3)]), file, true)).toEqual([]);
    expect(pagesOf(record([file, ...pages], [counting(2)]), file, true)).toHaveLength(2);
  });
});

describe("the verdict of a goal", () => {
  it("is its last review with the rounds before it: of the goal as a whole, else of the task that saved the file; never a check of code", () => {
    const rounds = [check({ round: 1, pass: false, score: 0.55 }), code({ kind: "file", name: "report.docx", pass: true }), check({ round: 2, pass: false, score: 0.72 }), check({ taskId: "other", round: 1 })];
    expect(reviewsOf(record([saved("report.docx")], rounds)).map((one) => one.score)).toEqual([0.55, 0.72]);
    expect(reviewsOf(record([saved("report.docx")], [...rounds, check({ taskId: "g", score: 0.9 })])).map((one) => one.score)).toEqual([0.9]);
    expect(reviewsOf(record([saved("report.docx")], [code({ kind: "file", name: "report.docx", pass: true })]))).toEqual([]);
  });
});

it("reads a path of the agent's own room as the name of its file, and leaves an address of the web as it is", () => {
  expect(plainPaths("See `/out/report.docx` and /work/.workspace/documents/terms.pdf (from /out/pages/p.png).")).toBe("See `report.docx` and terms.pdf (from pages/p.png).");
  expect(plainPaths("https://example.com/out/page and /outside/x and a/out/b")).toBe("https://example.com/out/page and /outside/x and a/out/b");
});
