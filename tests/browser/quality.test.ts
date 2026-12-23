import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, openWorkspace, signIn, starter, test, type Stack } from "./stack";

/** A person with one finished goal, so Home, Work and a goal have something on them. */
async function withFinishedGoal(stack: Stack): Promise<string> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "hello", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 30_000 }).toBe("done");
  return taskId;
}
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);

for (const scheme of ["light", "dark"] as const) {
  test(`Home, Work, the Inbox and a goal have no serious accessibility violation, ${scheme} @phone`, async ({ page, stack }) => {
    const taskId = await withFinishedGoal(stack);
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, stack);
    await expect(page.getByTestId("goal-card")).toHaveCount(1);
    expect(await violations(page), "Home").toEqual([]);
    for (const destination of ["Work", "Inbox", "Knowledge", "Settings"] as const) {
      await goTo(page, destination);
      await expect(page.getByRole("heading", { level: 1, name: destination })).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await violations(page), destination).toEqual([]);
    }
    await goTo(page, "Home");
    await openWorkspace(page, "Starter");
    await expect(page.getByTestId("goal-card")).toHaveCount(1);
    expect(await violations(page), "Home of the workspace").toEqual([]);
    await page.getByRole("link", { name: /Say hello/u }).first().click();
    await expect(page.getByRole("heading", { name: "Result" }).first()).toBeVisible();
    expect(await violations(page), "Task").toEqual([]);
    await page.goto(page.url().replace(/\/tasks\/.*/u, "/settings/team"));
    await expect(page.getByText("Agents never message each other")).toBeVisible();
    expect(await violations(page), "Team").toEqual([]);
    expect(taskId).toMatch(/^t_/u);
  });
}

test("in Arabic the page reads right to left and nothing runs off its edge", async ({ page, stack }) => {
  await withFinishedGoal(stack);
  await page.goto(`${stack.url}/?lang=ar`);
  await page.getByLabel("البريد الإلكتروني").fill("maya@example.com");
  await page.locator('input[type="password"]').fill("correct horse battery");
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole("heading", { level: 1, name: "ما الذي تريد إنجازه؟" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  // The sidebar starts on the right: it is to the right of the page.
  const bar = await page.getByRole("navigation").first().boundingBox();
  const main = await page.getByRole("main").boundingBox();
  expect(bar && main && bar.x > main.x).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByTestId("goal-card").getByRole("link", { name: /Say hello|قل مرحبا/u }).click();
  await expect(page.getByTestId("goal-status")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.getByRole("tab", { name: "الخطة" }).click();
  // The graphs are mirrored: the first step stands on the right of the one that waits for it, and the Team graph fits the page too.
  const nodes = page.getByRole("group", { name: "سجل هذا الهدف" }).getByRole("button");
  await expect(nodes.last()).toBeVisible();
  // The graph draws again as the goal's records arrive: the boxes are read until both stand, never from one that was replaced.
  await expect.poll(async () => { const first = await nodes.first().boundingBox(); const last = await nodes.last().boundingBox(); return first !== null && last !== null && first.x >= last.x; }).toBe(true);
  await page.goto(page.url().replace(/\/tasks\/.*/u, "/settings/team"));
  await expect(page.getByRole("link", { name: /^worker/u })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("offline, the app says so, sends nothing and keeps the goal being typed; a refusal is said plainly with its code under Details", async ({ page, context, stack }) => {
  const api = await stack.setUp();
  await (await starter(api)).connectModel();
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await expect(page.locator('[data-link="live"]')).toBeVisible();
  const goal = page.getByRole("textbox", { name: "Your goal" });
  await context.setOffline(true);
  await expect(page.getByTestId("offline-banner")).toContainText("Brain cannot be reached");
  await expect(page.locator('[data-link="offline"]')).toContainText("Offline");
  await goal.fill("Summarise the week");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
  await context.setOffline(false);
  await expect(page.getByTestId("offline-banner")).toHaveCount(0);
  await page.reload();
  await expect(goal).toHaveValue("Summarise the week");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeEnabled();

  await page.route("**/v1/query", (route) => (route.request().postData()?.includes('"tasks.list"') ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }) }) : route.continue()));
  await goTo(page, "Work");
  const refusal = page.getByRole("alert");
  await expect(refusal).toContainText("Brain hit an error of its own.");
  await expect(refusal.getByText("boom")).toBeHidden();
  await refusal.getByText("Details", { exact: true }).click();
  await expect(refusal.getByText("boom")).toBeVisible();
  await expect(refusal.getByText("INTERNAL")).toBeVisible();
  await page.unroute("**/v1/query");
  await refusal.getByRole("button", { name: "Try again" }).click();
  // A workspace with no goal shows one empty state, with one way on and no filter to reset.
  await expect(page.getByTestId("empty")).toHaveCount(1);
  await expect(page.getByTestId("empty").getByRole("link", { name: "New goal" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show every goal" })).toHaveCount(0);
});

test("the keyboard reaches the frame and the goals with a visible focus, and reduced motion stills the app", async ({ page, stack }) => {
  await withFinishedGoal(stack);
  await signIn(page, stack);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${stack.url}/work`);
  await expect(page.getByTestId("goal-row")).toHaveCount(1);
  const reached: string[] = [];
  for (let step = 0; step < 40 && !reached.some((name) => name.startsWith("Say hello")); step += 1) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement;
      const styles = [getComputedStyle(element), getComputedStyle(element, "::after"), ...(element.parentElement ? [getComputedStyle(element.parentElement)] : [])];
      return { name: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim() || element.tagName, shown: styles.slice(0, 2).some((style) => style.outlineStyle !== "none" && style.outlineWidth !== "0px") || styles.some((style) => style.boxShadow !== "none") };
    });
    expect(focus.shown, `focus on ${focus.name}`).toBe(true);
    reached.push(focus.name);
  }
  for (const name of ["Skip to the page", "Home", "Work", "Inbox", "Knowledge", "Settings", "Live", "Insights", "Queue", "Say hello"]) expect(reached.some((found) => found.startsWith(name)), name).toBe(true);
  expect(await page.locator(".chip").first().evaluate((node) => Number.parseFloat(getComputedStyle(node).transitionDuration))).toBeLessThan(0.001);
});

test("a page whose stream went silent, as after a sleep, opens another and reads everything again", async ({ page, stack }) => {
  const api = await stack.setUp();
  await starter(api);
  // The stream names what changed lately; after a longer sleep the page has only its own reading to go by.
  await page.route("**/v1/events*", (route) => route.continue({ url: `${stack.url}/v1/events` }));
  await page.clock.install();
  const asked: string[] = [];
  page.on("request", (request) => asked.push(request.url().includes("/v1/events") ? "stream" : /"type":"([^"]+)"/u.exec(request.postData() ?? "")?.[1] ?? ""));
  await signIn(page, stack);
  await page.waitForLoadState("networkidle");
  const before = asked.length;
  await page.clock.fastForward(60_000);
  await expect.poll(() => asked.slice(before).filter((one) => one === "stream").length).toBe(1);
  await expect.poll(() => asked.slice(asked.lastIndexOf("stream"))).toContain("overview");
});
