import AxeBuilder from "@axe-core/playwright";
import { expect, signIn, starter, test } from "./stack";

/**
 * What Brain took from the Open Factory Spec (docs/model.md, "Sampling" and "An agent"): a result a step's `sample` left out of its check says
 * so where the task is read and in the proof, and the forms of a Play and of an agent say what they set.
 */
const quiet = 'title = "Quiet"\n[[step]]\nid = "do"\nagent = "worker"\nreview_by = "checker"\nsample = 0\ngoal = "Do it.\\nFIXTURE @work reply Done."\n';

const scribe = 'description = "Writes things down."\nnative = "none"\ntools = []\n[limits]\nspend_usd = 0\n';

test("a result sampled out of its check says so on the task and in the proof, and the forms set sample and started_by @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "plays/quiet.toml": quiet, "agents/scribe/agent.toml": scribe, "agents/scribe/prompt.md": "You are the scribe.\n" });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "quiet" });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}`);

  // Done, and not shown as checked: the step says it was left out of the check and by how much.
  await expect(page.getByTestId("goal-status")).toContainText("Done", { timeout: 60_000 });
  await expect(page.getByTestId("goal-status")).not.toContainText("Done and checked");
  const proof = page.getByTestId("proof");
  await expect(proof).toContainText("Not checked: sampled out (0% of its results are checked).");
  await page.getByTestId("step").filter({ hasText: "do" }).first().getByRole("button").first().click();
  const note = page.getByRole("dialog").getByTestId("sampled-out");
  await expect(note).toContainText("Not checked: sampled out. This step has a reviewer judge 0% of its results");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");

  // The Play's form sets the share judged, which is written back to the file.
  await page.goto(`${stack.url}/w/starter/knowledge/plays/quiet`);
  await page.getByRole("button", { name: "Edit" }).first().click();
  await page.getByText("Check, sign-off and conditions").first().click();
  const share = page.getByRole("spinbutton", { name: "Share judged (%)" });
  await expect(share).toHaveValue("0");
  await share.fill("40");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await api.query("file.read", { workspaceId: workspace.id, path: "plays/quiet.toml" })).content).toContain("sample = 40");

  // The agent's form says who may hand it work, and what is chosen is written back with the agent.
  await page.goto(`${stack.url}/w/starter/settings/agents/scribe`);
  await page.getByText("More settings", { exact: true }).click();
  const starters = page.getByRole("group", { name: "Who may hand it work" });
  await expect(starters).toBeVisible();
  await starters.getByRole("checkbox", { name: "person" }).check();
  await starters.getByRole("checkbox", { name: "play:quiet" }).check();
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await api.query("file.read", { workspaceId: workspace.id, path: "agents/scribe/agent.toml" })).content).toContain('started_by = ["person", "play:quiet"]');
});
