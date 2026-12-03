import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, openWorkspace, signIn, starter, test } from "./stack";

// Results as cards (docs/model.md, "Results as cards"): each kind a tool, a step or a deliverable can answer with, drawn as its card.
const writer = 'description = "Writes."\nengine = ["pi"]\nnative = "none"\ntools = ["show.metrics", "show.findings", "show.diff", "show.table", "show.plan", "show.facts"]\n[limits]\nturns = 20\ntokens = 20000\nspend_usd = 0\n';
const DIFF = String.raw`{"diff":"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-const old = 1;\n+const next = 2;\n","files":1}`;
const OUTPUTS: Record<string, string> = {
  "show.metrics": '{"open":4,"closed":12}',
  "show.findings": '{"findings":[{"severity":"low","message":"Naming is loose","file":"a.ts","line":3},{"severity":"high","message":"Token written to the log","details":"It is printed in clear."},{"severity":"critical","message":"<img src=x onerror=window.__pwned=1> مرحبا"}],"scanned":31}',
  "show.diff": DIFF,
  "show.table": '{"rows":[{"due_date":"Mon","owner":"Ada","hours":3},{"due_date":"Tue","owner":"Grace","hours":5}]}',
  "show.plan": '{"plan":[{"step":"Read the issue","status":"done"},{"step":"Write the fix","status":"in_progress"},{"step":"Open the pull request","status":"pending"}]}',
  "show.facts": '{"branch":"main","dirty":false,"note":"<b>bold</b>"}',
};
const tools: Record<string, string> = {};
for (const [name, out] of Object.entries(OUTPUTS)) {
  tools[`tools/${name}/tool.toml`] = `description = "Shows ${name}."\neffect = "read"\n${name === "show.metrics" ? '[outputs.open]\ntype = "integer"\ndescription = "Issues still open. Counted at noon."\n[outputs.closed]\ntype = "integer"\n' : ""}`;
  tools[`tools/${name}/run.sh`] = `#!/bin/sh\ncat > /dev/null\nprintf '%s' '${out}'\n`;
}
const manifest = '{"title":"Audit","kind":"findings","entry":"audit.json"}';
const audit = '[{"severity":"medium","message":"Slow query"},{"severity":"info","message":"Consider an index"}]';
const calls = Object.keys(OUTPUTS).map((name) => `FIXTURE @work tool ${name} {}`).join("\n");
const play = `title = "Show cards"\n[[step]]\nid = "show"\nagent = "writer"\noutputs = { healthy = { type = "boolean", required = true }, count = { type = "integer", required = true } }\ngoal = '''Show them.\n${calls}\nFIXTURE @work out manifest.json ${manifest}\nFIXTURE @work out audit.json ${audit}\nFIXTURE @work reply {"healthy": true, "count": 3}'''\n`;

/** For looking at: each card on its own, in each theme. */
const shoot = async (page: Page, lang: string): Promise<void> => {
  const dir = process.env["CARDS_SHOTS"];
  if (!dir) return;
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const cards = page.locator("[data-card]");
    for (let at = 0; at < await cards.count(); at += 1) await cards.nth(at).screenshot({ path: `${dir}/${lang}-${scheme}-${page.viewportSize()?.width}-${at}-${await cards.nth(at).getAttribute("data-card")}.png` });
  }
};
const axe = async (page: Page, where: string): Promise<void> => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const violations = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
    expect(violations.map((violation) => violation.id), `${where} ${scheme}`).toEqual([]);
  }
};
/** Opens a call of the record by its tool's name and returns the card it holds. */
const card = async (page: Page, tool: string, kind: string) => {
  const call = page.getByTestId("step-record").locator("details", { has: page.locator("summary code", { hasText: new RegExp(`^${tool.replace(".", "\\.")}$`, "u") }) }).first();
  if ((await call.getAttribute("open")) === null) await call.locator("summary").click();
  const shown = call.locator(`[data-card="${kind}"]`).first();
  await expect(shown).toBeVisible();
  return shown;
};

test("a tool's output, a step's answer and a deliverable are drawn as cards, in both themes, on a phone and in Arabic, and what an agent wrote is never markup @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "plays/show.toml": play, ...tools });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "show", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state, { timeout: 60_000 }).toBe("done");
  const step = (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).subtasks[0]?.id ?? "";

  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  const base = page.url().replace(/\/$/u, "");
  const address = `${base}/tasks/${goal}?link=${step}`;
  await page.goto(address);
  await page.getByTestId("step-record").waitFor();

  // Figures with the label the tool's description gives them.
  const metrics = await card(page, "show.metrics", "metrics");
  await expect(metrics).toContainText("Open");
  await expect(metrics).toContainText("4");
  await expect(metrics.locator("dt").first()).toHaveAttribute("title", "Issues still open.");
  // Findings: the most severe first, a count of each, the severity said in words, and text that looks like markup stays text.
  const findings = await card(page, "show.findings", "findings");
  await expect(findings.getByRole("listitem").filter({ hasText: "Critical" }).first()).toBeVisible();
  await expect(findings).toContainText("<img src=x onerror=window.__pwned=1>");
  await expect(findings.locator("[data-severity]").first()).toHaveAttribute("data-severity", "critical");
  await expect(findings.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  // A diff as a diff, a list of records as a table with real headings, a plan as steps, anything else as facts.
  await expect(await card(page, "show.diff", "diff")).toContainText("const next = 2;");
  const table = await card(page, "show.table", "table");
  await expect(table.getByRole("columnheader", { name: "Due date" })).toBeVisible();
  await expect(table.getByRole("cell", { name: "Grace" })).toBeVisible();
  const plan = await card(page, "show.plan", "steps");
  await expect(plan.locator("[data-state=done]")).toContainText("Read the issue");
  await expect(plan.locator("[data-state=done]")).toContainText("Done");
  await expect(plan.locator("[data-state=running]")).toContainText("In progress");
  const facts = await card(page, "show.facts", "facts");
  await expect(facts).toContainText("Branch");
  await expect(facts).toContainText("<b>bold</b>");
  await expect(facts.locator("b")).toHaveCount(0);
  // The raw text is one click away from a card and back.
  await metrics.locator("xpath=..").getByRole("button", { name: "Raw" }).click();
  await expect(page.getByTestId("step-record").getByText('"closed": 12').first()).toBeVisible();
  await page.getByTestId("step-record").getByRole("button", { name: "Formatted" }).first().click();

  // The step's answer is a card of its declared outputs, and its result is not written out a second time.
  const answer = page.getByTestId("step-answer");
  await expect(answer).toBeVisible();
  await expect(answer).toContainText("Healthy");
  await expect(answer).toContainText("Yes");
  await expect(answer).toContainText("Count");
  // The deliverable names its card in the manifest.
  const deliverable = page.getByRole("region", { name: "Deliverable" });
  await expect(deliverable.locator('[data-card="findings"]')).toContainText("Slow query");
  await expect(deliverable).toContainText("Consider an index");

  await axe(page, "english");
  await shoot(page, "en");

  // Arabic: the same cards in the right-to-left layout, in the language's words.
  await page.goto(`${address}&lang=ar`);
  await page.getByTestId("step-record").waitFor();
  await card(page, "show.findings", "findings").then(async (arabic) => { await expect(arabic).toContainText("حرجة"); });
  await card(page, "show.plan", "steps");
  await card(page, "show.metrics", "metrics");
  await expect(page.getByTestId("step-answer")).toContainText("نعم");
  await axe(page, "arabic");
  await shoot(page, "ar");
  // Nothing runs off the page.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
