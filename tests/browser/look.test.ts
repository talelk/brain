import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, home, onPhone, signIn, starter, test, type Stack } from "./stack";

/**
 * The look of Brain's conversation surfaces (docs/architecture.md, "The interaction layer", "The look of a conversation"): the page of a goal is
 * one thread of roles with its composer at the foot, Home puts the question and what Brain understood of it under a large composer, and a
 * decision of the Inbox is a card in a thread. `LOOK_SHOTS` names a folder: the test then also keeps a screenshot of each surface.
 */
const shots = process.env.LOOK_SHOTS;
const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
const agent = (description: string, tools: string[]): string => `description = "${description}"\nengine = ["pi"]\nnative = "none"\ntools = ${JSON.stringify(tools)}\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n`;
const play = (title: string, who: string, goal: string): string => `title = "${title}"\n[[step]]\nid = "work"\nagent = "${who}"\ngoal = """${goal}"""\n`;
const ask = (script: string): string => 'title = "Ask about the work"\ndescription = "Answers a question."\n[inputs.question]\ntype = "string"\nrequired = true\n[inputs.about]\ntype = "string"\nrequired = false\n'
  + `[[step]]\nid = "answer"\nagent = "answerer"\ngoal = """Answer: {{question}}\nFIXTURE @work tool goal.get {"id": "{{about}}"}\n${script}"""\n`;
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

