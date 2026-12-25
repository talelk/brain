import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, signIn, starter, test, type Stack } from "./stack";

/** The Home composer (docs/model.md, "The composer" and "Asking about work"): what Brain understood of the words, before anything starts. */
const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
const check = 'title = "Dependency check"\ndescription = "Looks up the dependencies and reports the known vulnerabilities."\n[[step]]\nid = "scan"\nagent = "worker"\ngoal = """Check the dependencies.\nFIXTURE @work reply The dependency check found two advisories."""\n'
  + '[translations.fr]\ntitle = "Vérification des dépendances"\ndescription = "Cherche les dépendances et signale les vulnérabilités connues."\n';
const shots = process.env.COMPOSER_SHOTS ?? "test-results";
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);

/** A workspace with a goal that found something, and an `ask` Play whose answerer reads the record and names the goal it read (the fixture engine, no model). */
async function withWork(stack: Stack): Promise<{ goalId: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({ "brain.toml": brain, "plays/dependency-check.toml": check });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "dependency-check", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 60_000 }).toBe("done");
  const ask = `title = "Ask about the work"\ndescription = "Answers a question about the work."\n[inputs.question]\ntype = "string"\nrequired = true\n[[step]]\nid = "answer"\nagent = "answerer"\n`
    + `goal = """Answer: {{question}}\nFIXTURE @work tool goal.list {"query": "dependency"}\nFIXTURE @work reply Two advisories were found by [the dependency check](/w/starter/tasks/${taskId}). A made-up link [here](/w/starter/settings) stays words."""\n`;
  await workspace.write({ "plays/ask.toml": ask });
  return { goalId: taskId };
}

test("the composer says what it understood: a question is answered by a goal that names the goals it read, a habit is a schedule, a request to change is a change @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { goalId } = await withWork(stack);
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter`);
  const box = page.getByRole("textbox", { name: "Your goal" });
  const card = page.getByTestId("understood");
  // Before there are words nothing was understood: only the choice stands there.
  await expect(page.getByRole("radio", { name: "A goal", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);

  // A question about work that exists: the card says so, what the button does, and that it costs; nothing starts until the button.
  await box.fill("What did the dependency check find?");
  await expect(card).toContainText("A question · A question about existing work.");
  await expect(card).toContainText("Starts a goal that only reads the record, and costs like any goal.");
  await expect(card).toHaveAttribute("data-mode", "ask");
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeEnabled();
  await page.screenshot({ path: `${shots}/composer-ask-${test.info().project.name}.png` });
  // The reading is the person's to change, in one click, and so is the choice back.
  await card.getByRole("radio", { name: "A goal" }).click();
  await expect(card).toContainText("You chose this.");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await card.getByRole("radio", { name: "A question" }).click();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  // The question is answered where it was put, below the box, by the goal that reads the record; the address names it, and the box is empty again.
  await expect(page).toHaveURL(/\/w\/starter\?ask=t_/u);
  const reply = page.getByTestId("home-answer");
  await expect(reply.getByTestId("turn-question")).toContainText("What did the dependency check find?");
  await expect(reply.getByTestId("turn-text")).toContainText("Two advisories were found by", { timeout: 60_000 });
  await expect(box).toHaveValue("");
  // In the list of turns an agent's links are words (label and address), never something to click; the goal that answered is one click away, and there the answer names the goal it read as a link inside the app, while an address that is not a goal's stays words.
  await expect(reply.getByTestId("turn-text")).toContainText(`the dependency check (/w/starter/tasks/${goalId})`);
  await expect(reply.getByRole("link", { name: "the dependency check" })).toHaveCount(0);
  await reply.getByRole("link", { name: "Open this answer as a goal" }).click();
  await expect(page).toHaveURL(/\/w\/starter\/tasks\/t_/u);
  await expect(page.getByTestId("goal-status")).toContainText(/Done/u, { timeout: 60_000 });
  const answer = page.getByRole("link", { name: "the dependency check" });
  await expect(answer).toHaveAttribute("href", `/w/starter/tasks/${goalId}`);
  await expect(page.getByRole("link", { name: "here" })).toHaveCount(0);
  await answer.click();
  await expect(page).toHaveURL(new RegExp(`/w/starter/tasks/${goalId}$`, "u"));
  await expect(page.getByText("The dependency check found two advisories.").locator("visible=true").first()).toBeVisible();

  // A habit that a Play of the workspace does is a schedule, filled in; the form opens, and nothing is saved.
  await page.goto(`${stack.url}/w/starter`);
  await box.fill("Run the dependency check every Monday at 9");
  await expect(card).toContainText("A schedule · It names a time: Every Monday at 09:00, UTC");
  await expect(card).toContainText("Opens the schedule. Nothing runs until you save it.");
  await page.screenshot({ path: `${shots}/composer-schedule-${test.info().project.name}.png` });
  await page.getByRole("button", { name: "Set the schedule" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Every Monday at 09:00, UTC");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  // A request to change how the workspace works is a change (an admin here), with its own button.
  await box.fill("Create a daily agent that checks our projects for vulnerable dependencies and sends a report");
  await expect(card).toContainText("Change how this workspace works · It asks to change how this workspace works.");
  await expect(page.getByRole("button", { name: "Propose the change" })).toBeVisible();
  await expect(card.getByRole("radio")).toHaveCount(3);

  // Words that fit nothing are a goal that is planned, and the card is never taller than it was.
  await box.fill("Fix the flaky login test");
  await expect(card).toContainText("A goal · No Play or schedule fits these words.");
  const heights = new Set<number>();
  for (const words of ["What failed this week?", "Fix the flaky login test", "Create a daily agent that checks our projects", "Run the dependency check every Monday at 9"]) {
    await box.fill(words);
    await expect(card).toBeVisible();
    heights.add(Math.round((await card.boundingBox())?.height ?? 0));
  }
  expect(heights.size, `the card's heights: ${[...heights].join(", ")}`).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

for (const scheme of ["light", "dark"] as const) {
  test(`the composer card has no serious accessibility violation and is announced politely, ${scheme}`, async ({ page, stack }) => {
    await withWork(stack);
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, stack);
    await page.goto(`${stack.url}/w/starter`);
    const box = page.getByRole("textbox", { name: "Your goal" });
    await box.fill("What did the dependency check find?");
    const card = page.getByRole("region", { name: "What Brain understood" });
    await expect(card).toBeVisible();
    // One status region holds the reading, and what was typed is never in it.
    const status = card.getByRole("status");
    await expect(status).toContainText("A question");
    await expect(status).not.toContainText("dependency check find");
    expect(await violations(page)).toEqual([]);
    await page.screenshot({ path: `${shots}/composer-${scheme}.png`, fullPage: false });
  });
}

