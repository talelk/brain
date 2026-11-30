import AxeBuilder from "@axe-core/playwright";
import { expect, goTo, onPhone, openWorkspace, signIn, starter, test } from "./stack";

// The planner's prompt makes every plan crash; the healer (its prompt is its script) proposes a plain prompt in its place.
const crashing = "You are the planner.\nFIXTURE @plan fail The planner crashed on this goal\n";
const healer = `You are the workspace healer.
FIXTURE @work tool workspace.fix {"files": [{"path": "agents/planner/prompt.md", "content": "You are the planner.\\\\n"}], "message": "Let the planner finish", "why": "The planner prompt made every plan crash."}
FIXTURE @work reply **Cause**: the planner prompt ended every plan in a crash. **Proposal**: a plain prompt.
`;

test("a failed goal gets an analysis and a proposed fix, tried on past work; the admin approves it and the goal runs again on the new files @phone", async ({ page, stack }) => {
  // What arrives is read once it has arrived: nothing fades while its contrast is measured.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/planner/prompt.md": crashing, "agents/workspace-healer/prompt.md": healer });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.getByRole("textbox", { name: "Your goal" }).fill("Summarise the release notes");
  await page.getByRole("button", { name: "Start", exact: true }).click();

  // The goal failed: the page says why, and a heal task already looks into it. Its fix is shown where the person decides.
  await expect(page.getByRole("heading", { level: 1, name: "Summarise the release notes" })).toBeVisible();
  const address = page.url();
  const why = page.getByLabel("Looking into it");
  await expect(why.getByText("The planner prompt made every plan crash.")).toBeVisible();
  // What it changes is said first, as Brain read it from the files; the exact lines are one step further.
  await expect(why.getByTestId("preview-item")).toContainText(/Changed agent\s*planner/u);
  await why.getByText("Show the exact changes").click();
  await expect(why.getByText("FIXTURE @plan fail The planner crashed on this goal")).toBeVisible();

  // The healing goal is one agent's own work: the row of it under Progress leads to its evidence.
  await why.getByRole("link", { name: "Open the analysis" }).click();
  await page.getByTestId("step").getByRole("button").first().click();
  await expect(page).toHaveURL(/view=evidence/u);
  // The proposed change is read with its decision, and is not listed as a change of a project.
  await expect(page.getByText("Changes to the projects")).toHaveCount(0);

  // The Inbox lists it as a fix to decide, not as a bare approval.
  await goTo(page, "Inbox");
  // The row's title names the goal, so its headline does not say it again.
  await expect(page.getByTestId("inbox-list").getByRole("button", { name: /A fix is proposed.*Summarise the release notes/u })).toBeVisible();

  // The change was tried on the failed goal before anyone decides: without it the plan crashed, with it the goal is done.
  // It rewrites the planner, which says what done means: what the trial found is shown, and proves nothing.
  await expect(page.getByTestId("inbox-list").getByText("Not verified")).toBeVisible({ timeout: 60_000 });
  const row = page.getByTestId("inbox-list").getByRole("button", { name: /A fix is proposed/u });
  if (onPhone(page)) await row.click();
  const detail = page.getByTestId("inbox-detail");
  const trial = detail.getByTestId("proposal-evidence");
  await expect(trial.getByText("The change rewrites the planner, which says what done means where nobody did")).toBeVisible();
  const cases = trial.getByRole("table", { name: "Past work, without the change and with it" });
  await expect(cases.getByRole("row").nth(1)).toContainText(/Summarise the release notes.*The task that failed.*Failed.*from the record.*Passed/u);
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`)).toEqual([]);

  await detail.getByRole("button", { name: "Approve this change and run the task again" }).click();
  // The plan the goal now waits on takes its place in the Inbox.
  if (onPhone(page)) await goTo(page, "Inbox");
  await expect(page.getByTestId("inbox-list").getByRole("button", { name: /Confirm the plan/u })).toBeVisible();
  await page.goto(address);

  // The same goal ran again on the new files and its plan now waits to be confirmed; the analysis stays beside the failure.
  await expect(page.getByText("Confirm the plan").first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Summarise the release notes" })).toBeVisible();
  expect((await api.query("file.read", { workspaceId: workspace.id, path: "agents/planner/prompt.md" })).content).toBe("You are the planner.\n");
});
