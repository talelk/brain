import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { joinPerson } from "./people";
import { expect, goTo, home, PASSWORD, signIn, starter, test, type Stack } from "./stack";

/**
 * The interaction layer (docs/architecture.md, "The interaction layer"): the chat library's components draw a run, and the library is a chunk
 * that comes when a run or the conversation is first shown, never before; with the chunk blocked a run is still readable as plain lines.
 */
const writer = 'description = "Writes."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.show"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const play = 'title = "Show"\n[[step]]\nid = "show"\nagent = "writer"\ngoal = "Show it.\\nFIXTURE @work usage 1000 500 20000\\nFIXTURE @work tool deploy.show {}\\nFIXTURE @work stream 80 Writing the report word by word for the reader.\\nFIXTURE @work sleep 60000\\nFIXTURE @work reply All **shown**."\n';
const shots = process.env.KIT_SHOTS ?? "test-results";

async function running(stack: Stack): Promise<{ goal: string; address: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "plays/show.toml": play,
    "tools/deploy.show/tool.toml": 'description = "Shows the deploy."\neffect = "read"\n',
    "tools/deploy.show/run.sh": '#!/bin/sh\ncat > /dev/null\nprintf \'{"shown": true}\'\n',
  });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "show", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).attempts.find((one) => one.kind === "work")?.state, { timeout: 30_000 }).toBe("running");
  return { goal, address: `${stack.url}/w/starter/tasks/${goal}` };
}
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((one) => one.impact === "serious" || one.impact === "critical").map((one) => one.id);

test("the library comes with the first conversation surface or run shown and not before, and a run is readable with its chunk blocked @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { address } = await running(stack);
  const library: string[] = [];
  page.on("response", (response) => { if (/\/assets\/.*\.js$/u.test(response.url())) void response.text().then((body) => { if (body.includes("TEXT_MESSAGE_CONTENT")) library.push(response.url()); }, () => undefined); });
  await signIn(page, stack);
  // Home asks for nothing while nobody writes, and for the library once there are words to say something of; what follows asks for nothing.
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);
  expect(library).toEqual([]);
  await page.getByRole("textbox").first().fill("Summarise the tickets of the week");
  await expect.poll(() => library.length, { timeout: 15_000 }).toBeGreaterThan(0);
  // One chunk serves every surface: moving on to the Inbox inside the app asks for nothing again.
  await goTo(page, "Inbox");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);
  expect(library.length).toBe(1);
  library.length = 0;
  // The frame and a page that draws no conversation never ask for it (Home with words in it, the steer box and the Inbox's decisions do, once drawn and idle).
  for (const path of ["/work", "/knowledge"]) {
    await page.goto(`${stack.url}/w/starter${path}`);
    await page.waitForLoadState("networkidle");
  }
  await page.waitForTimeout(500);
  expect(library).toEqual([]);

  // The first run that is shown asks for it, and the run is drawn by it.
  await page.goto(address);
  await expect(page.getByTestId("said").getByTestId("said-entry").filter({ hasText: "deploy.show" }).first()).toBeVisible();
  expect(library.length).toBeGreaterThan(0);
  await expect(page.getByTestId("said-light")).toHaveCount(0);

  // With the chunk blocked, the same run is read as plain lines: its words and its calls, with the heading and the cost where they were.
  await page.route(/\/assets\/entry-[^/]*\.js$/u, (route) => route.abort());
  await page.reload();
  const live = page.getByTestId("said");
  await expect(live.getByTestId("said-light")).toBeVisible();
  await expect(live.getByTestId("said-light")).toContainText("deploy.show");
  await expect(live.getByTestId("said-cost")).toContainText("so far");
  await expect(live.getByTestId("said-entry")).toHaveCount(0);
  await page.screenshot({ path: `${shots}/blocked-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
});

test("a run drawn by the library is a list of messages, calls and a message being written, accessible in both themes and in Arabic @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const { address } = await running(stack);
  await signIn(page, stack);
  await page.goto(address);
  const live = page.getByTestId("said");
  const entries = live.getByTestId("said-entry");
  await expect(entries.filter({ hasText: "deploy.show" }).first()).toBeVisible();
  // Each entry is one message of the library; a call is a card whose input and output open on a click.
  const kinds = await entries.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-kind")));
  expect(kinds).toContain("call");
  expect(kinds).toContain("said");
  const card = entries.filter({ hasText: "deploy.show" }).last();
  await card.getByText("deploy.show").click();
  await expect(card).toContainText("Shown");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: `${shots}/run-${scheme}-${test.info().project.name}.png`, fullPage: true });
    expect(await violations(page), scheme).toEqual([]);
  }
  await page.goto(`${address}?lang=ar`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("said").getByTestId("said-entry").first()).toBeVisible();
  await page.screenshot({ path: `${shots}/run-ar-${test.info().project.name}.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
  await page.goto(`${address}?lang=fr`);
  await expect(page.getByTestId("said").getByTestId("said-entry").first()).toBeVisible();
  await page.screenshot({ path: `${shots}/run-fr-${test.info().project.name}.png`, fullPage: true });
});

