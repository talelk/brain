import { expect, goTo, openWorkspace, signIn, starter, test } from "./stack";

const operator = 'description = "Restarts containers."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.restart"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const play = 'title = "Restart a container"\ndescription = "Restarts one container of the stack."\n[[step]]\nid = "restart"\nagent = "operator"\n'
  + 'goal = """Restart the web container.\nFIXTURE @work tool deploy.restart {"container": "web-1"}\nFIXTURE @work reply The tool answered: %last%"""\n';

test.beforeEach(async ({ page, stack }) => {
  const workspace = await starter(await stack.setUp());
  await workspace.connectModel();
  await workspace.write({
    "agents/operator/agent.toml": operator, "agents/operator/prompt.md": "You are the operator.\n", "tools/deploy.restart/tool.toml": restart, "tools/deploy.restart/run.sh": "#!/bin/sh\ncat\n",
    "plays/restart.toml": play,
  });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.getByRole("button", { name: "Restart a container" }).click();
  await page.getByRole("button", { name: "Start", exact: true }).click();
});

test("a call with an effect waits in the Inbox until a person approves exactly it, then runs", async ({ page }) => {
  await goTo(page, "Inbox");
  // The list names the call from its tool's name; beside it the decision shows exactly what is approved.
  const row = page.getByTestId("inbox-list").getByRole("button", { name: /Approve a call/u });
  await expect(row.getByTestId("call-line")).toContainText("deploy.restart container: web-1");
  const card = page.getByTestId("inbox-detail");
  await expect(card.getByText("operator wants to run")).toBeVisible();
  await expect(card.getByText("web-1").first()).toBeVisible();
  await card.getByRole("button", { name: "Approve this call" }).click();
  await expect(page.getByText("Approved", { exact: true })).toBeVisible();
  await expect(page.getByText("Nothing waits for you")).toBeVisible();

  await goTo(page, "Home");
  await page.getByRole("link", { name: /Restart a container/u }).first().click();
  await expect(page.getByTestId("goal-status")).toContainText("Done and checked.");
  await expect(page.getByTestId("goal-result")).toContainText('The tool answered: {"container":"web-1"}');
  await page.getByRole("tab", { name: "Plan" }).click();
  await expect(page.getByText("deploy.restart approved by Maya Haddad")).toBeVisible();
});

test("a rejection says why, and the agent is told", async ({ page }) => {
  // Home says a decision waits and leads to the Inbox.
  await goTo(page, "Home");
  await page.getByTestId("needs-banner").getByRole("link", { name: /1 decision is waiting/u }).click();
  const card = page.getByTestId("inbox-detail");
  await expect(card.getByText("operator wants to run")).toBeVisible();
  await card.getByRole("button", { name: "Reject", exact: true }).click();
  await card.getByLabel("Why you reject it").fill("Wait for the release window.");
  await card.getByRole("button", { name: "Reject this call" }).click();
  await expect(page.getByText("Nothing waits for you")).toBeVisible();

  await goTo(page, "Home");
  await page.getByRole("link", { name: /Restart a container/u }).first().click();
  await expect(page.getByTestId("goal-status")).toContainText("Done and checked.");
  // What the agent was told is in its result: the call did not happen, and why.
  await expect(page.getByTestId("goal-result")).toContainText("Wait for the release window.");
  await page.getByRole("tab", { name: "Plan" }).click();
  await expect(page.getByText("deploy.restart rejected by Maya Haddad")).toBeVisible();
});
