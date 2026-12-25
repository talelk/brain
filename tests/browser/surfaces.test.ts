import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, home, onPhone, signIn, starter, test, type Stack } from "./stack";

/**
 * The surfaces that are conversations (docs/architecture.md, "The interaction layer"): the Home composer, the steer box, the decisions of the
 * Inbox and the preview of a set-up are drawn with the chat library's components once its chunk is there, and with the same Brain components
 * before and without it. A decision is taken only by a person's press, and what a person typed is never lost to the arrival of the chunk.
 */
const shots = process.env.SURFACE_SHOTS ?? "test-results";
const agent = (description: string, tools: string[]): string => `description = "${description}"\nengine = ["pi"]\nnative = "none"\ntools = ${JSON.stringify(tools)}\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n`;
const play = (title: string, who: string, goal: string): string => `title = "${title}"\n[[step]]\nid = "work"\nagent = "${who}"\ngoal = """${goal}"""\n`;
const ask = (script: string): string => 'title = "Ask about the work"\ndescription = "Answers a question."\n[inputs.question]\ntype = "string"\nrequired = true\n[inputs.about]\ntype = "string"\nrequired = false\n'
  + `[[step]]\nid = "answer"\nagent = "answerer"\ngoal = """Answer: {{question}}\n${script}"""\n`;
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

/** Holds the library's chunk until the test lets it go, to type in the time before it arrives. */
async function holdLibrary(page: Page): Promise<() => void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/assets\/entry-[^/]*\.js$/u, async (route) => { await gate; await route.continue(); });
  return release;
}

async function waiting(stack: Stack): Promise<{ api: Awaited<ReturnType<Stack["setUp"]>>; workspaceId: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/asker/agent.toml": agent("Asks.", ["task.ask"]), "agents/asker/prompt.md": "You are the asker.\n",
    "agents/answerer/agent.toml": agent("Answers.", []), "agents/answerer/prompt.md": "You are the answerer.\n",
    "plays/ask.toml": ask("FIXTURE @work stream 40 This decision chooses the region; each region is a different place to run it."),
    "plays/region.toml": play("Choose a region", "asker", 'Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen.'),
    "plays/region-two.toml": play("Choose another region", "asker", 'Choose.\nFIXTURE @work tool task.ask {"question": "And which one for the backups?"}\nFIXTURE @work reply Chosen.'),
  });
  let count = 0;
  for (const name of ["region", "region-two"]) {
    await api.command("task.create", { workspaceId: workspace.id, play: name, inputs: {} });
    count += 1;
    await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(count);
  }
  return { api, workspaceId: workspace.id };
}

test("a decision is an interrupt of a conversation: drawn by the library when it is there, never costing what was typed, explained on request, and taken only by a press @phone", async ({ page, stack }) => {
  test.setTimeout(240_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { api, workspaceId } = await waiting(stack);
  const release = await holdLibrary(page);
  await signIn(page, stack);
  await goTo(page, "Inbox");
  if (onPhone(page)) await page.getByTestId("inbox-list").getByRole("button").first().click();
  const detail = page.getByTestId("inbox-detail");
  const decided = detail.getByTestId("decided");
  // Before the chunk is there the decision is drawn by Brain's own page, whole, and a person may already answer.
  await expect(decided.locator("[data-surface]").first()).toHaveAttribute("data-surface", "light");
  await expect(detail.getByTestId("decision")).toContainText("Which region should it run in?");
  const answer = detail.getByLabel("Your answer");
  await answer.fill("eu-west");
  await answer.focus();
  release();
  await page.waitForTimeout(2500);
  // The chunk came while the box was held and had words in it: the box is the element it was, with its words and its keyboard.
  await expect(answer).toHaveValue("eu-west");
  await expect(answer).toBeFocused();
  await expect(decided.locator("[data-surface]").first()).toHaveAttribute("data-surface", "light");

  // The next decision is drawn by the library, which is there by now.
  await page.goto(`${stack.url}/w/starter/inbox`);
  if (onPhone(page)) await page.getByTestId("inbox-list").getByRole("button").first().click();
  await expect(decided.locator("[data-surface]").first()).toHaveAttribute("data-surface", "library");
  const form = detail.getByLabel("Your answer");
  await form.fill("eu-west");
  // Something changes underneath: the page reads its record again. What was typed stays.
  await api.command("task.create", { workspaceId, play: "region", inputs: {} });
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(3);
  await page.waitForTimeout(1500);
  await expect(form).toHaveValue("eu-west");
  expect(await violations(page)).toEqual([]);
  expect(await sideways(page)).toBe(false);
  await page.screenshot({ path: `${shots}/decision-${test.info().project.name}.png`, fullPage: true });

  // Asking Brain to explain adds a turn: a read-only question about the goal, answered below the decision as it is written.
  const explained = async (): Promise<number> => {
    let found = 0;
    for (const item of (await api.query("inbox", {})).items) if (item.task) found += (await api.query("tasks.list", { workspaceId, about: item.task.rootId, order: "newest", limit: 50 })).tasks.length;
    return found;
  };
  expect(await explained()).toBe(0);
  await detail.getByTestId("explain").click();
  const turn = detail.getByTestId("turn").first();
  await expect(turn.getByTestId("turn-question")).toContainText("Explain what I am being asked to decide here");
  await expect(turn.getByTestId("turn-text")).toContainText("each region is a different place to run it", { timeout: 90_000 });
  await expect(turn.getByRole("link", { name: "Open this answer as a goal" })).toBeVisible({ timeout: 60_000 });
  await expect(form).toHaveValue("eu-west");
  // A press asked once: the record changing underneath, or the surface being drawn again, never asks again.
  expect(await explained()).toBe(1);
  await api.command("task.create", { workspaceId, play: "region-two", inputs: {} });
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(4);
  await page.waitForTimeout(2500);
  expect(await explained()).toBe(1);
  await page.screenshot({ path: `${shots}/decision-explained-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.screenshot({ path: `${shots}/decision-explained-dark-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });

  // Nothing was decided by showing it, by the library or by Brain's answer: only the press decides.
  expect((await api.query("inbox", {})).total).toBe(4);
  await detail.getByRole("button", { name: "Send the answer" }).click();
  await expect(page.getByText("Answer sent").first()).toBeVisible();
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 30_000 }).toBe(3);
});

