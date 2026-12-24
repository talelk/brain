import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, home, navigation, openWorkspace, PASSWORD, signIn, starter, switcher, test } from "./stack";
import { joinPerson } from "./people";

const operator = 'description = "Restarts containers."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.restart"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const play = 'title = "Restart a container"\ndescription = "Restarts one container of the stack."\n[[step]]\nid = "restart"\nagent = "operator"\n'
  + 'goal = """Restart the web container.\nFIXTURE @work tool deploy.restart {"container": "web-1"}\nFIXTURE @work reply The tool answered: %last%"""\n';

test("Home, Work and the Inbox span several workspaces: five destinations, global goals and search, a call decided in the Inbox", async ({ page, stack }) => {
  const api = await stack.setUp();
  const first = await starter(api);
  await first.connectModel();
  // Two more workspaces, each with a call that waits for the person.
  const files = { "agents/operator/agent.toml": operator, "agents/operator/prompt.md": "You are the operator.\n", "tools/deploy.restart/tool.toml": restart, "tools/deploy.restart/run.sh": "#!/bin/sh\ncat\n", "plays/restart.toml": play };
  for (const name of ["Shop", "Billing"]) {
    const made = await api.command("workspace.create", { name, packs: ["base"] });
    const { content } = await api.query("file.read", { workspaceId: made.workspaceId, path: "brain.toml" });
    await api.command("file.write", { workspaceId: made.workspaceId, files: [{ path: "brain.toml", content: `${content}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n` }, ...Object.entries(files).map(([path, content2]) => ({ path, content: content2 }))] });
    await api.command("task.create", { workspaceId: made.workspaceId, play: "restart", inputs: {} });
  }
  await signIn(page, stack);

  // Five destinations, and Home asks what to accomplish, says what waits and shows each goal as a card with its one button.
  await expect(navigation(page).getByRole("link")).toHaveCount(5);
  for (const destination of ["Home", "Work", "Inbox", "Knowledge", "Settings"]) await expect(navigation(page).getByRole("link", { name: new RegExp(`^${destination}`, "u") })).toBeVisible();
  await expect(navigation(page).getByRole("link", { name: /^Inbox/u })).toContainText("Needs you: 2");
  await expect(page.getByTestId("needs-banner")).toContainText("2 decisions are waiting");
  const cards = page.getByTestId("goal-card");
  await expect(cards).toHaveCount(2);
  const billing = cards.filter({ hasText: "Billing" });
  await expect(billing).toContainText("Needs you");
  await expect(billing).toContainText("0 of 1 step checked");
  await expect(billing).toContainText("Approve a call: deploy.restart");
  await expect(billing.getByRole("link", { name: "Review the call" })).toBeVisible();
  // The switcher counts what waits in each workspace.
  const menu = await switcher(page);
  for (const name of ["Shop", "Billing"]) await expect(menu.getByRole("menuitem", { name: new RegExp(`^${name}`, "u") })).toContainText("Needs you: 1");
  await page.keyboard.press("Escape");

  // How each workspace stands, with today's spend against the caps and the last fourteen days, is in Insights.
  await page.goto(`${stack.url}/insights`);
  const standing = page.getByRole("table", { name: "Workspaces" });
  await expect(standing.getByRole("row", { name: /Billing/u })).toContainText("1");
  await expect(page.getByTestId("spend-today")).toContainText("Spend today");
  await expect(page.getByRole("group", { name: "The last 14 days" }).getByRole("group", { name: "Goals done per day" })).toBeVisible();

  // Work lists the goals of every workspace with their chains, filtered by words, and stops those selected.
  await goTo(page, "Work");
  const goals = page.getByTestId("goal-row");
  await expect(goals).toHaveCount(2);
  // The state of a goal fits its column however long its words are: it never runs over the title beside it.
  expect(await goals.evaluateAll((rows) => rows.filter((row) => { const cell = row.children[1] as HTMLElement; return cell.scrollWidth > cell.clientWidth + 1; }).length)).toBe(0);
  await expect(goals.filter({ hasText: "Shop" }).getByRole("img", { name: "0 of 1 step done, 0 checked" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search goals" }).fill("nothing like it");
  await expect(page.getByText("No goal matches")).toBeVisible();
  await page.getByRole("button", { name: "Show every goal" }).click();
  await expect(goals).toHaveCount(2);

  // Search finds goals of every workspace on the server, and offers the actions.
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Search" });
  await expect(palette.getByRole("option", { name: /^New goal in Shop/u })).toBeVisible();
  await expect(palette.getByRole("option", { name: "Open inbox" })).toBeVisible();
  await palette.getByRole("combobox").fill("one container of the stack");
  await expect(palette.getByRole("group", { name: "Goals" }).getByRole("option")).toHaveCount(2);
  await palette.getByRole("combobox").fill("inbox");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Inbox" })).toBeVisible();

  // One list for every workspace, each row naming its workspace and the action asked.
  const needs = page.getByTestId("inbox-list");
  await expect(needs.getByRole("listitem")).toHaveCount(2);
  await expect(needs.getByRole("listitem").filter({ hasText: "Shop" })).toContainText("Approve a call");
  await expect(needs.getByRole("listitem").filter({ hasText: "Billing" })).toContainText("deploy.restart");

  // Decide one beside the list: it shows exactly the call, and approving it moves on to the next.
  await needs.getByRole("button", { name: /Shop/u }).click();
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByText("web-1").first()).toBeVisible();
  await detail.getByRole("button", { name: "Approve this call" }).click();
  await expect(needs.getByRole("listitem")).toHaveCount(1);
  await expect(needs.getByRole("button", { name: /Billing/u })).toHaveAttribute("aria-current", "true");

  // Jump into the other one's goal, where the step that asks is open beside it.
  await detail.getByRole("link", { name: "Open the goal" }).click();
  await expect(page).toHaveURL(/\/w\/billing\/tasks\//u);
  await expect(page.getByRole("dialog").getByText("Approve a call").first()).toBeVisible();
  await page.keyboard.press("Escape");

  // Stop it from Work, now of Billing alone: selected, confirmed, and it is stopped.
  await goTo(page, "Work");
  await expect(page.getByTestId("goal-row")).toHaveCount(1);
  await page.getByRole("checkbox", { name: "Select Restart a container" }).first().click();
  await page.getByRole("button", { name: "Stop the selected goals" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop the selected goals" }).click();
  await expect(page.getByTestId("goal-row")).toContainText("Stopped");
});

test("what is typed while search is still coming goes into search, never into the field that had the focus", async ({ page, stack }) => {
  await starter(await stack.setUp()).then((workspace) => workspace.connectModel());
  let release = (): void => undefined;
  const held = new Promise<void>((done) => { release = done; });
  await page.route(/\/assets\/Palette-[^/]*\.js/u, async (route) => { await held; await route.continue(); });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  const goal = page.getByRole("textbox", { name: "Your goal" });
  await goal.focus();
  await page.keyboard.press("Control+k");
  await page.keyboard.type("health");
  const palette = page.getByRole("dialog", { name: "Search" });
  await expect(palette.getByRole("textbox", { name: "Search" })).toHaveValue("health");
  release();
  await expect(palette.getByRole("combobox")).toHaveValue("health");
  await expect(palette.getByRole("combobox")).toBeFocused();
  await expect(palette.getByRole("option", { name: /Health/u }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(goal).toHaveValue("");
});

const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const still = (page: Page): Promise<boolean> => page.evaluate(() => { const place = document.getElementById("app-shell-content"); return document.documentElement.scrollWidth <= document.documentElement.clientWidth && place !== null && place.scrollWidth <= place.clientWidth; });

const step = (id: string, goal: string): string => `[[step]]\nid = "${id}"\nagent = "worker"\ngoal = """${goal}"""\n`;
const plays = Object.fromEntries(["alpha", "bravo", "charlie", "delta", "echo"].map((name) => [`plays/${name}.toml`, `title = "${name[0]?.toUpperCase()}${name.slice(1)} review"\ndescription = "Reads the ${name} change."\n[inputs.change]\ntype = "string"\ndescription = "The change to read"\nrequired = true\n${step("read", "Read {{change}}.\nFIXTURE @work reply Read it.")}`]));

test.describe("on a Brain that keeps repositories", () => {
  // Nothing answers at the address: the goal started here has no project, so nothing is asked of the store.
  test.use({ storeUrl: "http://127.0.0.1:9" });

  test("Home starts a goal: the workspace and its projects, four Plays and all of them, then the goal as a card with what is checked @phone", async ({ page, stack }) => {
    const api = await stack.setUp();
    const workspace = await starter(api);
    await workspace.connectModel();
    const { content } = await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" });
    await workspace.write({ ...plays, "brain.toml": `${content}\n[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\n[[project]]\nname = "docs"\nrepo = "https://example.com/docs.git"\naccess = "read"\n` });
    await signIn(page, stack);

    // The goal box, where it starts and what its projects allow; a model nothing answers at is the one warning.
    await expect(page.getByRole("textbox", { name: "Your goal" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "In" })).toHaveValue(workspace.id);
    await expect(page.getByTestId("home-chips")).toContainText("shopcan open pull requests");
    await expect(page.getByTestId("home-chips")).toContainText("docsread only");
    await expect(page.getByTestId("home-warning")).toContainText("The model main (fixture-model) is not answering.");
    await expect(page.getByTestId("home-warning")).toContainText("The model server did not answer.");
    // It leads to where the model is changed, opened at that group.
    await page.getByTestId("home-warning").getByRole("link", { name: "Change the model" }).click();
    await expect(page).toHaveURL(/\/w\/starter\/settings\/general\?open=models$/u);
    await expect(page.getByRole("textbox", { name: "Address" })).toBeVisible();
    await page.goBack();
    // Only runners and the record lead to Health.
    await expect(page.getByTestId("home-warning").getByRole("link", { name: "Open Health" })).toHaveCount(0);
    // The chips only say what the files say; this Brain keeps no repositories, so the goal started below has none.
    await workspace.write({ "brain.toml": content });
    await expect(page.getByTestId("home-chips")).not.toContainText("shop");
    // Before the first goal, the sample goal is offered under the box.
    await expect(page.getByTestId("sample-goal")).toContainText("The model main (fixture-model) is set up but not answering.");

    // Four suggestions at most, and every Play behind one button, searched by name.
    const suggested = page.getByTestId("suggested");
    await expect(suggested.getByRole("listitem")).toHaveCount(4);
    await suggested.getByRole("button", { name: "All Plays" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("searchbox", { name: "Search Plays" }).fill("echo");
    await expect(sheet.getByRole("listitem")).toHaveCount(1);
    await sheet.getByRole("button", { name: /Echo review/u }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByTestId("chosen-play")).toContainText("Echo review");
    await expect(page).toHaveURL(/play=echo/u);
    await page.getByRole("textbox", { name: "change" }).fill("the release notes");
    expect(await still(page)).toBe(true);
    expect(await violations(page)).toEqual([]);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: /^Echo review/u })).toBeVisible();
    // The thread opens with the words the person gave the Play, not with the Play's own.
    await expect(page.getByTestId("goal-asked")).toHaveText("the release notes");

    // Back on Home the goal is a card that says how much of it is checked, what it cost and what came of it; the Play just started leads.
    await goTo(page, "Home");
    const card = page.getByTestId("goal-card").filter({ hasText: "Echo review" });
    await expect(card).toContainText("1 of 1 step checked");
    await expect(card).toContainText("Checked");
    await expect(card).toContainText("Read it.");
    // Work on a model with no price says so, never that it cost nothing.
    await expect(card).toContainText("not priced");
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(page.getByTestId("sample-goal")).toHaveCount(0);
    await expect(suggested.getByRole("listitem").first()).toContainText("Echo review");
    await expect(page.getByRole("link", { name: "See all work" })).toHaveAttribute("href", "/w/starter/work");
    expect(await still(page)).toBe(true);
    expect(await violations(page)).toEqual([]);
  });
});

for (const scheme of ["light", "dark"] as const) {
  test(`Home of a workspace has no serious accessibility violation, ${scheme}, and a viewer sees no control of a member @phone`, async ({ page, browser, stack }) => {
    const api = await stack.setUp();
    const workspace = await starter(api);
    await workspace.connectModel();
    const viewer = await joinPerson(stack, api, "vera@example.com", "Vera Olsen", { workspaces: [{ workspaceId: workspace.id, role: "viewer" }] });
    expect(viewer).not.toBe("");
    await api.command("task.create", { workspaceId: workspace.id, play: "hello", inputs: {} });
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, stack);
    await openWorkspace(page, "Starter");
    await expect(page.getByTestId("goal-card")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Share" })).toBeVisible();
    expect(await violations(page)).toEqual([]);

    const context = await browser.newContext({ viewport: page.viewportSize() ?? { width: 1440, height: 900 }, colorScheme: scheme });
    const guest = await context.newPage();
    await guest.goto(stack.url);
    await guest.getByLabel("Email").fill("vera@example.com");
    await guest.getByLabel("Password").fill(PASSWORD);
    await guest.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(home(guest)).toBeVisible();
    await expect(guest.getByTestId("goal-card")).toHaveCount(1);
    await expect(guest.getByTestId("home-viewer")).toBeVisible();
    await expect(guest.getByRole("textbox", { name: "Your goal" })).toHaveCount(0);
    for (const name of ["Share", "New workspace", "Start", "Connect the model", "All Plays"]) await expect(guest.getByRole("button", { name, exact: true })).toHaveCount(0);
    expect(await violations(guest)).toEqual([]);
    await context.close();
  });
}

test("Home says what stops work, offers a Play for a goal typed again and again and a schedule for a weekly habit, and a Play that already does what is typed", async ({ page, stack }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  const brain = 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n';
  await workspace.write({
    "brain.toml": `${brain}[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\ncredential = "secret:shop-token"\n`,
    "plays/tidy.toml": 'title = "Tidy the backlog"\ndescription = "Sorts the open issues of the backlog."\n[[step]]\nid = "do"\nagent = "worker"\ngoal = "Tidy the backlog."\n',
  });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter`);

  // What stops work stands above the box, with the way to put it right; the secret is named to an admin.
  const warning = page.getByTestId("home-warning");
  await expect(warning).toContainText("3 things stop work");
  // This Brain keeps no repositories, so no work on a project can run, and it says so.
  await expect(warning).toContainText("This Brain has no git store, so work on a project cannot run.");
  await expect(warning).toContainText("The model main (fixture-model) is not answering.");
  await expect(warning).toContainText("The project shop needs the secret shop-token, which is not set.");
  await warning.getByRole("link", { name: /^Fix: The project shop/u }).click();
  await expect(page).toHaveURL(/\/w\/starter\/settings\/people$/u);
  await api.command("secret.set", { workspaceId: workspace.id, name: "shop-token", value: "t-123456" });

  // Settings, Health leads with the same report.
  await page.goto(`${stack.url}/w/starter/settings/health`);
  const report = page.getByTestId("readiness");
  await expect(report.getByRole("heading")).toContainText("2 things stop work");
  await expect(report).toContainText("The model main (fixture-model) is not answering.");
  await expect(report).toContainText("No daily spend cap.");
  expect(await violations(page)).toEqual([]);
  await workspace.write({ "brain.toml": brain });

  // The same goal three times: one card offers a Play, whose form opens filled in; saved, the card is gone.
  for (let week = 1; week <= 3; week += 1) {
    const { taskId } = await api.command("task.create", { workspaceId: workspace.id, goal: `Summarise the customer tickets of week ${week} and list the urgent ones` });
    await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 60_000 }).toBe("done");
  }
  // The suggestions are found anew once the files change.
  await workspace.write({ "docs/notes.md": "# Notes\n" });
  // The card reads the brief of its workspace through the page's own read: one `workspace.get` of the brief at Home, not two.
  const briefs: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/v1/query") && /"type":"workspace.get"/u.test(request.postData() ?? "") && /"view":"brief"/u.test(request.postData() ?? "")) briefs.push(request.postData() ?? ""); });
  await page.goto(`${stack.url}/w/starter`);
  const card = page.getByTestId("suggestion");
  await expect(card).toContainText("You have asked for this 3 times");
  await page.waitForTimeout(500);
  expect(briefs.length).toBe(1);
  await expect(card).toHaveCount(1);

  // While a goal is typed, the card says what Brain understood: a Play that already does it, started from the card, or taken for a goal in one click.
  await page.getByRole("textbox", { name: "Your goal" }).fill("Please tidy the backlog");
  const understood = page.getByTestId("understood");
  await expect(understood).toContainText(/A Play · Your words match the Play .*Tidy the backlog/u);
  await expect(page.getByRole("button", { name: "Start the Play" })).toBeVisible();
  await understood.getByRole("radio", { name: "A goal" }).click();
  await expect(understood).toContainText("You chose this.");
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeEnabled();
  await page.getByRole("textbox", { name: "Your goal" }).fill("");
  // A Play picked from the suggested ones turns the box into its inputs.
  await page.getByTestId("suggested").getByRole("button", { name: /Tidy the backlog/u }).click();
  await expect(page.getByTestId("chosen-play")).toContainText("Tidy the backlog");
  await page.getByRole("button", { name: "Go back to a plain goal" }).click();
  await page.getByRole("textbox", { name: "Your goal" }).fill("");

  // Or Brain drafts it: a set-up asked with the words used, which the card outlives until a Play covers them.
  await card.getByRole("button", { name: "Let Brain draft it" }).click();
  await expect(page.getByText(/Play: Set up the workspace\./u)).toBeVisible();
  await expect(page.getByTestId("goal-asked")).toContainText("Make a Play for work we keep asking for: it was asked 3 times.");
  await expect(page.getByTestId("goal-asked")).toContainText("Summarise the customer tickets of week 1");
  await page.goto(`${stack.url}/w/starter`);

  await card.getByRole("button", { name: "Create Play" }).click();
  await expect(page).toHaveURL(/knowledge\/plays\/.+from=suggestion/u);
  await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(/Summarise the customer tickets of week 3/u);
  await expect(page.getByRole("textbox", { name: "What it is asked" })).toHaveValue(/Summarise the customer tickets/u);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();

  // A Play started by hand at the same time three weeks running is offered a schedule, filled in; dismissed, it stays away.
  const { db } = stack.governor.gov;
  for (let week = 0; week < 3; week += 1) {
    const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "tidy", inputs: {} });
    db.prepare("UPDATE tasks SET created_at_ms = created_at_ms - ? WHERE id=?").run(week * 7 * 86_400_000, taskId);
  }
  await workspace.write({ "docs/notes.md": "# Notes, again\n" });
  await page.goto(`${stack.url}/w/starter`);
  await expect(card).toHaveAttribute("data-kind", "schedule");
  await expect(card).toContainText("Tidy the backlog");
  await card.getByRole("button", { name: "Run it on a schedule" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "Repeat" })).toContainText("Every week");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await card.getByRole("button", { name: "Dismiss this suggestion" }).click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Your goal" })).toBeVisible();
  await expect(card).toHaveCount(0);
});
