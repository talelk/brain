import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { joinPerson } from "./people";
import { expect, home, PASSWORD, signIn, starter, test, type Stack } from "./stack";

/** The conversation of a goal (docs/model.md, "The conversation of a goal"): questions put to a goal, answered from its record, a direction proposed and never sent for the person. */
const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
const shots = process.env.CONVERSATION_SHOTS ?? "test-results";
const report = 'title = "Weekly report"\ndescription = "Writes the weekly report."\n[[step]]\nid = "write"\nagent = "worker"\ngoal = """Write the report.\nFIXTURE @work sleep 600000\nFIXTURE @work reply Report written."""\n';
/** An Ask Play of the workspace that reads the goal it is about and says what the script says (the fixture engine, no model). */
const ask = (script: string): string => 'title = "Ask about the work"\ndescription = "Answers a question."\n[inputs.question]\ntype = "string"\nrequired = true\n[inputs.about]\ntype = "string"\nrequired = false\n'
  + `[[step]]\nid = "answer"\nagent = "answerer"\ngoal = """Answer: {{question}}\nFIXTURE @work tool goal.get {"id": "{{about}}"}\n${script}"""\n`;
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const scheme = (page: Page, value: "light" | "dark"): Promise<void> => page.emulateMedia({ colorScheme: value, reducedMotion: "reduce" });
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

async function setUp(stack: Stack): Promise<{ api: Awaited<ReturnType<Stack["setUp"]>>; workspace: Awaited<ReturnType<typeof starter>>; goal: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({ "brain.toml": brain, "plays/weekly-report.toml": report, "plays/ask.toml": ask('FIXTURE @work stream 150 The report is being written; nothing has gone wrong so far.') });
  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "weekly-report", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state, { timeout: 60_000 }).toBe("running");
  return { api, workspace, goal };
}

