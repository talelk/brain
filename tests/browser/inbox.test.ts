import AxeBuilder from "@axe-core/playwright";
import { expect, goTo, home, navigation, onPhone, PASSWORD, signIn, starter, test, type Api, type Stack } from "./stack";
import { joinPerson } from "./people";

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