test("in Arabic the card reads right to left, the same words give the same reading, and nothing runs off the edge", async ({ page, stack }) => {
  await withWork(stack);
  await page.goto(`${stack.url}/?lang=ar`);
  await page.getByLabel("البريد الإلكتروني").fill("maya@example.com");
  await page.locator('input[type="password"]').fill("correct horse battery");
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole("heading", { level: 1, name: "ما الذي تريد إنجازه؟" })).toBeVisible();
  await page.goto(`${stack.url}/w/starter?lang=ar`);
  const box = page.getByRole("textbox", { name: "هدفك" });
  await box.fill("ما الذي وجده فحص الاعتماديات؟");
  const card = page.getByTestId("understood");
  await expect(card).toHaveAttribute("data-mode", "ask");
  await expect(card).toContainText("سؤال");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await box.fill("What did the dependency check find?");
  await expect(card).toHaveAttribute("data-mode", "ask");
  await box.fill("Run the dependency check every Monday at 9");
  await expect(card).toHaveAttribute("data-mode", "schedule");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: `${shots}/composer-ar.png`, fullPage: false });
});

test("in French the card says the same, in French", async ({ page, stack }) => {
  await withWork(stack);
  await page.goto(`${stack.url}/?lang=fr`);
  await page.getByLabel("E-mail").fill("maya@example.com");
  await page.locator('input[type="password"]').fill("correct horse battery");
  await page.locator('button[type="submit"]').click();
  await expect(page.getByRole("heading", { level: 1, name: "Que voulez-vous accomplir ?" })).toBeVisible();
  await page.goto(`${stack.url}/w/starter?lang=fr`);
  const box = page.getByRole("textbox", { name: "Votre objectif" });
  await box.fill("Qu'est-ce qui a échoué cette semaine et pourquoi ?");
  const card = page.getByTestId("understood");
  await expect(card).toHaveAttribute("data-mode", "ask");
  await expect(card).toContainText("Une question · Une question sur du travail existant.");
  await box.fill("Lance la vérification des dépendances chaque lundi à 9h30");
  await expect(card).toHaveAttribute("data-mode", "schedule");
  await page.screenshot({ path: `${shots}/composer-fr.png` });
});