async function setUp(stack: Stack): Promise<{ api: Awaited<ReturnType<Stack["setUp"]>>; workspaceId: string; goal: string; waiting: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({
    "brain.toml": brain,
    "agents/worker/agent.toml": agent("Writes.", ["task.ask"]), "agents/worker/prompt.md": "You are the writer.\n",
    "plays/weekly-report.toml": play("Weekly report", "worker", 'Write the report.\nFIXTURE @work stream 20 The report covers the week and nothing went wrong.\nFIXTURE @work reply Report written.'),
    "plays/region.toml": play("Choose a region", "worker", 'Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen.'),
    "plays/ask.toml": ask("FIXTURE @work stream 40 The report is finished; nothing is waiting on you."),
  });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "weekly-report", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state, { timeout: 60_000 }).toBe("done");
  const waiting = (await api.command("task.create", { workspaceId: workspace.id, play: "region", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(1);
  return { api, workspaceId: workspace.id, goal, waiting };
}

const keep = async (page: Page, name: string): Promise<void> => {
  if (shots) await page.screenshot({ path: `${shots}/${name}-${test.info().project.name}.png`, fullPage: true });
};
/** The chat library's code, recognised by what it holds, as the conversation test does. */
const watchLibrary = (page: Page): string[] => {
  const seen: string[] = [];
  page.on("response", (response) => { if (/\/assets\/.*\.js$/u.test(response.url())) void response.text().then((body) => { if (body.includes("TEXT_MESSAGE_CONTENT")) seen.push(response.url()); }, () => undefined); });
  return seen;
};
/** A native disclosure opens and closes with Enter and with Space, as a button does. */
async function keyboardToggles(summary: Locator): Promise<void> {
  const open = (): Promise<boolean> => summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open);
  await summary.focus();
  const first = await open();
  for (const key of ["Enter", "Enter", "Space", "Space"]) {
    const before = await open();
    await summary.press(key);
    await expect.poll(open, { message: `${key} toggles` }).toBe(!before);
  }
  expect(await open()).toBe(first);
}

test("the goal is a thread of roles with its composer at the foot: asked in the light composer, answered by the conversation that comes then, panels open with the keyboard @phone", async ({ page, stack }) => {
  test.setTimeout(300_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { goal } = await setUp(stack);
  const library = watchLibrary(page);
  await signIn(page, stack);
  // Home asks for the library once there are words to say something of.
  await page.getByRole("textbox").first().fill("Summarise the tickets of the week");
  await expect.poll(() => library.length, { timeout: 15_000 }).toBeGreaterThan(0);
  library.length = 0;
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByTestId("goal-status")).toBeVisible();
  // What came of it stands first; under it one ordered thread: the person's goal, Brain's reading and plan, its work.
  await expect(page.getByTestId("goal-result")).toBeVisible();
  const thread = page.getByTestId("goal-thread");
  await expect(thread).toBeVisible();
  const roles = await thread.locator("> li").evaluateAll((items) => items.map((item) => item.getAttribute("data-role")));
  expect(roles[0]).toBe("you");
  expect(roles).toEqual(expect.arrayContaining(["brain", "tool"]));
  await expect(page.getByTestId("goal-asked")).toContainText("Weekly report");
  // The proof, the cost and the limits are a side panel, not the column.
  await expect(page.getByTestId("goal-rail").getByTestId("proof")).toBeVisible();
  await expect(thread.getByTestId("proof")).toHaveCount(0);
  // The composer stands at the foot of the viewport, in the context of this goal, without scrolling to it.
  const form = page.getByTestId("ask-form");
  await expect(form.getByRole("textbox", { name: "Ask about this goal" })).toBeVisible();
  const view = page.viewportSize() ?? { width: 1440, height: 900 };
  const box = await form.boundingBox();
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(view.height);
  expect(await sideways(page)).toBe(false);
  await page.waitForTimeout(600);
  expect(library).toEqual([]);
  await keep(page, "goal");
  // The first question is typed here, and the conversation comes to answer it: nothing the person typed is typed again.
  await page.getByRole("button", { name: "What did it come to?" }).click();
  await expect(form.getByRole("textbox", { name: "Ask about this goal" })).toHaveValue("What did it come to?");
  await form.getByRole("button", { name: "Ask", exact: true }).click();
  const turn = page.getByTestId("conversation").getByTestId("turn").first();
  await expect(turn.getByTestId("turn-question")).toContainText("What did it come to?", { timeout: 30_000 });
  expect(library.length).toBeGreaterThan(0);
  await expect(turn.getByTestId("turn-text")).toContainText("nothing is waiting on you", { timeout: 60_000 });
  await expect(page.getByTestId("conversation").getByTestId("ask-form")).toContainText("Context: this goal");
  await keep(page, "goal-answered");
  // The answer's panels: what Brain read opens and closes with Enter and with Space, and so does a call inside it.
  await keyboardToggles(turn.getByTestId("turn-reads").locator("summary").first());
  await turn.getByTestId("turn-reads").locator("summary").first().press("Enter");
  await keyboardToggles(turn.getByTestId("turn-reads").locator(".tool-panel > summary").first());
  await keep(page, "goal-panel");
  expect(await sideways(page)).toBe(false);

  // Home: the question is put under a large composer, read as a question by Brain, and answered in the thread below it, typed out.
  await page.goto(stack.url);
  await expect(home(page)).toBeVisible();
  await page.getByRole("textbox").first().fill("What did the weekly report come to?");
  const understood = page.getByTestId("understood");
  await expect(understood).toBeVisible();
  await understood.getByRole("radio", { name: "A question" }).click();
  await keep(page, "home-typed");
  await page.getByRole("button", { name: "Ask", exact: true }).first().click();
  const answer = page.getByTestId("home-answer");
  await expect(answer.getByTestId("turn-question")).toContainText("What did the weekly report come to?");
  await expect(answer.getByTestId("turn-text")).toContainText("nothing is waiting on you", { timeout: 60_000 });
  expect(await sideways(page)).toBe(false);
  await keep(page, "home-answered");

  // The Inbox: the decision is a card in a thread, and asking Brain to explain adds a turn under it.
  await page.goto(`${stack.url}/inbox`);
  if (onPhone(page)) await page.getByTestId("inbox-list").getByRole("button").first().click();
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByTestId("decision")).toHaveCount(1);
  await expect(detail.locator('.thread > li[data-role="decision"]')).toHaveCount(1);
  await detail.getByRole("button", { name: "Ask Brain to explain" }).click();
  await expect(detail.getByTestId("turn-question")).toBeVisible({ timeout: 30_000 });
  await expect(detail.getByTestId("turn-text")).toContainText("nothing is waiting on you", { timeout: 60_000 });
  expect(await sideways(page)).toBe(false);
  await keep(page, "inbox-explained");

  // The width of a laptop: the thread keeps its column and the side panel its place.
  if (!onPhone(page)) {
    await page.setViewportSize({ width: 1180, height: 760 });
    for (const [name, path] of [["goal", `/w/starter/tasks/${goal}`], ["home", "/"], ["inbox", "/inbox"]] as const) {
      await page.goto(`${stack.url}${path}`);
      await page.waitForTimeout(800);
      expect(await sideways(page), `${name} at 1180`).toBe(false);
      await keep(page, `${name}-1180`);
    }
  }
});