test("a conversation is attached to a goal: it is asked, answered as it is written with what it read, proposes a direction that only the person sends, survives a refresh, and closing it stops nothing @phone", async ({ page, stack }) => {
  test.setTimeout(240_000);
  const { api, workspace, goal } = await setUp(stack);
  const phone = (page.viewportSize()?.width ?? 1440) < 640;
  const library: string[] = [];
  page.on("response", (response) => { if (/\/assets\/.*\.js$/u.test(response.url())) void response.text().then((body) => { if (body.includes("TEXT_MESSAGE_CONTENT")) library.push(response.url()); }, () => undefined); });
  await signIn(page, stack);
  // Home asks for the library once there are words to say something of, when the browser is idle; what follows is a page that asks for nothing.
  await page.getByRole("textbox").first().fill("Summarise the tickets of the week");
  await expect.poll(() => library.length, { timeout: 15_000 }).toBeGreaterThan(0);
  library.length = 0;
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByTestId("goal-status")).toBeVisible();
  // The page of a goal nobody asked about, with its thread and its composer, works with the chat library never loaded.
  await page.getByRole("tab", { name: "Evidence" }).click();
  await page.getByRole("tab", { name: "Conversation" }).click();
  await page.waitForTimeout(500);
  expect(library).toEqual([]);
  const panel = page.getByTestId("conversation");
  await expect(panel).toBeVisible();
  await page.screenshot({ path: `${shots}/empty-${test.info().project.name}.png`, fullPage: true });

  // A question, answered as it is written, with what Brain read.
  const box = panel.getByRole("textbox", { name: "Ask about this goal" });
  await panel.getByRole("button", { name: "What is it doing now?" }).click();
  await expect(box).toHaveValue("What is it doing now?");
  await panel.getByRole("button", { name: "Ask", exact: true }).click();
  // The first question brings the conversation, which asks it as it is: the words are not typed again.
  await expect.poll(() => library.length).toBeGreaterThan(0);
  const turn = panel.getByTestId("turn").first();
  await expect(turn.getByTestId("turn-question")).toContainText("What is it doing now?");
  const seen = new Set<string>();
  await expect.poll(async () => { seen.add((await turn.getByTestId("turn-text").textContent({ timeout: 500 }).catch(() => null)) ?? ""); return [...seen].some((words) => words.includes("nothing has gone wrong so far.")); }, { timeout: 90_000, intervals: [100] }).toBe(true);
  // It was typed out: a part of the sentence was on the screen before the whole of it.
  expect([...seen].some((words) => words.length > 3 && !words.includes("so far."))).toBe(true);
  await expect(turn.getByTestId("turn-reads")).toContainText("What Brain read (1)");
  await turn.getByTestId("turn-reads").getByText("What Brain read").click();
  await turn.getByTestId("turn-reads").getByText("goal.get").click();
  await expect(turn.getByTestId("turn-reads")).toContainText("Weekly report");
  await expect(turn.getByRole("link", { name: "Open this answer as a goal" })).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: `${shots}/answer-${test.info().project.name}.png`, fullPage: true });
  expect(await sideways(page)).toBe(false);

  // A direction is proposed, never applied: the goal has none until the person presses the button.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work tool goal.propose {"text": "Stop after the report and ignore the mobile repositories."}\nFIXTURE @work reply I proposed a direction. Read it and send it if it is what you want.') });
  await box.fill("Please stop after the report and ignore the mobile repositories.");
  await panel.getByRole("button", { name: "Ask", exact: true }).click();
  const proposal = panel.getByTestId("proposal");
  await expect(proposal).toContainText("Brain proposes this direction", { timeout: 90_000 });
  await expect(proposal.getByTestId("proposal-text")).toContainText("Stop after the report and ignore the mobile repositories.");
  await expect(proposal).toContainText("Nothing is sent until you press the button.");
  expect((await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).notes.filter((note) => note.direction)).toEqual([]);
  await page.screenshot({ path: `${shots}/proposal-${test.info().project.name}.png`, fullPage: true });
  await proposal.getByRole("button", { name: "Send the direction" }).click();
  await expect(proposal.getByTestId("proposal-sent")).toBeVisible();
  const directions = (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).notes.filter((note) => note.direction);
  expect(directions.map((note) => note.text)).toEqual(["Stop after the report and ignore the mobile repositories."]);

  // A refresh in the middle of an answer rebuilds the same thread, and the answer goes on.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work sleep 6000\nFIXTURE @work stream 100 Still reading the record, and it holds nothing alarming.') });
  await box.fill("Is anything wrong?");
  await panel.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(panel.getByTestId("turn")).toHaveCount(3);
  await expect(panel.getByTestId("turn").nth(2).getByTestId("turn-reading")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(3);
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(0)).toContainText("The report is being written");
  await expect(page.getByTestId("conversation").getByTestId("proposal")).toContainText("Stop after the report");
  await expect(page.getByTestId("conversation").getByTestId("proposal-sent")).toBeVisible();
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(2)).toContainText("holds nothing alarming.", { timeout: 90_000 });

  // The thread is the Ask goals of this goal, in order.
  const asked = (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, order: "oldest" })).tasks;
  expect(asked).toHaveLength(3);
  expect(asked.every((one) => one.play === "ask" && one.state === "done")).toBe(true);

  // Closing the conversation stops observing and nothing else: no goal is stopped, and the one asked about goes on.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work sleep 8000\nFIXTURE @work reply Done thinking.') });
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("One more thing?");
  await page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(4);
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(page.getByTestId("conversation")).toHaveCount(0);
  const tail = (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, order: "newest", limit: 1 })).tasks[0];
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: tail?.id ?? "" })).state, { timeout: 60_000 }).toBe("done");
  expect((await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state).toBe("running");
  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(4);
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(3)).toContainText("Done thinking.");

  // A document goes with a question: it is kept in Files, listed with the question and given to the goal that answers.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work reply The notes were given to this question.') });
  await page.getByTestId("conversation").getByTestId("attach-input").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Quarterly notes: the supplier moves on Friday.\n") });
  await expect(page.getByTestId("conversation").getByTestId("attached-item")).toContainText("notes.txt");
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("What do the notes change?");
  await page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(4).getByTestId("turn-documents")).toContainText("notes.txt", { timeout: 60_000 });
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(4)).toContainText("The notes were given to this question.", { timeout: 60_000 });
  const last = (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, order: "newest", limit: 1 })).tasks[0];
  expect((await api.query("task.get", { workspaceId: workspace.id, taskId: last?.id ?? "" })).documents.map((document) => document.name)).toEqual(["notes.txt"]);

  // A question that is stopped says so, and the goal it was about is untouched; a page that lost its connection says what it shows may be behind.
  await workspace.write({ "plays/ask.toml": ask("FIXTURE @work sleep 60000\nFIXTURE @work reply Too late.") });
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("Take your time.");
  await page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(6);
  const slow = (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, order: "newest", limit: 1 })).tasks[0]?.id ?? "";
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(5).getByTestId("turn-reading")).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.getByTestId("conversation-reconnecting")).toBeVisible();
  await page.screenshot({ path: `${shots}/reconnecting-${test.info().project.name}.png`, fullPage: true });
  await page.context().setOffline(false);
  await expect(page.getByTestId("conversation-reconnecting")).toHaveCount(0, { timeout: 30_000 });
  await api.command("task.stop", { workspaceId: workspace.id, taskId: slow });
  await expect(page.getByTestId("conversation").getByTestId("turn").nth(5)).toContainText("This question was stopped.", { timeout: 60_000 });
  expect((await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).state).toBe("running");
  await expect(page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true })).toBeDisabled();

  // An answer may offer a button that opens something of the goal: the library's client tool, answered by the press; nothing is opened by itself,
  // the press asks Brain for nothing, and the conversation goes on to the next question.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work tool goal.show {"action": "plan"}\nFIXTURE @work tool goal.show {"action": "step", "step": "t_not_a_step_of_this_goal"}\nFIXTURE @work reply The plan is one step; the button opens it.') });
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("Where is the plan?");
  await page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  const offered = page.getByTestId("conversation").getByTestId("turn").nth(6);
  await expect(offered).toContainText("The plan is one step; the button opens it.", { timeout: 60_000 });
  // Only the call Brain checked is offered; the one naming a step the goal does not have is not.
  await expect(offered.getByTestId("show-button")).toHaveCount(1);
  expect((await api.query("tasks.list", { workspaceId: workspace.id, about: goal })).tasks).toHaveLength(7);
  await offered.getByRole("button", { name: "Show the plan" }).click();
  await expect(page).toHaveURL(/view=plan/u);
  await expect(page.getByTestId("conversation")).toHaveCount(0);
  await page.getByRole("tab", { name: "Conversation" }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(7);
  // Pressing started nothing and left the box ready.
  expect((await api.query("tasks.list", { workspaceId: workspace.id, about: goal })).tasks).toHaveLength(7);
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("And the next question?");
  await expect(page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true })).toBeEnabled();
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("");

  // Beautiful in both themes and accessible, on a phone too.
  for (const value of ["light", "dark"] as const) {
    await scheme(page, value);
    expect(await violations(page), value).toEqual([]);
    await page.screenshot({ path: `${shots}/thread-${value}-${test.info().project.name}.png`, fullPage: true });
  }
  expect(await sideways(page)).toBe(false);
  if (phone) await page.getByTestId("ask-form").scrollIntoViewIfNeeded();
});

