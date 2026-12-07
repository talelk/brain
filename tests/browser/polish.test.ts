import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, signIn, starter, test, type Stack } from "./stack";

/**
 * The design system's polish on the screens that use it (docs/architecture.md section 10, "Design system"): a row of a list takes its height from
 * the density the person chose and keeps it in this browser, a goal that needs the person is pulled forward and a done one recedes, a line cut by
 * an ellipsis says its words, a relative time says its date, and filters that leave nothing say how to clear them. `POLISH_SHOTS` names a folder:
 * the test then also keeps a screenshot of each screen in light and dark.
 */
const shots = process.env.POLISH_SHOTS;
const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
const agent = 'description = "Writes."\nengine = ["pi"]\nnative = "none"\ntools = ["task.ask"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const play = (title: string, goal: string): string => `title = "${title}"\n[[step]]\nid = "work"\nagent = "worker"\ngoal = """${goal}"""\n`;
const LONG = "Quarterly report for the northern region covering every department, every team and every subsidiary that reported anything at all this year";
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const keep = async (page: Page, name: string): Promise<void> => {
  if (shots) await page.screenshot({ path: `${shots}/${name}-${test.info().project.name}.png`, fullPage: true });
};

async function setUp(stack: Stack): Promise<void> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({
    "brain.toml": brain,
    "agents/worker/agent.toml": agent, "agents/worker/prompt.md": "You are the writer.\n",
    "plays/long-report.toml": play(LONG, "Write the report.\nFIXTURE @work reply Report written."),
    "plays/region.toml": play("Choose a region", 'Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen.'),
  });
  const done = (await api.command("task.create", { workspaceId: workspace.id, play: "long-report", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: done })).state, { timeout: 60_000 }).toBe("done");
  await api.command("task.create", { workspaceId: workspace.id, play: "region", inputs: {} });
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(1);
}

test("a list is as dense as the person chose, pulls forward what needs them, quiets what is done and explains what it cuts and what it filters away @phone", async ({ page, stack }) => {
  test.setTimeout(240_000);
  // Contrast is measured on what has arrived, not on a card that is fading in.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await setUp(stack);
  await signIn(page, stack);
  await page.goto(`${stack.url}/work`);
  const rows = page.getByTestId("goal-row");
  await expect(rows).toHaveCount(2);
  const waiting = rows.filter({ hasText: "Choose a region" });
  const finished = rows.filter({ hasText: "Quarterly report" });
  // What needs the person has an edge, and what is done has none and a grey title.
  await expect(waiting).toHaveAttribute("data-attn", "needs_you");
  await expect(finished).not.toHaveAttribute("data-attn", /.+/u);
  await expect(finished.getByRole("link")).toHaveClass(/text-ink-2/u);
  // A time says its date; a line cut by an ellipsis says its words once it is pointed at.
  await expect(finished.locator("time:visible").first()).toHaveAttribute("title", /\d/u);
  const title = finished.getByRole("link");
  await title.hover();
  await expect(title).toHaveAttribute("title", LONG);
  await title.focus();
  await keep(page, "work-comfortable");

  // Comfortable rows are 56 px high; compact ones take 40 and keep only what a row must say.
  const comfortable = (await finished.boundingBox())?.height ?? 0;
  expect(comfortable).toBeGreaterThanOrEqual(54);
  await page.goto(`${stack.url}/profile`);
  await page.getByRole("radio", { name: "Compact" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
  await page.goto(`${stack.url}/work`);
  await expect(rows).toHaveCount(2);
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
  const compact = (await finished.boundingBox())?.height ?? 0;
  expect(compact).toBeLessThan(comfortable);
  expect(compact).toBeLessThanOrEqual(42);
  // What the person must be told stays in a compact row: that it needs them.
  await expect(waiting).toContainText("Needs you");
  await expect(waiting).toHaveAttribute("data-attn", "needs_you");
  await keep(page, "work-compact");

  // Filters that leave nothing say how to clear them, and the count says how many are set.
  await page.getByRole("searchbox").fill("zzzz-nothing");
  await expect(page.getByTestId("empty")).toBeVisible();
  await page.getByRole("button", { name: /^Show every goal \(1\)$/u }).click();
  await expect(rows).toHaveCount(2);

  // Light and dark: nothing serious for axe.
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${stack.url}/work`);
    await expect(rows).toHaveCount(2);
    expect(await violations(page), `work ${scheme}`).toEqual([]);
    await keep(page, `work-${scheme}`);
    for (const page_ of ["work/queue", "knowledge"]) {
      await page.goto(`${stack.url}/${page_}`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      expect(await violations(page), `${page_} ${scheme}`).toEqual([]);
    }
    await page.goto(`${stack.url}/inbox`);
    await expect(page.getByTestId("empty")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(await violations(page), `inbox ${scheme}`).toEqual([]);
    await keep(page, `inbox-${scheme}`);
  }
  // Arabic reads from the right: the edge of a row, the density and the counts follow, and nothing runs off the page.
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${stack.url}/work?lang=ar`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(rows).toHaveCount(2);
  await keep(page, "work-ar");
  expect(await violations(page), "work ar").toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
  await page.goto(`${stack.url}/work?lang=fr`);
  await expect(rows).toHaveCount(2);
  await keep(page, "work-fr");
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
});
