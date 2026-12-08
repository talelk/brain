import type { Page } from "@playwright/test";
import { expect, openWorkspace, signIn, starter, test } from "./stack";

/** Long lists and what a page asks for (docs/architecture.md, "Long lists"): Memory and Files are read a page at a time, and a navigation asks for the overview once. */
const entry = (index: number): string => `---\ntype: ${["Note", "Decision", "Reference"][index % 3]}\ntitle: Rule ${index} about ${["billing", "support", "release", "security"][index % 4]}\n---\n\nThe text of rule ${index}.\n`;

/** The queries a page sends while it is loaded: their types, with the answer's size. */
function record(page: Page): { sent: () => string[]; clear: () => void } {
  let sent: string[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/v1/query")) return;
    const asked = JSON.parse(request.postData() ?? "{}") as { type: string; input: { view?: string } };
    sent.push(`${asked.type}${asked.input.view ? `:${asked.input.view}` : ""}`);
  });
  return { sent: () => sent, clear: () => { sent = []; } };
}

test("Memory of 150 entries is searched, narrowed by kind and read a page at a time, and a page asks for the overview once and never for the whole workspace @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write(Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`memory/rule-${String(index).padStart(3, "0")}.md`, entry(index)])));
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  const seen = record(page);
  seen.clear();
  await page.goto(`${page.url().replace(/\/$/u, "")}/knowledge/memory`);
  const list = page.getByRole("list", { name: "Memory" });
  await expect(list.getByRole("link").first()).toBeVisible();
  // Only what is near the view is drawn, and the answer is a page.
  expect(await list.getByRole("link").count()).toBeLessThan(40);
  await expect(page.getByText(/^\d+ of 151$/u).first()).toBeVisible();
  expect(seen.sent().filter((type) => type === "overview")).toHaveLength(1);
  expect(seen.sent().filter((type) => type === "workspace.get")).toEqual([]);

  // Typing finds an entry that is not on the first page; a kind narrows to its own; both are cleared together.
  await page.getByRole("searchbox", { name: "Search memory" }).fill("rule 149");
  await expect(list.getByRole("link")).toHaveCount(1);
  await expect(list.getByRole("link", { name: /Rule 149/u })).toBeVisible();
  // The screen is not torn down while the answer to the new question comes: the search box keeps its place and its words.
  await expect(page.getByRole("searchbox", { name: "Search memory" })).toBeFocused();
  await expect(page.getByRole("searchbox", { name: "Search memory" })).toHaveValue("rule 149");
  await page.getByRole("searchbox", { name: "Search memory" }).fill("billing");
  await expect(page.getByRole("group", { name: "Show by kind" }).getByRole("button", { name: /^Decision/u })).toBeVisible();
  await page.getByRole("group", { name: "Show by kind" }).getByRole("button", { name: /^Decision/u }).click();
  await expect(page.getByRole("group", { name: "Show by kind" }).getByRole("button", { name: /^Decision/u })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("searchbox", { name: "Search memory" }).fill("no such words");
  await expect(page.getByText("No entry matches")).toBeVisible();
  await page.getByRole("button", { name: /^Clear filters/u }).click();
  await expect(page.getByRole("searchbox", { name: "Search memory" })).toHaveValue("");

  // An entry far down the list opens by its address, with what is known of it.
  await page.goto(`${page.url().replace(/\/knowledge\/.*$/u, "")}/knowledge/memory/rule-149`);
  await expect(page.getByRole("heading", { level: 2, name: "Rule 149 about support" })).toBeVisible();
  await expect(page.getByText("The text of rule 149.")).toBeVisible();
});

test("Home of a workspace asks the workspace once, and every list that is windowed tells a screen reader its whole length @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write(Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`memory/rule-${String(index).padStart(3, "0")}.md`, entry(index)])));
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  const seen = record(page);
  seen.clear();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(seen.sent().filter((type) => type === "workspace.get:brief").length).toBeLessThanOrEqual(1);
  expect(seen.sent().filter((type) => type === "workspace.get")).toEqual([]);
  await page.goto(`${page.url().replace(/\/$/u, "")}/knowledge/memory`);
  const rows = page.getByRole("list", { name: "Memory" }).getByRole("link");
  await expect(rows.first()).toBeVisible();
  await expect(page.getByRole("list", { name: "Memory" }).locator("li[aria-setsize]").first()).toHaveAttribute("aria-setsize", /^\d+$/u);
});

test("Files reads a folder of 130 files a page at a time and finds a file by a part of its name @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write(Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`bulk/file-${String(index).padStart(3, "0")}.txt`, `text ${index}\n`])));
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  const seen = record(page);
  seen.clear();
  await page.goto(`${page.url().replace(/\/$/u, "")}/settings/files?folder=bulk`);
  const listing = page.getByRole("table", { name: "Files in this folder" });
  await expect(listing.getByRole("link", { name: /file-000\.txt/u })).toBeVisible();
  await expect(listing.getByRole("link")).toHaveCount(50);
  expect(seen.sent().filter((type) => type === "workspace.get")).toEqual([]);
  await page.getByRole("button", { name: "Show more" }).click();
  await expect(listing.getByRole("link")).toHaveCount(130);
  await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);
  // A part of a name finds a file in any folder, and a folder is opened from the tree without reading the files of the others.
  await page.getByRole("searchbox", { name: "Filter by name" }).fill("file-129");
  await expect(listing.getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("navigation", { name: "Workspace folder" }).getByText(/^bulk \(130\)$/u)).toBeVisible();
});

test("a list of more than eight skills is narrowed by typing @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const names = ["audit", "billing", "changelog", "deploy", "estimate", "forecast", "glossary", "handover", "invoice", "journal"];
  await workspace.write(Object.fromEntries(names.map((name) => [`skills/${name}-notes/SKILL.md`, `---\nname: ${name}-notes\ndescription: How to write the ${name} notes.\n---\n\n# ${name}\n\nWrite it down.\n`])));
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.goto(`${page.url().replace(/\/$/u, "")}/knowledge/skills`);
  const list = page.getByRole("list", { name: "Skills" });
  await expect(list.getByRole("link")).toHaveCount(10);
  await page.getByRole("searchbox", { name: "Filter this list" }).fill("invoice");
  await expect(list.getByRole("link")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Filter this list" }).fill("zebra");
  await expect(page.getByText("No file matches.")).toBeVisible();
});