test("the conversation reads in French and in Arabic, a person who may only read sees the thread and cannot ask, and a viewer's attempt to ask is refused @phone", async ({ page, browser, stack }) => {
  test.setTimeout(180_000);
  const { api, workspace, goal } = await setUp(stack);
  await workspace.write({ "plays/ask.toml": ask(`FIXTURE @work reply ما زال التقرير قيد الكتابة، ولم يظهر أي خلل حتى الآن (Weekly report).\nFIXTURE @work tool goal.propose {"text": "توقف بعد التقرير وتجاهل مستودعات الجوال (mobile)."}`) });
  const first = (await api.command("task.create", { workspaceId: workspace.id, play: "ask", goal: "ما الذي يفعله الآن؟ (Weekly report)", title: "ما الذي يفعله الآن؟", inputs: { question: "ما الذي يفعله الآن؟ (Weekly report)", about: goal } })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: first })).state, { timeout: 60_000 }).toBe("done");
  await signIn(page, stack);
  await scheme(page, "light");
  await page.goto(`${stack.url}/w/starter/tasks/${goal}?lang=ar`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const panel = page.getByTestId("conversation");
  await expect(panel.getByTestId("turn")).toHaveCount(1);
  await expect(panel.getByTestId("proposal")).toContainText("يقترح Brain هذا التوجيه");
  await expect(panel.getByRole("button", { name: "أرسل التوجيه" })).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "اسأل عن هذا الهدف" })).toBeVisible();
  expect(await sideways(page)).toBe(false);
  await page.screenshot({ path: `${shots}/arabic-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
  await scheme(page, "dark");
  await page.screenshot({ path: `${shots}/arabic-dark-${test.info().project.name}.png`, fullPage: true });
  expect(await violations(page)).toEqual([]);
  await page.goto(`${stack.url}/w/starter/tasks/${goal}?lang=fr`);
  await expect(panel.getByTestId("proposal")).toContainText("Brain propose cette direction");
  await expect(panel.getByRole("button", { name: "Demander", exact: true })).toBeDisabled();
  await page.screenshot({ path: `${shots}/french-${test.info().project.name}.png`, fullPage: true });
  await page.goto(`${stack.url}/w/starter/tasks/${goal}?lang=en`);

  // A viewer reads the thread, may not ask, and may not send the direction; the API refuses what the page does not offer.
  await joinPerson(stack, api, "vera@example.com", "Vera Viewer", { workspaces: [{ workspaceId: workspace.id, role: "viewer" }] });
  const context = await browser.newContext({ viewport: page.viewportSize() ?? { width: 1440, height: 900 } });
  const guest = await context.newPage();
  await guest.goto(stack.url);
  await guest.getByLabel("Email").fill("vera@example.com");
  await guest.getByLabel("Password").fill(PASSWORD);
  await guest.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(guest)).toBeVisible();
  await guest.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const seen = guest.getByTestId("conversation");
  await expect(seen.getByTestId("turn")).toHaveCount(1);
  await expect(seen.getByTestId("ask-viewer")).toContainText("Only a member can ask a question.");
  await expect(seen.getByRole("textbox")).toHaveCount(0);
  await expect(seen.getByRole("button", { name: "Send the direction" })).toHaveCount(0);
  await expect(seen.getByTestId("proposal")).toContainText("Only a member can send a direction.");
  const refused = await guest.evaluate(async ({ workspaceId, about }) => {
    const response = await fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "task.create", idempotencyKey: crypto.randomUUID(), input: { workspaceId, play: "ask", goal: "Hello?", inputs: { question: "Hello?", about } } }) });
    return response.status;
  }, { workspaceId: workspace.id, about: goal });
  expect(refused).toBe(403);
  await context.close();
});

test("a thread is shared and honest: who asked is said, only the asker sends what a question proposed, a long word does not leave the screen, an answer does not change when it ends, earlier questions are asked for, and a failing question says it is trying again @phone", async ({ page, browser, stack }) => {
  test.setTimeout(300_000);
  const { api, workspace, goal } = await setUp(stack);
  const phone = (page.viewportSize()?.width ?? 1440) < 640;
  // Nothing the library announces on the page can be heard by another script.
  await page.addInitScript(() => { (window as unknown as { heard: number }).heard = 0; for (const name of ["tanstack-dispatch-event", "tanstack-devtools-global"]) window.addEventListener(name, () => { (window as unknown as { heard: number }).heard += 1; }); });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const panel = page.getByTestId("conversation");
  await expect(panel).toBeVisible();
  // The box says how to send with the keyboard.
  await expect(panel.getByTestId("ask-form")).toContainText("Ctrl+Enter asks.");

  // A long unbroken address stays inside the screen; an answer that wrote two messages keeps both when the goal is done, also after a refresh.
  await workspace.write({ "plays/ask.toml": ask("FIXTURE @work say First paragraph of the answer.\nFIXTURE @work stream 40 Third paragraph of the answer.") });
  const long = `Why does https://example.com/${"averylongaddresswithnobreaksatall".repeat(4)} matter?`;
  await panel.getByRole("textbox", { name: "Ask about this goal" }).fill(long);
  await panel.getByRole("textbox", { name: "Ask about this goal" }).press("Control+Enter");
  const turn = panel.getByTestId("turn").first();
  await expect(turn.getByRole("link", { name: "Open this answer as a goal" })).toBeVisible({ timeout: 90_000 });
  const edge = await turn.getByTestId("turn-question").evaluate((element) => element.getBoundingClientRect().right - document.documentElement.clientWidth);
  expect(edge).toBeLessThanOrEqual(1);
  await expect(turn.getByTestId("turn-text")).toContainText("First paragraph of the answer.");
  await expect(turn.getByTestId("turn-text")).toContainText("Third paragraph of the answer.");
  await expect(turn.getByTestId("turn-asker")).toHaveText("You");
  // Nothing the library announced was heard by a script of the page (read before any other page is opened, where the listener is made again).
  expect(await page.evaluate(() => (window as unknown as { heard: number }).heard)).toBe(0);
  // The target the library announces to is no place to listen: what is dispatched on it reaches nobody.
  expect(await page.evaluate(() => {
    const target = (globalThis as unknown as { __TANSTACK_EVENT_TARGET__?: EventTarget }).__TANSTACK_EVENT_TARGET__;
    let heard = 0;
    target?.addEventListener("tanstack-dispatch-event", () => { heard += 1; });
    target?.dispatchEvent(new Event("tanstack-dispatch-event"));
    return target === undefined ? -1 : heard;
  })).toBe(0);
  await page.reload();
  await expect(page.getByTestId("conversation").getByTestId("turn").first().getByTestId("turn-text")).toContainText("First paragraph of the answer.");
  await expect(page.getByTestId("conversation").getByTestId("turn").first().getByTestId("turn-text")).toContainText("Third paragraph of the answer.");

  // The question is a goal of its own and a list of work says so, with the goal it was put to.
  const questions = (await api.query("tasks.list", { workspaceId: workspace.id, about: goal })).tasks;
  expect(questions).toHaveLength(1);
  await page.goto(`${stack.url}/w/starter/work`);
  await expect(page.getByTestId("goal-row").filter({ hasText: "A question about" }).first()).toContainText("Weekly report");
  // A question is not itself asked about: its address does not open a conversation.
  await page.goto(`${stack.url}/w/starter/tasks/${questions[0]?.id ?? ""}`);
  await expect(page.getByTestId("goal-status")).toBeVisible();
  await expect(page.getByTestId("conversation")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Conversation" })).toHaveCount(0);

  // Another member asks in the same thread: the page that is open shows it, says who asked, and offers nobody else the direction it proposes.
  await workspace.write({ "plays/ask.toml": ask('FIXTURE @work tool goal.propose {"text": "Pause after this step."}\nFIXTURE @work reply Proposed.') });
  await joinPerson(stack, api, "mia@example.com", "Mia Member", { workspaces: [{ workspaceId: workspace.id, role: "member" }] });
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(1);
  const context = await browser.newContext({ viewport: page.viewportSize() ?? { width: 1440, height: 900 } });
  const guest = await context.newPage();
  await guest.goto(stack.url);
  await guest.getByLabel("Email").fill("mia@example.com");
  await guest.getByLabel("Password").fill(PASSWORD);
  await guest.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(guest)).toBeVisible();
  await guest.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await guest.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("Should it pause?");
  await guest.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  await expect(guest.getByTestId("conversation").getByTestId("proposal")).toContainText("Pause after this step.", { timeout: 90_000 });
  await expect(guest.getByTestId("conversation").getByTestId("turn").last().getByTestId("turn-asker")).toHaveText("You");
  const theirs = page.getByTestId("conversation").getByTestId("turn").nth(1);
  await expect(theirs.getByTestId("turn-asker")).toHaveText("Mia Member asked", { timeout: 60_000 });
  await expect(theirs.getByTestId("proposal")).toContainText("Pause after this step.", { timeout: 60_000 });
  await expect(theirs.getByTestId("proposal-theirs")).toContainText("Mia Member asked this question");
  await expect(theirs.getByRole("button", { name: "Send the direction" })).toHaveCount(0);
  await page.screenshot({ path: `${shots}/shared-${test.info().project.name}.png`, fullPage: true });
  await context.close();

  // A question that fails is not left looking like a silent wait: it says it is trying again, and it can be stopped.
  await workspace.write({ "plays/ask.toml": ask("FIXTURE @work fail The model could not be reached.") });
  await page.getByTestId("conversation").getByRole("textbox", { name: "Ask about this goal" }).fill("Will this fail?");
  await page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true }).click();
  const failing = page.getByTestId("conversation").getByTestId("turn").nth(2);
  // The failure is said as soon as it happens, while it is tried again and after it waits for a person, and the question can be stopped from there.
  await expect(failing.getByTestId("turn-retrying")).toContainText(/trying again|could not answer/u, { timeout: 120_000 });
  await failing.getByRole("button", { name: "Stop this question" }).click();
  await expect(failing).toContainText("This question was stopped.", { timeout: 60_000 });
  await expect(page.getByTestId("conversation").getByRole("button", { name: "Ask", exact: true })).toBeDisabled();

  // Earlier questions are asked for: thirty are read and twenty drawn, a button draws the ten held and then reads the rest.
  await workspace.write({ "plays/ask.toml": ask("FIXTURE @work reply Fine.") });
  for (let n = 1; n <= 30; n += 1) await api.command("task.create", { workspaceId: workspace.id, play: "ask", goal: `Earlier question ${n}?`, title: `Earlier question ${n}?`, inputs: { question: `Earlier question ${n}?`, about: goal } });
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(20, { timeout: 60_000 });
  await expect(page.getByTestId("older")).toContainText("10 earlier questions are not shown.");
  await expect(page.getByTestId("conversation").getByTestId("turn").first()).not.toContainText("Why does");
  await expect.poll(async () => (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, state: "running" })).tasks.length, { timeout: 120_000 }).toBe(0);
  await page.getByRole("button", { name: "Show earlier questions" }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(30);
  await expect(page.getByTestId("older")).toContainText("Earlier questions are not shown.");
  await page.getByRole("button", { name: "Show earlier questions" }).click();
  await expect(page.getByTestId("conversation").getByTestId("turn")).toHaveCount(33, { timeout: 60_000 });
  await expect(page.getByTestId("older")).toHaveCount(0);
  await expect(page.getByTestId("conversation").getByTestId("turn").first()).toContainText("Why does");
  expect(await sideways(page)).toBe(false);
  if (phone) await page.getByTestId("ask-form").scrollIntoViewIfNeeded();
  expect(await violations(page)).toEqual([]);
});