test("the steer box is a turn with a proposal in it, drawn by the library, and the press is what sends it @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/worker/agent.toml": agent("Works.", []), "agents/worker/prompt.md": "You are the worker.\n", "plays/slow.toml": play("Slow work", "worker", "Work.\nFIXTURE @work sleep 600000\nFIXTURE @work reply Done.") });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "slow", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 60_000 }).toBe("running");
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}`);
  await page.getByRole("button", { name: "Steer" }).click();
  const dialog = page.getByRole("dialog", { name: "Steer this goal" });
  const turns = dialog.getByTestId("steer-turns");
  await expect(turns).toHaveAttribute("data-surface", "library", { timeout: 20_000 });
  await expect(turns.getByTestId("steer-preview")).toBeVisible();
  await dialog.getByLabel("Your direction").fill("Use the shorter form.");
  await page.screenshot({ path: `${shots}/steer-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  // Nothing is sent until the press.
  expect((await api.query("task.get", { workspaceId: workspace.id, taskId })).notes.some((note) => note.direction === true)).toBe(false);
  await turns.getByRole("button", { name: "Send the direction" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).notes.some((note) => note.direction === true && note.text.includes("shorter form")), { timeout: 20_000 }).toBe(true);
  await api.command("task.stop", { workspaceId: workspace.id, taskId });
});

test("the steer box works before the library has come, and without it @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/worker/agent.toml": agent("Works.", []), "agents/worker/prompt.md": "You are the worker.\n", "plays/slow.toml": play("Slow work", "worker", "Work.\nFIXTURE @work sleep 600000\nFIXTURE @work reply Done.") });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "slow", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 60_000 }).toBe("running");
  await page.route(/\/assets\/entry-[^/]*\.js$/u, (route) => route.abort());
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}`);
  await page.getByRole("button", { name: "Steer" }).click();
  const dialog = page.getByRole("dialog", { name: "Steer this goal" });
  await dialog.getByLabel("Your direction").fill("Use the shorter form.");
  await expect(dialog.getByTestId("steer-turns")).toHaveAttribute("data-surface", "light");
  await page.screenshot({ path: `${shots}/steer-light-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await dialog.getByRole("button", { name: "Send the direction" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).notes.some((note) => note.direction === true), { timeout: 20_000 }).toBe(true);
  await api.command("task.stop", { workspaceId: workspace.id, taskId });
});

