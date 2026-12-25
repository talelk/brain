import type { Browser } from "@playwright/test";
import { linkArtifact, putArtifact } from "../../apps/governor/src/trust/artifacts";
import { expect, openWorkspace, signIn, starter, test, type Api, type Stack } from "./stack";

/** What came of a goal, first on its page and in the decision about it (docs/model.md, "The page of a goal" and "The Inbox"). */
const agent = (description: string): string => `description = "${description}"\nengine = ["pi"]\nnative = "none"\ntools = []\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n`;
const WRONG = "1. Page 2, table: the total of the north is 412, and its four quarters add up to 421.\\\\n2. Page 3: the forecast has no source.\\\\n3. The summary says growth of 12 %, the chart shows 9 %.";
const AFTER = "Page 3: say who gave the forecast before it goes out.";
const play = (rounds: number): string => `title = "Write a report"
[inputs.brief]
type = "string"
required = true
[[step]]
id = "report"
agent = "writer"
review_by = "reviewer"
max_rounds = ${rounds}
goal = '''{{brief}}
FIXTURE @work reply The report is ready: /out/report.docx, three pages, with the figures by region and what to decide.
FIXTURE @check #1 json {"pass": false, "score": 0.55, "findings": "${WRONG}"}
FIXTURE @check #2+ json {"pass": true, "score": 0.9, "findings": "${AFTER}"}'''
`;

/** Three pages of an invented report, as a renderer would picture them. */
async function pictures(browser: Browser): Promise<Uint8Array[]> {
  const page = await browser.newPage({ viewport: { width: 620, height: 877 } });
  const bars = [62, 81, 47, 90].map((height) => `<div style="flex:1;background:#0b5c73;height:${height}%"></div>`).join("");
  const lines = (count: number): string => Array.from({ length: count }, (_line, at) => `<div style="height:9px;margin:11px 0;border-radius:3px;background:#d5dce1;width:${at % 4 === 3 ? 58 : 100}%"></div>`).join("");
  const bodies = [`<h1>Sales by region, third quarter</h1><p>Orchard Foods, prepared for the sales meeting</p>${lines(16)}`, `<h2>What each region sold</h2><div style="display:flex;gap:22px;align-items:end;height:280px;margin:26px 0">${bars}</div>${lines(12)}`, `<h2>What to decide</h2>${lines(20)}`];
  const taken: Uint8Array[] = [];
  for (const body of bodies) {
    await page.setContent(`<body style="margin:0;padding:56px;font-family:sans-serif;color:#0f1f27;background:#fff">${body}</body>`);
    taken.push(await page.screenshot());
  }
  await page.close();
  return taken;
}

async function setUp(stack: Stack, rounds: number): Promise<{ api: Api; id: string; goal: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/writer/agent.toml": agent("Writes reports."),
    "agents/writer/prompt.md": "You are the writer.\n",
    "agents/reviewer/agent.toml": agent("Reviews reports."),
    "agents/reviewer/prompt.md": "You are the reviewer.\n",
    "plays/report.toml": play(rounds),
  });
  const { taskId } = await api.command("task.create", {
    workspaceId: workspace.id,
    play: "report",
    inputs: { brief: "Write the sales report of the third quarter for the meeting, in Word" },
  });
  return { api, id: workspace.id, goal: taskId };
}

/** Keeps the files of the last run of the goal's step, as the runner does. */
async function keepFiles(stack: Stack, api: Api, id: string, goal: string, pages: readonly Uint8Array[]): Promise<void> {
  const { gov } = stack.governor;
  const step = (await api.query("task.get", { workspaceId: id, taskId: goal })).subtasks[0]?.id ?? "";
  const attemptId = (await api.query("task.get", { workspaceId: id, taskId: step })).attempts.filter((attempt) => attempt.kind === "work").at(-1)?.id ?? "";
  const files: Array<readonly [string, Uint8Array]> = [["figures.json", new TextEncoder().encode('{"north": 421}')], ["figures.xlsx", new TextEncoder().encode("a workbook")], ["report.docx", new Uint8Array(48_000)], ...pages.map((bytes, at) => [`pages/report/page-${at + 1}.png`, bytes] as const)];
  for (const [name, bytes] of files)
    linkArtifact(
      gov.db,
      {
        digest: putArtifact(gov, bytes),
        workspaceId: id,
        taskId: step,
        attemptId,
        name,
        kind: "output",
        mediaType: name.endsWith(".png") ? "image/png" : "application/octet-stream",
      },
      Date.now(),
    );
}

