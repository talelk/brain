import type { Page } from "@playwright/test";
import { seedAsks, seedSteps } from "../../scripts/bench/seed";
import { expect, onPhone, signIn, starter, test, type Stack } from "./stack";

/**
 * The page of a goal at a scale a person cannot read in one screen (docs/model.md, "The page of a goal"; docs/architecture.md section 10, "Long lists"):
 * sixty steps and eighty questions are reached, counted by where they stand, drawn a window at a time, and nothing that proves a step is hidden by it.
 */
const STEPS = 60;
const ASKED = 80;
const nodes = (page: Page): Promise<number> => page.evaluate(() => document.getElementsByTagName("*").length);

async function setUp(stack: Stack): Promise<{ goal: string; thread: string; slug: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const person = (await api.query("me", {})).user?.id ?? "";
  const who = { workspaceId: workspace.id, person, agent: "worker" };
  const goal = seedSteps(stack.governor.gov, who, STEPS);
  const thread = seedSteps(stack.governor.gov, who, 4);
  seedAsks(stack.governor.gov, who, thread, ASKED);
  return { goal, thread, slug: "starter" };
}

test("a goal of sixty steps is counted by where its steps stand, its finished steps are one closed group, and every view stays a few hundred elements @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { goal, slug } = await setUp(stack);
  const reads: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/v1/query") && (request.postData() ?? "").includes('"task.get"')) reads.push(request.postData() ?? ""); });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/${slug}/tasks/${goal}`);
  await expect(page.getByTestId("goal-status")).toBeVisible();

  // The steps are counted beside the tabs, and the bar of so many steps is one band with the same words.
  const counts = page.getByTestId("step-counts");
  await expect(counts).toContainText("waiting for a person");
  await expect(counts).toContainText("failed");
  await expect(counts).toContainText("checked");
  const bar = page.getByTestId("goal-bar");
  await expect(bar).toHaveAttribute("data-striped", "");
  await expect(bar).toHaveAttribute("aria-label", /checked/u);
  expect(await bar.evaluate((element) => element.children.length)).toBe(0);

  // What needs the person and what failed are listed; what is finished is one closed group, named by how it ended, and opened when asked for.
  const steps = page.getByTestId("goal-progress");
  await expect(steps.getByTestId("step").filter({ hasText: "Needs you" }).first()).toBeVisible();
  await expect(steps.getByTestId("step").filter({ hasText: "Failed" }).first()).toBeVisible();
  const finished = steps.getByTestId("steps-finished");
  await expect(finished).toContainText("checked");
  expect(await steps.getByTestId("step").filter({ hasText: "Checked" }).count()).toBe(0);
  await finished.click();
  await expect(steps.getByTestId("step").filter({ hasText: "Checked" }).first()).toBeVisible();
  expect(await steps.getByTestId("step").count()).toBeLessThan(40);
  expect(await nodes(page)).toBeLessThan(1800);

  // The evidence holds no tool call until a step's card is opened: then that step, and only it, is read whole.
  reads.length = 0;
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(page.getByTestId("step-evidence").first()).toBeVisible();
  expect(reads.filter((body) => !body.includes('"view":"summary"'))).toEqual([]);
  expect(await nodes(page)).toBeLessThan(1800);
  const card = page.locator('[data-testid="step-evidence"][data-state="failed"]').first();
  await expect(card).toBeVisible();
  // A step that failed says so, and why, before it is opened.
  await expect(card).toContainText("Failed");
  await card.locator("summary").first().click();
  await expect(card.getByText("6 tool calls")).toBeVisible();
  expect(new Set(reads.filter((body) => !body.includes('"view":"summary"')).map((body) => (JSON.parse(body) as { input: { taskId: string } }).input.taskId)).size).toBe(1);
  // The finished steps are a group of their own, each card still saying by whom it was checked.
  await page.getByTestId("steps-finished").click();
  const checked = page.locator('[data-testid="step-evidence"][data-state="verified"]').first();
  await expect(checked).toContainText("by checker");
  expect(await page.locator('[data-testid="step-evidence"]').count()).toBeLessThan(40);

  // Every step is reached from its card, in the sheet beside the page.
  await page.goto(`${stack.url}/w/${slug}/tasks/${goal}?view=evidence&link=${(await stack.governor.gov.db.prepare("SELECT id FROM tasks WHERE title=? ORDER BY created_at_ms DESC LIMIT 1").get(`Step 3 of ${STEPS}`) as { id: string }).id}`);
  await expect(page.getByRole("dialog")).toContainText(`Step 3 of ${STEPS}`);
  await page.keyboard.press("Escape");

  // The plan of more than eight steps is an outline first, the graph is one press away and draws only what is near the view, and back.
  await page.getByRole("tab", { name: "Plan" }).click();
  await expect(page.getByRole("button", { name: "Show as a graph" })).toBeVisible();
  expect(await page.locator(".gnode").count()).toBe(0);
  expect(await nodes(page)).toBeLessThan(1800);
  await page.getByRole("button", { name: "Show as a graph" }).click();
  await expect(page.locator(".gnode").first()).toBeVisible();
  expect(await page.locator(".gnode").count()).toBeLessThan(STEPS);
  expect(await nodes(page)).toBeLessThan(1800);
  await page.getByRole("button", { name: "Show as an outline" }).click();
  expect(await page.locator(".gnode").count()).toBe(0);

  // The timeline draws the rows near the screen, and its table is made when it is opened.
  await page.getByRole("tab", { name: "Timeline" }).click();
  await expect(page.getByTestId("timeline")).toBeVisible();
  if (!onPhone(page)) {
    expect(await page.locator(".tl-row").count()).toBeLessThan(STEPS);
    await expect(page.getByRole("table")).toHaveCount(0);
  }
  expect(await nodes(page)).toBeLessThan(1800);
});

test("a thread of eighty questions draws the newest twenty, shows earlier ones twenty at a time, moves its window and goes back to the newest @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { thread, slug } = await setUp(stack);
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/${slug}/tasks/${thread}`);
  const turns = page.getByTestId("turn");
  await expect(turns.first()).toBeVisible({ timeout: 30_000 });
  await expect(turns).toHaveCount(20);
  await expect(turns.last()).toContainText(`Question ${ASKED}:`);
  // Thirty were read, twenty are drawn: the ten held are said, then the rest of the thread is read.
  await expect(page.getByTestId("older")).toContainText("10 earlier questions are not shown");
  const earlier = page.getByTestId("older").getByRole("button", { name: "Show earlier questions" });
  await earlier.click();
  await expect(turns).toHaveCount(30);
  // The held ones are all drawn: the next press reads the rest of the thread and draws sixty.
  await earlier.click();
  await expect(turns).toHaveCount(60, { timeout: 15_000 });
  await expect(page.getByTestId("older")).toContainText("Earlier questions are not shown");
  // Past sixty the window moves back and says that later questions are not shown.
  await earlier.click();
  await expect(page.getByTestId("later")).toContainText("20 later questions are not shown");
  await expect(turns).toHaveCount(60);
  await expect(turns.last()).toContainText(`Question ${ASKED - 20}:`);
  expect(await nodes(page)).toBeLessThan(3500);
  await page.getByTestId("later").getByRole("button", { name: "Go to the newest" }).click();
  await expect(turns).toHaveCount(20);
  await expect(turns.last()).toContainText(`Question ${ASKED}:`);
  await expect(page.getByTestId("later")).toHaveCount(0);
});