test("a question put on Home is answered in the same list, typed out, with the way to its goal, and a refresh draws it again @phone", async ({ page, stack }) => {
  test.setTimeout(240_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/answerer/agent.toml": agent("Answers.", []), "agents/answerer/prompt.md": "You are the answerer.\n",
    "plays/ask.toml": ask("FIXTURE @work stream 40 Nothing has gone wrong so far; the work is on schedule."),
    "plays/hello.toml": play("Say hello", "answerer", "Say hello.\nFIXTURE @work reply Hello."),
  });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "hello", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 60_000 }).toBe("done");
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter`);
  await expect(home(page)).toBeVisible();
  const box = page.getByRole("textbox", { name: "Your goal" });
  await box.fill("What did the hello goal do?");
  const card = page.getByTestId("understood");
  await expect(card).toHaveAttribute("data-mode", "ask");
  // The library comes with the first words and draws the card once more, the same; from then on nothing remakes it.
  await expect(page.getByTestId("composer-turns")).toHaveAttribute("data-surface", "library", { timeout: 20_000 });
  // A mode chosen with the keyboard keeps the keyboard and the reading's live region: the card is never remade by a keystroke or a choice.
  const reading = page.getByTestId("understood-reading");
  await reading.evaluate((node) => { (node as HTMLElement & { kept?: boolean }).kept = true; });
  await box.fill("What did the hello goal do now?");
  const choice = card.getByRole("radio", { name: "A goal" });
  await choice.focus();
  await page.keyboard.press("Space");
  await expect(choice).toBeFocused();
  await expect(card).toContainText("You chose this.");
  await card.getByRole("radio", { name: "A question" }).focus();
  await page.keyboard.press("Space");
  await box.fill("What did the hello goal do?");
  expect(await reading.evaluate((node) => (node as HTMLElement & { kept?: boolean }).kept === true)).toBe(true);
  // A document comes with the question, as it does with a question put to a goal.
  await page.getByTestId("attach-input").setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("The hello goal said hello.\n") }]);
  await expect(page.getByTestId("attached-item")).toHaveCount(1);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  // The answer is below the box, on Home.
  await expect(page).toHaveURL(/\/w\/starter\?ask=t_/u);
  const answer = page.getByTestId("home-answer");
  // The keyboard goes to the answer, and the answer says it is there when it is.
  await expect(answer).toBeFocused();
  await expect(answer.getByTestId("turn-question")).toContainText("What did the hello goal do?");
  await expect(answer.getByTestId("turn-documents")).toContainText("notes.txt");
  await expect(answer.getByTestId("turn-text")).toContainText("the work is on schedule", { timeout: 90_000 });
  await expect(answer.getByRole("link", { name: "Open this answer as a goal" })).toBeVisible({ timeout: 60_000 });
  await expect(box).toHaveValue("");
  expect(await violations(page)).toEqual([]);
  expect(await sideways(page)).toBe(false);
  await page.screenshot({ path: `${shots}/home-ask-${test.info().project.name}.png`, fullPage: true });
  await expect(answer.getByTestId("asked-ready")).toHaveText("Brain has answered.", { timeout: 60_000 });
  // A second question is answered below the box in place of the first.
  await box.fill("What did the hello goal cost?");
  await expect(card).toHaveAttribute("data-mode", "ask");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("home-answer").getByTestId("turn-question")).toContainText("What did the hello goal cost?", { timeout: 30_000 });
  await expect(page.getByTestId("home-answer").getByTestId("turn-question")).toHaveCount(1);
  // A refresh draws the same answer from Brain's record.
  await page.reload();
  await expect(page.getByTestId("home-answer").getByTestId("turn-text")).toContainText("the work is on schedule", { timeout: 60_000 });
  await page.getByTestId("home-answer").getByRole("link", { name: "Open this answer as a goal" }).click();
  await expect(page).toHaveURL(/\/w\/starter\/tasks\/t_/u);
});

test("the composer reads in the library's turn, and with the chunk blocked it reads the same @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter`);
  const box = page.getByRole("textbox", { name: "Your goal" });
  await box.fill("Write the release notes");
  await expect(page.getByTestId("composer-turns")).toHaveAttribute("data-surface", "library", { timeout: 20_000 });
  await expect(box).toHaveValue("Write the release notes");
  await page.screenshot({ path: `${shots}/composer-library-${test.info().project.name}.png` });
  await page.route(/\/assets\/entry-[^/]*\.js$/u, (route) => route.abort());
  await page.reload();
  await page.getByRole("textbox", { name: "Your goal" }).fill("Write the release notes");
  await expect(page.getByTestId("composer-turns")).toHaveAttribute("data-surface", "light");
  await expect(page.getByTestId("understood")).toContainText("A goal");
  await page.screenshot({ path: `${shots}/composer-light-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
});

for (const language of ["ar", "fr"] as const) {
  test(`in ${language === "ar" ? "Arabic" : "French"} a decision, the steer box and the composer read in the language, in the right direction, with nothing off the edge @phone`, async ({ page, stack }) => {
    test.setTimeout(180_000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { api, workspaceId } = await waiting(stack);
    await api.command("task.create", { workspaceId, play: "region", inputs: {} });
    await signIn(page, stack);
    await page.goto(`${stack.url}/w/starter/inbox?lang=${language}`);
    await expect(page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
    if (onPhone(page)) await page.getByTestId("inbox-list").getByRole("button").first().click();
    const decided = page.getByTestId("decided");
    await expect(decided.getByTestId("decision")).toBeVisible();
    await expect(decided.locator("[data-surface]").first()).toHaveAttribute("data-surface", /^(light|library)$/u);
    await page.waitForTimeout(1500);
    expect(await sideways(page)).toBe(false);
    expect(await violations(page)).toEqual([]);
    await page.screenshot({ path: `${shots}/decision-${language}-${test.info().project.name}.png`, fullPage: true });
    await page.goto(`${stack.url}/w/starter?lang=${language}`);
    const box = page.getByRole("textbox").first();
    await box.fill("Write the release notes");
    await expect(page.getByTestId("composer-turns")).toHaveAttribute("data-surface", "library", { timeout: 20_000 });
    expect(await sideways(page)).toBe(false);
    expect(await violations(page)).toEqual([]);
    await page.screenshot({ path: `${shots}/composer-${language}-${test.info().project.name}.png` });
  });
}
