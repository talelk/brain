import AxeBuilder from "@axe-core/playwright";
import { expect, goTo, home, navigation, onPhone, PASSWORD, signIn, starter, test, type Api, type Stack } from "./stack";
import { joinPerson } from "./people";
import { seed as fill } from "../../scripts/bench/seed";
import type { Page } from "@playwright/test";

const agent = (description: string, tools: string[]): string => `description = "${description}"\nengine = ["pi"]\nnative = "none"\ntools = ${JSON.stringify(tools)}\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n`;
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const play = (title: string, who: string, goal: string, extra = ""): string => `title = "${title}"\n[[step]]\nid = "work"\nagent = "${who}"\n${extra}goal = """${goal}"""\n`;

/** A workspace where a question, a result to sign off and a call to approve wait, in that order. */
async function seed(stack: Stack): Promise<{ api: Api; workspaceId: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/asker/agent.toml": agent("Asks.", ["task.ask"]), "agents/asker/prompt.md": "You are the asker.\n",
    "agents/writer/agent.toml": agent("Writes.", []), "agents/writer/prompt.md": "You are the writer.\n",
    "agents/operator/agent.toml": agent("Restarts containers.", ["deploy.restart"]), "agents/operator/prompt.md": "You are the operator.\n",
    "tools/deploy.restart/tool.toml": restart, "tools/deploy.restart/run.sh": "#!/bin/sh\ncat\n",
    "plays/ask.toml": play("Choose a region", "asker", 'Choose.\nFIXTURE @work tool task.ask {"question": "Which region should it run in?"}\nFIXTURE @work reply Chosen.'),
    "plays/note.toml": play("Release note", "writer", "Write.\nFIXTURE @work reply The release note is ready to read.", "approve = true\n"),
    "plays/restart.toml": play("Restart the web", "operator", 'Restart.\nFIXTURE @work tool deploy.restart {"container": "web-1"}\nFIXTURE @work reply Restarted.'),
  });
  let waiting = 0;
  for (const name of ["ask", "note", "restart"]) {
    await api.command("task.create", { workspaceId: workspace.id, play: name, inputs: {} });
    waiting += 1;
    await expect.poll(async () => (await api.query("inbox", {})).total, { timeout: 45_000 }).toBe(waiting);
  }
  return { api, workspaceId: workspace.id };
}

const serious = async (page: import("@playwright/test").Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).analyze()).violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);

test("every decision is taken in the Inbox, one after another, by keyboard or pointer, and the counts agree @phone", async ({ page, stack }) => {
  // What arrives is read once it has arrived: nothing fades while its contrast is measured.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await seed(stack);
  await signIn(page, stack);
  await expect(navigation(page).getByRole("link", { name: /^Inbox/u })).toContainText("Needs you: 3");
  await expect(page.getByTestId("needs-banner")).toContainText("3 decisions are waiting");
  await expect(page.getByTestId("needs-banner").getByRole("listitem")).toHaveCount(2);
  await goTo(page, "Inbox");
  await expect(page).toHaveTitle("(3) Inbox · Brain");
  const list = page.getByTestId("inbox-list");
  const rows = list.getByRole("button");
  const detail = page.getByTestId("inbox-detail");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Which region should it run in?");

  if (onPhone(page)) {
    // A phone shows the list, then one decision as a page of its own.
    await expect(detail).toHaveCount(0);
    await rows.nth(0).click();
    await expect(page).toHaveURL(/item=task%3A/u);
    await expect(list).toHaveCount(0);
    await detail.getByRole("button", { name: "Back to the list" }).click();
    await expect(rows).toHaveCount(3);
    await rows.nth(0).click();
  } else {
    // Side by side the first is open; J and K move, Enter goes to what is open.
    await expect(rows.nth(0)).toHaveAttribute("aria-current", "true");
    await page.getByRole("heading", { level: 1, name: "Inbox" }).click();
    await page.keyboard.press("j");
    await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
    await expect(rows.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(2)).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("k");
    await page.keyboard.press("k");
    await expect(rows.nth(0)).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Enter");
    await expect(detail.getByRole("heading", { level: 2, name: "Choose a region" })).toBeFocused();
  }
  expect(await serious(page)).toEqual([]);

  // A link to an item opens it.
  const address = page.url();
  await detail.getByLabel("Your answer").fill("eu-west");
  await detail.getByRole("button", { name: "Send the answer" }).click();
  await expect(page.getByText("Answer sent").first()).toBeVisible();
  // On to the next one, with the result to read before signing it off.
  await expect(detail.getByRole("heading", { level: 2, name: "Release note" })).toBeVisible();
  await expect(detail.getByTestId("judged")).toContainText("The release note is ready to read.");
  expect(await serious(page)).toEqual([]);
  await detail.getByRole("button", { name: "Sign off" }).click();
  await expect(detail.getByRole("heading", { level: 2, name: "Restart the web" })).toBeVisible();
  await expect(detail.getByText("web-1").first()).toBeVisible();
  await expect(page).toHaveTitle("(1) Inbox · Brain");
  await page.goto(address);
  await expect(page.getByText("This one waits no more")).toBeVisible();
  await page.getByRole("button", { name: "Back to the list" }).first().click();
  if (onPhone(page)) await rows.nth(0).click();
  await detail.getByRole("button", { name: "Approve this call" }).click();
  await expect(page.getByText("Nothing waits for you")).toBeVisible();
  await expect(navigation(page).getByRole("link", { name: /^Inbox/u })).not.toContainText("Needs you");
});