test("a goal that waits for a person is told in its conversation as a pause the library does not own: the decision is made with Brain's own form, and the pause goes when the goal does @phone", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const asker = 'description = "Asks."\nengine = ["pi"]\nnative = "none"\ntools = ["task.ask"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
  await workspace.write({
    "agents/asker/agent.toml": asker, "agents/asker/prompt.md": "You are the asker.\n",
    "plays/choose.toml": 'title = "Choose a region"\n[[step]]\nid = "work"\nagent = "asker"\ngoal = """Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen."""\n',
    "plays/ask.toml": 'title = "Ask about the work"\ndescription = "Answers a question."\n[inputs.question]\ntype = "string"\nrequired = true\n[inputs.about]\ntype = "string"\nrequired = false\n[[step]]\nid = "answer"\nagent = "asker"\ngoal = """Answer: {{question}}\nFIXTURE @work reply Fine."""\n',
  });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "choose", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(1);
  await signIn(page, stack);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const pause = page.getByTestId("goal-pause");
  await expect(pause).toBeVisible();
  await expect(pause).toContainText("This goal waits for you");
  await page.screenshot({ path: `${shots}/pause-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
  // It leads to the decision, on the summary of the goal, which is Brain's own form; the library resolves nothing.
  await pause.getByRole("button", { name: "Go to the decision" }).click();
  const decision = page.getByTestId("decision");
  // The cursor is given to the decision the pause names, never to a button of it: a press that follows is the person's own.
  await expect(decision).toBeFocused();
  await expect(decision).toHaveAttribute("data-task", /^t_/u);
  await decision.getByRole("textbox").focus();
  await decision.getByRole("textbox").fill("eu-west");
  await decision.getByRole("button", { name: "Send the answer" }).click();
  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect(page.getByTestId("conversation")).toBeVisible();
  await expect(pause).toHaveCount(0);
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state, { timeout: 45_000 }).toBe("done");
});

test("a person who may not decide is not told the goal waits for them, and the conversation with its chunk blocked says so and the goal's page goes on @phone", async ({ page, browser, stack }) => {
  test.setTimeout(180_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const asker = 'description = "Asks."\nengine = ["pi"]\nnative = "none"\ntools = ["task.ask"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
  await workspace.write({
    "agents/asker/agent.toml": asker, "agents/asker/prompt.md": "You are the asker.\n",
    "plays/choose.toml": 'title = "Choose a region"\n[[step]]\nid = "work"\nagent = "asker"\ngoal = """Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen."""\n',
  });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "choose", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(1);
  await joinPerson(stack, api, "vera@example.com", "Vera Viewer", { workspaces: [{ workspaceId: workspace.id, role: "viewer" }] });
  const context = await browser.newContext({ viewport: page.viewportSize() ?? { width: 1440, height: 900 } });
  const guest = await context.newPage();
  await guest.goto(stack.url);
  await guest.getByLabel("Email").fill("vera@example.com");
  await guest.getByLabel("Password").fill(PASSWORD);
  await guest.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(guest)).toBeVisible();
  await guest.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(guest.getByTestId("conversation")).toBeVisible();
  await expect(guest.getByTestId("goal-pause")).toHaveCount(0);
  await context.close();

  // With the chunk of the library blocked, the view says Brain cannot be reached and the rest of the page stands.
  await signIn(page, stack);
  await page.route(/\/assets\/entry-[^/]*\.js$/u, (route) => route.abort());
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByRole("alert").filter({ hasText: "Brain cannot be reached" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Conversation" })).toBeVisible();
  await expect(page.getByTestId("ask-form")).toBeVisible();
  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect(page.getByTestId("decision")).toBeVisible();
});
