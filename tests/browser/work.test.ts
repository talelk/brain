import AxeBuilder from "@axe-core/playwright";
import { expect, openWorkspace, signIn, starter, test } from "./stack";

const planner = `You are the planner.
FIXTURE @plan json {"summary": "Research, then write.", "tasks": [{"title": "Research", "goal": "Find the facts.\\\\nFIXTURE @work reply The facts: the moon pulls the sea.", "agent": "worker", "after": []}, {"title": "Write", "goal": "Write it up.\\\\nFIXTURE @work reply Written from the facts.", "agent": "worker", "after": ["Research"]}]}
`;
const editor = 'description = "Polishes what the others wrote."\nengine = ["pi"]\nnative = "none"\ntools = []\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';

test("a typed goal gets a plan that the person changes, confirms and sees finish", async ({ page, stack }) => {
  const workspace = await starter(await stack.setUp());
  await workspace.connectModel();
  await workspace.write({
    "agents/planner/prompt.md": planner, "agents/editor/agent.toml": editor,
    "agents/editor/prompt.md": "You are the editor.\n",
  });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");

  await page.getByRole("textbox", { name: "Your goal" }).fill("Explain how tides work\nfor a school magazine.");
  await page.getByRole("button", { name: "Start", exact: true }).click();

  // The planner proposes sub-tasks; nothing runs before the person confirms.
  await expect(page.getByRole("heading", { level: 1, name: "Explain how tides work" })).toBeVisible();
  await expect(page.getByText("Confirm the plan").first()).toBeVisible();
  await expect(page.getByText("Research", { exact: true }).first()).toBeVisible();

  // Change one sub-task: hand "Write" to the editor and say what it is asked.
  const write = page.getByRole("listitem").filter({ hasText: "After: Research" });
  await write.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: "editor" }).click();
  await expect(write.getByText("editor")).toBeVisible();
  await write.getByText("Change the wording").click();
  await write.getByLabel("Title").fill("Polish");
  await write.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Polish", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "Confirm plan" }).click();
  await expect(page.getByText("Done, checked by checker").first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Result" }).first()).toBeVisible();
  await expect(page.getByText("Written from the facts.").first()).toBeVisible();
  // It ran as the person changed it: under the new title, by the editor.
  await expect(page.getByRole("button", { name: /^Polish/u })).toBeVisible();
  await page.getByRole("button", { name: /^Polish/u }).click();
  await expect(page.getByText("Agent: editor")).toBeVisible();

  // The goal has ended: its proof stands first on the page, can be read whole and downloaded, and is kept for as long as a person asks.
  const proof = page.getByTestId("proof");
  await expect(proof.getByRole("heading", { name: "Why you can trust it" })).toBeVisible();
  await expect(proof).toContainText("A signature shows which runner sent a result, not that the conclusion is right.");
  await proof.getByRole("button", { name: "Read the whole proof" }).click();
  await expect(page.getByTestId("proof-document")).toContainText("Remaining uncertainty");
  const file = page.waitForEvent("download");
  await proof.getByRole("link", { name: "Download" }).click();
  expect((await file).suggestedFilename()).toBe("proof.md");
  await proof.getByRole("button", { name: "Keep the proof" }).click();
  await expect(page.getByTestId("proof-kept")).toContainText("kept as long as you ask");
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);
});

const diagnosing = `You are the planner.
FIXTURE @plan json {"summary": "Measure.", "outcome": {"acceptance": ["The slow screen is named", "Its duration is measured"], "deliverables": ["diagnosis.md"]}, "tasks": [{"title": "Measure", "goal": "Measure it.\\\\nFIXTURE @work out diagnosis.md The stock screen takes 4 s.\\\\nFIXTURE @work reply Saved /out/diagnosis.md", "agent": "worker", "after": []}]}
`;

test("a person reads what done means with the plan, changes it, and sees what the check of the goal found", async ({ page, stack }) => {
  const workspace = await starter(await stack.setUp());
  await workspace.connectModel();
  await workspace.write({ "agents/planner/prompt.md": diagnosing });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.getByRole("textbox", { name: "Your goal" }).fill("Find why the stock screen is slow");
  await page.getByRole("button", { name: "Start", exact: true }).click();

  // The plan waits with what done means beside it, nothing checked yet.
  const means = page.getByRole("region", { name: "What done means" });
  await expect(means.getByTestId("criterion")).toHaveCount(2);
  await expect(means.getByText("Not checked yet")).toHaveCount(2);
  await means.getByRole("button", { name: "Change" }).click();
  await means.getByLabel("Must be true").fill("The slow screen is named\nIts duration is measured\n\nA cause is proposed");
  await means.getByRole("button", { name: "Save" }).click();
  await expect(means.getByTestId("criterion")).toHaveCount(3);

  await page.getByRole("button", { name: "Confirm plan" }).click();
  // The goal is checked as a whole once its task is done: each criterion with what was found, and the file it had to leave.
  await expect(page.getByText("Done, checked by checker").first()).toBeVisible();
  await expect(page.getByTestId("criterion").getByText("Met", { exact: true })).toHaveCount(3);
  await expect(page.getByTestId("deliverable").getByRole("link", { name: "diagnosis.md" })).toBeVisible();
  await expect(page.getByText("Whole goal")).toBeVisible();
  expect(await new AxeBuilder({ page }).analyze().then((result) => result.violations.map((violation) => violation.id))).toEqual([]);
});
