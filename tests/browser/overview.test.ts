import { expect, goTo, navigation, signIn, starter, switcher, test } from "./stack";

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

  // Five destinations, and Home says what waits and how it stands in each workspace.
  await expect(navigation(page).getByRole("link")).toHaveCount(5);
  for (const destination of ["Home", "Work", "Inbox", "Knowledge", "Settings"]) await expect(navigation(page).getByRole("link", { name: new RegExp(`^${destination}`, "u") })).toBeVisible();
  await expect(navigation(page).getByRole("link", { name: /^Inbox/u })).toContainText("Needs you: 2");
  await expect(page.getByTestId("needs-banner")).toContainText("2 decisions are waiting");
  await expect(page.getByRole("row", { name: /Billing/u }).first()).toContainText("1");
  // The switcher counts what waits in each workspace.
  const menu = await switcher(page);
  for (const name of ["Shop", "Billing"]) await expect(menu.getByRole("menuitem", { name: new RegExp(`^${name}`, "u") })).toContainText("Needs you: 1");
  await page.keyboard.press("Escape");

  // Work lists the goals of every workspace with their chains, filtered by words, and stops those selected.
  await goTo(page, "Work");
  const goals = page.getByTestId("goal-row");
  await expect(goals).toHaveCount(2);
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
  const needs = page.getByRole("list", { name: "Needs you" });
  await expect(needs.getByRole("listitem")).toHaveCount(2);
  await expect(needs.getByRole("listitem").filter({ hasText: "Shop" })).toContainText("Approve a call");
  await expect(needs.getByRole("listitem").filter({ hasText: "Billing" })).toContainText("deploy.restart");

  // Decide one in place: the row is open, shows exactly the call, and approving it removes it from the list.
  const shop = needs.getByRole("listitem").filter({ hasText: "Shop" });
  await expect(shop.getByText("web-1").first()).toBeVisible();
  await shop.getByRole("button", { name: "Approve this call" }).click();
  await expect(needs.getByRole("listitem")).toHaveCount(1);

  // Jump into the other one's task.
  await needs.getByRole("link", { name: /^Open Restart a container/u }).click();
  await expect(page).toHaveURL(/\/w\/billing\/tasks\//u);
  await expect(page.getByText("Approve a call").first()).toBeVisible();

  // Stop it from Work, now of Billing alone: selected, confirmed, and it is stopped.
  await goTo(page, "Work");
  await expect(page.getByTestId("goal-row")).toHaveCount(1);
  await page.getByRole("checkbox", { name: "Select Restart a container" }).first().click();
  await page.getByRole("button", { name: "Stop the selected goals" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Stop the selected goals" }).click();
  await expect(page.getByTestId("goal-row")).toContainText("Stopped");
});