test("a viewer is told nothing waits for them, and what waits for others is counted, not offered", async ({ page, stack }) => {
  const { api, workspaceId } = await seed(stack);
  await joinPerson(stack, api, "vera@example.com", "Vera Olsen", { workspaces: [{ workspaceId, role: "viewer" }] });
  await page.goto(stack.url);
  await page.getByLabel("Email").fill("vera@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(page)).toBeVisible();
  await expect(page.getByTestId("goal-card")).toHaveCount(3);
  await expect(page.getByTestId("needs-banner")).toHaveCount(0);
  await expect(page.getByTestId("goal-card").first()).toContainText("Waiting for a decision");
  await expect(page.getByTestId("goal-card").getByRole("button")).toHaveCount(0);
  await expect(navigation(page).getByRole("link", { name: /^Inbox/u })).not.toContainText("Needs you");
  await goTo(page, "Inbox");
  await expect(page.getByText("Nothing waits for you")).toBeVisible();
  await expect(page.getByTestId("inbox-others")).toContainText("3 decisions wait for someone else.");
  await page.goto(`${stack.url}/w/starter/work`);
  await page.getByRole("link", { name: "Choose a region" }).click();
  await expect(page.getByTestId("goal-status")).toContainText("Waiting for a decision of someone else.");
  await expect(page.getByTestId("goal-needs")).toContainText("A member of this workspace has to do this.");
  for (const name of ["Steer", "Pause", "Stop", "Send the answer"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  expect(await serious(page)).toEqual([]);
});

/** What each of the seven kinds of decision shows to decide it. */
const FORMS: Record<string, string> = { answer: "Send the answer", approval: "Approve this call", "sign-off": "Sign off", plan: "Confirm plan", checkpoint: "Continue", failed: "Retry the step", memory: "Accept into memory" };
const everything = (page: Page) => page.getByTestId("inbox-list").getByRole("button");

async function crowd(stack: Stack, size: number): Promise<{ api: Api; workspaceId: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const person = (await api.query("me", {})).user?.id ?? "";
  // A quarter wait for an answer, a quarter for a call, and the rest are plans, results, checkpoints, failed steps and memory entries in turn.
  fill(stack.governor.gov, { workspaceId: workspace.id, person, agent: "worker", suspended: size / 4, approvals: size / 4, decisions: size / 2, events: 1 });
  return { api, workspaceId: workspace.id };
}

test("two hundred decisions of seven kinds are counted, grouped, searched and reached one after another by the keyboard, and only what is on screen is drawn", async ({ page, stack }) => {
  test.setTimeout(240_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { api } = await crowd(stack, 200);
  await signIn(page, stack);
  await goTo(page, "Inbox");
  await expect(page).toHaveTitle("(200) Inbox · Brain");
  for (const [name, count] of [["All", 200], ["Approve", 50], ["Answer", 50], ["Review", 60], ["Plan", 20], ["Knowledge", 20]] as const) await expect(page.getByRole("button", { name: new RegExp(`^${name}\\s*${count}$`, "u") })).toBeVisible();
  await expect(page.getByText("100 of 200 decisions")).toBeVisible();
  expect(await everything(page).count()).toBeLessThan(40);
  expect(await page.evaluate(() => document.getElementsByTagName("*").length)).toBeLessThan(800);

  // Every kind is decided in place, whichever of the two hundred it is: a link opens it and brings the list to its card.
  const found = await api.query("inbox", { limit: 100 });
  expect(Object.keys(found.counts).sort()).toEqual(["answer", "approval", "checkpoint", "failed", "memory", "plan", "sign-off"]);
  for (const [kind, form] of Object.entries(FORMS)) {
    const item = (await api.query("inbox", { kind: [kind as "answer"], limit: 1 })).items[0];
    await page.goto(`${stack.url}/inbox?item=${encodeURIComponent(item?.key ?? "")}`);
    await expect(page.getByTestId("inbox-detail").getByRole("button", { name: form }).first()).toBeVisible();
    await expect(page.locator(`.inbox-row[data-key="${item?.key}"]`)).toHaveAttribute("aria-current", "true");
  }
  expect(await serious(page)).toEqual([]);

  // J goes on past the first page without a click: the next pages are read as the list nears its end, to the last decision.
  await page.goto(`${stack.url}/inbox`);
  await expect(everything(page).first()).toHaveAttribute("aria-current", "true");
  // "/" goes to the search from a page just loaded, where focus rests on nothing.
  await page.keyboard.press("/");
  await expect(page.getByPlaceholder("Search the decisions")).toBeFocused();
  await page.getByRole("heading", { level: 1, name: "Inbox" }).click();
  // The next page comes late, while the key is still pressed: no press is lost, and the list stays with the decision they lead to.
  await page.route("**/v1/query", async (route) => { if ((route.request().postData() ?? "").includes('"cursor"')) await new Promise((done) => setTimeout(done, 800)); await route.continue(); });
  for (let at = 1; at < 200; at += 1) await page.keyboard.press("j");
  await expect(page.getByTestId("inbox-list").locator('[aria-posinset="200"]')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("inbox-list").locator('[aria-posinset="200"] button')).toHaveAttribute("aria-current", "true");
  await expect(page.getByText("200 of 200 decisions")).toBeVisible();
  expect(await page.evaluate(() => document.getElementsByTagName("*").length)).toBeLessThan(800);
  await page.keyboard.press("j");
  await expect(page.getByTestId("inbox-list").locator('[aria-posinset="200"] button')).toHaveAttribute("aria-current", "true");

  // Grouped by kind each kind stands together under its own heading with its size; a search narrows what is listed and what each kind counts, and not the title's count of everything that waits.
  await page.getByLabel("Group by").selectOption("kind");
  await expect(page.getByTestId("inbox-group").first()).toContainText("50");
  await expect(page).toHaveURL(/group=kind/u);
  await page.getByLabel("Group by").selectOption("workspace");
  await expect(page.getByTestId("inbox-group").first()).toContainText("200");
  await page.getByPlaceholder("Search the decisions").fill("Seeded goal 78, decisions");
  await expect(page.getByText("1 of 1 decisions")).toBeVisible();
  await expect(everything(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: /^All\s*1$/u })).toBeVisible();
  await expect(page).toHaveTitle("(200) Inbox · Brain");
  await page.getByPlaceholder("Search the decisions").fill("no decision says this");
  await expect(page.getByText("No decision matches")).toBeVisible();
  await expect(page.getByRole("button", { name: "Show everything (1)" })).toBeVisible();
  await page.getByRole("button", { name: /^Show everything/u }).click();
  await expect(page.getByText("100 of 200 decisions")).toBeVisible();
  expect(await serious(page)).toEqual([]);
});

test("a long Inbox is windowed, grouped and searched on a phone, and a card opens its decision @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await crowd(stack, 60);
  await signIn(page, stack);
  await goTo(page, "Inbox");
  await expect(page.getByText("60 of 60 decisions")).toBeVisible();
  expect(await everything(page).count()).toBeLessThan(25);
  await page.getByLabel("Group by").selectOption("kind");
  await expect(page.getByTestId("inbox-group").first()).toContainText("15");
  await page.getByPlaceholder("Search the decisions").fill("Seeded entry");
  await expect(page.getByText("6 of 6 decisions")).toBeVisible();
  await everything(page).first().click();
  await expect(page.getByTestId("inbox-detail").getByRole("button", { name: "Accept into memory" })).toBeVisible();
  expect(await serious(page)).toEqual([]);
  // On a phone the decision is a page of its own with a way back; side by side the list stays beside it.
  if (onPhone(page)) {
    await page.getByTestId("inbox-detail").getByRole("button", { name: "Back to the list" }).click();
    await expect(everything(page).first()).toBeVisible();
  } else await expect(everything(page).first()).toHaveAttribute("aria-current", "true");
});
