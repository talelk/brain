import { expect, goTo, onPhone, signIn, starter, test } from "./stack";
import type { Page } from "@playwright/test";
import { seed } from "../../scripts/bench/seed";

/**
 * Work's Goals at a scale a person cannot read in one screen (docs/model.md, "Where things are in the app"; docs/architecture.md section 10,
 * "Long lists"): every goal is reached by scrolling, counted by state, grouped with what needs the person first, kept in the address, moved
 * through by the keyboard, and given back as it was when the person returns from a goal. Only what is on screen is drawn.
 */
const SIZE = 150;
const rowsIn = (page: Page) => page.getByTestId("goal-row");
const scroller = (page: Page, to: number | "end") => page.evaluate((target) => { const box = document.getElementById("app-shell-content") as HTMLElement; box.scrollTo(0, target === "end" ? box.scrollHeight : target); return box.scrollTop; }, to);
/** Scrolls to the end until every goal is read. */
async function readAll(page: Page): Promise<void> {
  await expect.poll(async () => { await scroller(page, "end"); return page.getByText(`${SIZE} goals`, { exact: true }).count(); }, { timeout: 30_000 }).toBeGreaterThan(0);
}
/** On a phone the group and the order are behind a button: opened when they are not in view. */
const options = async (page: Page): Promise<void> => { if (onPhone(page) && !(await page.getByLabel("Group by").isVisible())) await page.getByRole("button", { name: "Group and order" }).click(); };

test("a hundred and fifty goals are reached by scrolling, counted, grouped, kept in the address, moved through by the keyboard and given back by Back @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  const person = (await api.query("me", {})).user?.id ?? "";
  seed(stack.governor.gov, { workspaceId: workspace.id, person, agent: "worker", suspended: 20, approvals: 10, finished: 120, events: 1 });
  await signIn(page, stack);
  await page.goto(`${stack.url}/work`);

  // The first page is drawn, the number of goals and of each state is said, and what needs the person leads.
  await expect(rowsIn(page).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^All\s*150$/u })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Needs you\s*30$/u })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Done\s*120$/u })).toBeVisible();
  await expect(page.getByTestId("goal-group").first()).toContainText("Needs you");
  await expect(page.getByTestId("goal-group").first()).toContainText("30");
  await expect(page.getByText(`50 of ${SIZE} goals`, { exact: true })).toBeVisible();
  expect(await rowsIn(page).count()).toBeLessThan(40);

  // A goal that is stopped meanwhile leaves its group and its count, and the state it entered is counted, with no reload.
  const needing = (await api.query("tasks.list", { workspaceId: workspace.id, rootsOnly: true, state: "needs_you", limit: 1 })).tasks[0];
  await api.command("task.stop", { workspaceId: workspace.id, taskId: needing?.id ?? "" });
  await expect(page.getByRole("button", { name: /^Needs you\s*29$/u })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Stopped\s*1$/u })).toBeVisible();
  await expect(page.getByRole("button", { name: /^All\s*150$/u })).toBeVisible();

  // Every goal is reached by scrolling, with what is on screen and a few either side drawn and no more; the done ones come last.
  await readAll(page);
  expect(await rowsIn(page).count()).toBeLessThan(40);
  expect(await page.evaluate(() => document.getElementsByTagName("*").length)).toBeLessThan(900);
  await expect(rowsIn(page).last()).toContainText("finished");
  await scroller(page, 0);

  // J and K move from goal to goal, X selects one, and a row names its place among all of them.
  for (const key of ["j", "j", "j", "k"]) await page.keyboard.press(key);
  const second = rowsIn(page).nth(1);
  await expect(second.getByRole("link")).toBeFocused();
  await expect(second).toHaveAttribute("aria-posinset", "2");
  await expect(second).toHaveAttribute("aria-setsize", String(SIZE));
  await page.keyboard.press("x");
  await expect(page.getByRole("region", { name: "Selected goals" })).toContainText("1 selected");
  await expect(second.getByRole("checkbox")).toBeChecked();

  // A goal far down is opened, and Back gives the list as it was: the same place, the same goal selected.
  await scroller(page, 2600);
  await expect.poll(async () => Number(await rowsIn(page).first().getAttribute("aria-posinset"))).toBeGreaterThan(30);
  const middle = rowsIn(page).nth(10);
  const title = (await middle.getByRole("link").textContent()) ?? "";
  await middle.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const before = (await middle.boundingBox())?.y ?? 0;
  await middle.getByRole("link").click();
  await expect(page).toHaveURL(/\/tasks\/t_/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/work$/u);
  const again = rowsIn(page).filter({ hasText: title });
  await expect(again).toHaveCount(1);
  expect(Math.abs(((await again.boundingBox())?.y ?? -999) - before)).toBeLessThan(3);
  await expect(page.getByRole("region", { name: "Selected goals" })).toContainText("1 selected");
  await page.getByRole("button", { name: "Cancel" }).click();

  // A state, a group and an order are in the address, so a view is a link that survives a reload.
  await page.getByRole("button", { name: /^Done\s*120$/u }).click();
  await expect(page).toHaveURL(/state=done/u);
  await expect(page.getByText(`50 of 120 goals`, { exact: true })).toBeVisible();
  await expect(page.getByTestId("goal-group")).toHaveCount(0);
  await options(page);
  await page.getByLabel("Group by").selectOption("day");
  await expect(page).toHaveURL(/group=day/u);
  await expect(page.getByTestId("goal-group").first()).toHaveText("Today");
  await page.reload();
  await expect(page.getByRole("button", { name: /^Done\s*120$/u })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("goal-group").first()).toHaveText("Today");
  await options(page);
  await page.getByLabel("Group by").selectOption("play");
  await expect(page.getByTestId("goal-group").first()).toContainText("Goals typed in words");
  await options(page);
  await page.getByLabel("Group by").selectOption("agent");
  await expect(page.getByTestId("goal-group").first()).toContainText("worker");
  await options(page);
  await page.getByLabel("Group by").selectOption("play");
  await page.getByRole("button", { name: /^Only these/u }).first().click();
  await expect(page).toHaveURL(/play=(~|%7E)/u);
  await expect(page.getByRole("button", { name: /^Play: Goals typed in words/u })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters (2)" }).or(page.getByRole("button", { name: /^Play: Goals typed in words/u })).first().click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);

  // A list left by going back past it is not given back to a fresh visit of the same address: it starts at the top, with nothing selected.
  await page.goto(`${stack.url}/work`);
  await goTo(page, "Home");
  await goTo(page, "Work");
  await expect(rowsIn(page).first()).toBeVisible();
  await rowsIn(page).first().getByRole("checkbox").check();
  await readAll(page);
  await page.goBack();
  await expect(page).not.toHaveURL(/\/work/u);
  await goTo(page, "Work");
  await expect(rowsIn(page).first()).toHaveAttribute("aria-posinset", "1");
  expect(await scroller(page, 0)).toBe(0);
  await expect(page.getByRole("region", { name: "Selected goals" })).toHaveCount(0);
});