test("a goal that ended opens on the file that was asked for, with its pages, and on the verdict of its last review @phone", async ({ page, stack, browser }) => {
  test.setTimeout(120_000);
  const { api, id, goal } = await setUp(stack, 2);
  await expect.poll(async () => (await api.query("task.get", { workspaceId: id, taskId: goal })).state, { timeout: 60_000 }).toBe("done");
  await keepFiles(stack, api, id, goal, await pictures(browser));

  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  // The goal is named by its own words; the Play is said beside it.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Write the sales report of the third quarter for the meeting, in Word");
  await expect(page.getByTestId("goal-status").or(page.getByText("Play: Write a report")).first()).toBeVisible();

  const result = page.getByTestId("goal-result");
  const files = result.getByTestId("asked-file");
  await expect(files.first()).toContainText("report.docx");
  const download = page.waitForEvent("download");
  await files.first().getByRole("link", { name: "Download report.docx" }).click();
  expect((await download).suggestedFilename()).toBe("report.docx");
  // The pictures of its pages, each shown large when it is pressed.
  await expect(files.first().getByRole("img")).toHaveCount(3);
  await files.first().getByRole("button", { name: "Page 2 of report.docx" }).click();
  await expect(files.first().getByRole("img", { name: "Page 2 of report.docx" })).toHaveCount(2);
  await files.first().getByRole("button", { name: "Page 2 of report.docx" }).click();
  // Data and pictures are working files, closed until they are asked for.
  await expect(result.getByText("4 working files")).toBeVisible();
  await expect(result.getByText("figures.json")).toHaveCount(0);

  // The last review is the verdict, with the round before it and what it still remarks.
  const verdict = result.getByTestId("verdict");
  await expect(verdict).toContainText("Passed");
  await expect(verdict).toContainText("score 90 of 100");
  await expect(verdict).toContainText("Round 1 · Sent back · score 55 of 100");
  await expect(verdict).toContainText("Before you send it");
  await expect(verdict).toContainText("say who gave the forecast");
  // A path of the agent's own room is the name of the file.
  await expect(result).toContainText("The report is ready: report.docx, three pages");
  // It stands before the thread of how it was done, and what was asked for is on the first screen.
  const [came, thread, first] = await Promise.all([result, page.getByTestId("goal-thread"), files.first().getByRole("link", { name: "Download report.docx" })].map((part) => part.boundingBox()));
  expect(came?.y ?? 0).toBeLessThan(thread?.y ?? 0);
  expect((first?.y ?? 9999) + (first?.height ?? 0)).toBeLessThan(page.viewportSize()?.height ?? 0);
  await page.screenshot({ path: `test-results/result-${test.info().project.name}.png` });
});

test("a result whose review did not pass is sent back with what the review found, from the top of the goal's page", async ({ page, stack, browser }) => {
  test.setTimeout(120_000);
  const { api, id, goal } = await setUp(stack, 1);
  const waiting = async () => (await api.query("task.get", { workspaceId: id, taskId: goal })).subtasks[0];
  await expect.poll(async () => (await waiting())?.needs?.kind, { timeout: 60_000 }).toBe("check");
  await keepFiles(stack, api, id, goal, await pictures(browser));

  await signIn(page, stack);
  // The Inbox names the item by the first thing the review found.
  await page.goto(`${stack.url}/inbox`);
  await expect(page.getByTestId("inbox-list").getByRole("listitem").first()).toContainText("the total of the north is 412");
  await page.screenshot({ path: "test-results/decision-inbox.png" });

  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const decision = page.getByTestId("goal-needs");
  await expect(decision).toContainText("Sent back");
  await expect(decision).toContainText("the forecast has no source");
  await expect(decision.getByRole("link", { name: "Download report.docx" })).toBeVisible();
  // Its files are said once.
  await expect(page.getByTestId("goal-deliverables")).toHaveCount(0);
  // The decision is what the person came for: it stands before what was asked and done.
  const [first, thread] = await Promise.all([decision, page.getByTestId("goal-thread")].map((part) => part.boundingBox()));
  expect(first?.y ?? 0).toBeLessThan(thread?.y ?? 0);
  await page.screenshot({ path: "test-results/decision.png" });

  // With nothing written, sending it back says what the review found.
  await expect(decision.getByRole("button").filter({ hasText: /^(?:Send back|Pass it)$/u })).toHaveText(["Send back", "Pass it"]);
  await decision.getByRole("button", { name: "Send back" }).click();
  await expect(page.getByTestId("goal-status")).toContainText("Done", { timeout: 60_000 });
  const step = (await waiting())?.id ?? "";
  const mine = (await api.query("task.get", { workspaceId: id, taskId: step })).checks.filter((check) => check.by.kind === "person");
  expect(mine.map((check) => [check.pass, check.findings.includes("the forecast has no source")])).toEqual([[false, true]]);
});