test("the surfaces hold in dark, French and Arabic: no serious violation, nothing sideways, and the thread is mirrored @phone", async ({ page, stack }) => {
  test.setTimeout(400_000);
  const { goal, waiting } = await setUp(stack);
  await signIn(page, stack);
  const phone = onPhone(page);
  for (const [name, scheme, lang] of [["light-en", "light", "en"], ["dark-en", "dark", "en"], ["light-fr", "light", "fr"], ["light-ar", "light", "ar"], ["dark-ar", "dark", "ar"]] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const [screen, path] of [["goal", `/w/starter/tasks/${goal}?lang=${lang}`], ["waiting", `/w/starter/tasks/${waiting}?lang=${lang}`], ["inbox", `/inbox?lang=${lang}`], ["home", `/?lang=${lang}`]] as const) {
      await page.goto(`${stack.url}${path}`);
      await page.waitForTimeout(800);
      if (screen === "inbox" && phone) await page.getByTestId("inbox-list").getByRole("button").first().click();
      if (screen === "home") { await page.getByRole("textbox").first().fill(lang === "ar" ? "لخّص تذاكر الأسبوع" : "Summarise the tickets of the week"); await expect(page.getByTestId("understood")).toBeVisible(); }
      expect(await violations(page), `${name} ${screen}`).toEqual([]);
      expect(await sideways(page), `${name} ${screen} sideways`).toBe(false);
      if (screen === "goal") {
        // A person's own turn stands on the end side: the right in English and French, the left in Arabic.
        const mark = await page.getByTestId("goal-thread").locator('> li[data-role="you"] .turn-mark').boundingBox();
        const width = page.viewportSize()?.width ?? 1440;
        const middle = (mark?.x ?? 0) + (mark?.width ?? 0) / 2;
        expect(lang === "ar" ? middle < width / 2 : middle > width / 2, `${name} the person's mark at ${Math.round(middle)} of ${width}`).toBe(true);
      }
      await keep(page, `${screen}-${name}`);
    }
  }
});

test("every surface works with the chat library's chunk blocked @phone", async ({ page, stack }) => {
  test.setTimeout(300_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { goal } = await setUp(stack);
  await page.route(/\/assets\/entry-[^/]*\.js$/u, (route) => route.abort());
  await signIn(page, stack);
  // Home: the composer reads the words and the goal starts.
  await page.getByRole("textbox").first().fill("Summarise the tickets of the week");
  await expect(page.getByTestId("understood")).toContainText("goal");
  // The goal: the thread and its composer draw; a question that needs the conversation says so, and the words come back to the box.
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByTestId("goal-thread")).toBeVisible();
  // The page reloads once when its code is stale; here the chunk is blocked on purpose, so that reload is taken already.
  await page.evaluate(() => sessionStorage.setItem("brain.reloaded", "1"));
  const form = page.getByTestId("ask-form");
  await form.getByRole("textbox", { name: "Ask about this goal" }).fill("What did it cost?");
  await form.getByRole("button", { name: "Ask", exact: true }).click();
  const conversation = page.getByTestId("conversation");
  await expect(conversation.getByRole("alert")).toBeVisible();
  // The composer stays beside the error with the words that were typed, and asking for the chunk again while it is blocked changes nothing.
  const box = page.getByTestId("ask-form").getByRole("textbox", { name: "Ask about this goal" });
  await expect(box).toHaveValue("What did it cost?");
  await conversation.getByRole("button", { name: "Try again" }).click();
  await expect(conversation.getByRole("alert")).toBeVisible();
  await expect(box).toHaveValue("What did it cost?");
  // With the chunk back, "Try again" draws the conversation and takes the words as the question.
  await page.unroute(/\/assets\/entry-[^/]*\.js$/u);
  await conversation.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("turn-question")).toContainText("What did it cost?");
  await expect(page.getByTestId("ask-form").getByRole("textbox", { name: "Ask about this goal" })).toHaveValue("");
  await expect(page.getByTestId("turns")).toHaveAttribute("aria-live", "off");
  // The Inbox: the decision is drawn whole and may be answered.
  await page.goto(`${stack.url}/inbox`);
  if (onPhone(page)) await page.getByTestId("inbox-list").getByRole("button").first().click();
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByTestId("decision")).toBeVisible();
  await detail.getByRole("textbox").first().fill("eu-west");
  await expect(detail.getByRole("button", { name: "Send the answer" })).toBeEnabled();
});

test("a decision that waits leads the page, and the composer dock never covers the control that has the keyboard @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  const { waiting } = await setUp(stack);
  await signIn(page, stack);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${stack.url}/w/starter/tasks/${waiting}`);
  await expect(page.getByTestId("goal-needs")).toBeVisible();
  // It is what the person came for: before what was asked, the plan and the work.
  const order = await page.locator("[data-testid=goal-needs], [data-testid=goal-thread], [data-testid=goal-progress]").evaluateAll((parts) => parts.map((part) => part.getAttribute("data-testid")));
  expect(order.slice(0, 2)).toEqual(["goal-needs", "goal-thread"]);
  // The keyboard reaches the decision's last control above the composer.
  const last = page.getByTestId("goal-needs").getByRole("button").last();
  await last.focus();
  await expect(page.getByTestId("ask-form")).toBeVisible();
  const [control, dock] = await Promise.all([last.boundingBox(), page.locator(".composer-dock").boundingBox()]);
  expect((control?.y ?? 0) + (control?.height ?? 0), "the focused control ends above the dock").toBeLessThanOrEqual((dock?.y ?? 0) + 1);
});