test("a thread slid back to older questions comes back to the newest when a question is asked, and the question and its answer are on screen @phone", async ({ page, stack }) => {
  test.setTimeout(420_000);
  const { api, workspace, goal } = await setUp(stack);
  const phone = (page.viewportSize()?.width ?? 1440) < 640;
  await workspace.write({ "plays/ask.toml": ask("FIXTURE @work reply Fine.") });
  const HELD = 70;
  for (let n = 1; n <= HELD; n += 1) await api.command("task.create", { workspaceId: workspace.id, play: "ask", goal: `Slid question ${n}?`, title: `Slid question ${n}?`, inputs: { question: `Slid question ${n}?`, about: goal } });
  await expect.poll(async () => (await api.query("tasks.list", { workspaceId: workspace.id, about: goal, state: "running" })).tasks.length, { timeout: 300_000 }).toBe(0);
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${goal}`);
  const panel = page.getByTestId("conversation");
  const turns = panel.getByTestId("turn");
  await expect(turns).toHaveCount(20, { timeout: 60_000 });
  // Earlier questions are asked for until the window is full (sixty) and slides: the newest are then not drawn.
  const more = page.getByRole("button", { name: "Show earlier questions" });
  const later = page.getByTestId("later");
  for (let click = 0; click < 4 && (await later.count()) === 0; click += 1) { await more.click(); await expect(more.or(later)).toBeEnabled({ timeout: 60_000 }); }
  await expect(later).toContainText("later questions are not shown.");
  await expect(turns.last()).not.toContainText(`Slid question ${HELD}?`);
  expect(await turns.count()).toBeLessThanOrEqual(60);
  // A question asked from there is seen: the window returns to the newest, with the new question and no gap.
  await panel.getByRole("textbox", { name: "Ask about this goal" }).fill("Asked from a slid window?");
  await panel.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(later).toHaveCount(0);
  await expect(turns.last()).toContainText("Asked from a slid window?", { timeout: 60_000 });
  await expect(turns.last().getByTestId("turn-text")).toContainText("Fine.", { timeout: 120_000 });
  await expect(turns.last()).toBeInViewport();
  expect(await turns.count()).toBe(20);
  expect(await sideways(page)).toBe(false);
  if (phone) await page.getByTestId("ask-form").scrollIntoViewIfNeeded();
  expect(await violations(page)).toEqual([]);
});
