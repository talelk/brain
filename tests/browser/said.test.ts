import AxeBuilder from "@axe-core/playwright";
import { joinPerson } from "./people";
import { expect, home, PASSWORD, signIn, starter, test } from "./stack";

const writer = 'description = "Writes."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.show"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const SECRET = "s3cret-value-4242";
// The tool prints the secret it was leased; a run that outlasts a few reads lets the page be refreshed in the middle of it.
const play = 'title = "Show"\n[[step]]\nid = "show"\nagent = "writer"\ngoal = "Show it.\\nFIXTURE @work usage 1000 500 20000\\nFIXTURE @work tool deploy.show {}\\nFIXTURE @work sleep 9000\\nFIXTURE @work reply All **shown**."\n';

test("what a running attempt says is on the goal page and rebuilt on a refresh, a public workspace's reader sees what the record gives them and no secret, and a run folds to its result @phone", async ({ page, browser, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await api.command("secret.set", { workspaceId: workspace.id, name: "deploy-key", value: SECRET });
  const brain = (await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" })).content;
  await workspace.write({
    "brain.toml": `visibility = "public"\n${brain}`,
    "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "plays/show.toml": play,
    "tools/deploy.show/tool.toml": 'description = "Shows the deploy key."\neffect = "read"\nsecrets = ["deploy-key"]\n',
    "tools/deploy.show/run.sh": '#!/bin/sh\ncat > /dev/null\nprintf \'{"key": "%s"}\' "$BRAIN_SECRET_DEPLOY_KEY"\n',
  });
  // Both people are signed in before the work starts: what follows has to be seen while it runs.
  await signIn(page, stack);
  await joinPerson(stack, api, "reader@example.com", "Rana Reader");
  const context = await browser.newContext({ viewport: page.viewportSize() ?? { width: 1440, height: 900 } });
  const guest = await context.newPage();
  await guest.goto(stack.url);
  await guest.getByLabel("Email").fill("reader@example.com");
  await guest.getByLabel("Password").fill(PASSWORD);
  await guest.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(guest)).toBeVisible();

  const goal = (await api.command("task.create", { workspaceId: workspace.id, play: "show", inputs: {} })).taskId;
  const attempt = async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: goal })).attempts.find((one) => one.kind === "work");
  await expect.poll(async () => (await attempt())?.state, { timeout: 30_000 }).toBe("running");
  const address = `${stack.url}/w/starter/tasks/${goal}`;

  await page.goto(address);
  const live = page.getByTestId("said");
  // What it says, as it says it: the narration, the call as a card, what it cost so far.
  await expect(live.getByTestId("said-entry").filter({ hasText: "calling deploy.show" })).toBeVisible();
  const card = live.getByTestId("said-entry").filter({ hasText: "deploy.show" }).last();
  await expect(card).toContainText("Succeeded");
  await expect(live.getByTestId("said-cost")).toContainText("so far");
  await card.getByText("deploy.show").click();
  await expect(card).toContainText("[redacted]");
  await expect(live).not.toContainText(SECRET);
  const entries = await live.getByTestId("said-entry").allTextContents();

  // Refreshing changes nothing about the work, and the same words come back from the record.
  await page.reload();
  await expect(page.getByTestId("said").getByTestId("said-run")).toHaveAttribute("data-running", "");
  await expect(page.getByTestId("said").getByTestId("said-entry").filter({ hasText: "calling deploy.show" })).toBeVisible();
  const again = await page.getByTestId("said").getByTestId("said-entry").allTextContents();
  expect(again.slice(0, entries.length).map((text) => text.slice(0, 12))).toEqual(entries.map((text) => text.slice(0, 12)));
  expect((await attempt())?.state).toBe("running");

  // A reader of a public workspace is given what the API gives them, and no more.
  await guest.goto(address);
  const seen = guest.getByTestId("said");
  await expect(seen.getByTestId("said-entry").filter({ hasText: "calling deploy.show" })).toBeVisible();
  const record = await (async () => {
    const response = await fetch(`${stack.url}/v1/query`, { method: "POST", headers: { "content-type": "application/json", origin: stack.url, cookie: (await context.cookies()).map((one) => `${one.name}=${one.value}`).join("; ") }, body: JSON.stringify({ type: "task.events", input: { workspaceId: workspace.id, taskId: (await attempt())?.taskId, attemptId: (await attempt())?.id } }) });
    return await response.text();
  })();
  expect(record).toContain("calling deploy.show");
  expect(record).not.toContain(SECRET);
  await expect(seen).not.toContainText(SECRET);
  // Everything the reader's page lists is an event the API gives them: text, a call or a save point, one entry each.
  const given = (JSON.parse(record) as { output: { events: Array<{ kind: string }> } }).output.events.filter((event) => ["text", "tool.call", "native.call", "savepoint"].includes(event.kind)).length;
  expect(await seen.getByTestId("said-entry").count()).toBeLessThanOrEqual(given);
  await context.close();

  // Beautiful in both themes and accessible.
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const violations = (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
    expect(violations.map((violation) => violation.id), scheme).toEqual([]);
  }

  // The run ends: its answer is the last words and the run folds to its result.
  await expect.poll(async () => (await attempt())?.state, { timeout: 30_000 }).toBe("succeeded");
  const run = page.getByTestId("said").getByTestId("said-run").first();
  await expect(run).not.toHaveAttribute("data-running", "");
  await expect(run).toContainText("finished");
  await expect(run).toContainText("All shown.");
  await expect(run).not.toHaveAttribute("open", "");
  await expect(run.getByTestId("said-entry").first()).toBeHidden();
  await run.getByText("finished").click();
  await expect(run.getByTestId("said-entry").last()).toContainText("All shown.");
  // A goal opened after its run ended lists it too, collapsed to its result, and reads the words when a person opens it.
  await page.reload();
  const later = page.getByTestId("said").getByTestId("said-run").first();
  await expect(later).toContainText("finished");
  await expect(later).not.toHaveAttribute("open", "");
  await later.getByText("finished").click();
  await expect(later.getByTestId("said-entry").last()).toContainText("All shown.");
});
