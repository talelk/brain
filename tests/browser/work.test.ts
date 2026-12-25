import AxeBuilder from "@axe-core/playwright";
import { archiveIdle } from "../../apps/governor/src/tasks/archive";
import { joinPerson } from "./people";
import { expect, home, openWorkspace, PASSWORD, signIn, starter, test } from "./stack";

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
  const write = page.getByRole("region", { name: "Confirm the plan" }).getByRole("listitem").filter({ hasText: "After: Research" });
  await write.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: "editor" }).click();
  await expect(write.getByText("editor")).toBeVisible();
  await write.getByText("Change the wording").click();
  await write.getByLabel("Title").fill("Polish");
  await write.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Polish", { exact: true }).first()).toBeVisible();

  // What the planner made of the goal is read with the plan, and stands with it once confirmed.
  await expect(page.getByRole("region", { name: "Confirm the plan" })).toContainText("Research, then write.");
  await page.getByRole("button", { name: "Confirm plan" }).click();
  await expect(page.getByTestId("goal-status")).toContainText("Done and checked. 2 of 2 steps checked.");
  await expect(page.getByTestId("goal-plan")).toContainText("Research, then write.");
  await expect(page.getByRole("heading", { name: "Result" }).first()).toBeVisible();
  await expect(page.getByTestId("goal-result")).toContainText("Written from the facts.");
  // It ran as the person changed it: under the new title, by the editor.
  const polish = page.getByTestId("step").filter({ hasText: "Polish" });
  await expect(polish).toContainText("by checker");
  await polish.getByRole("button", { name: /^Polish/u }).click();
  await expect(page.getByRole("dialog", { name: "Polish" }).getByText("Agent: editor")).toBeVisible();
  await page.keyboard.press("Escape");

  // The goal has ended: its proof stands beside what came of it, can be read whole and downloaded, and is kept for as long as a person asks.
  const proof = page.getByTestId("proof");
  await expect(proof.getByRole("heading", { name: "What was checked" })).toBeVisible();
  await expect(proof).toContainText("A signature shows which runner sent a result, not that the conclusion is right.");
  // The whole proof opens under the card and closes again, the keyboard following it.
  await proof.getByRole("button", { name: "Read the whole proof" }).click();
  await expect(page.getByTestId("proof-document")).toContainText("Remaining uncertainty");
  await expect(page.getByTestId("proof-document")).toBeFocused();
  const toggle = proof.getByRole("button", { name: "Close the whole proof" }).first();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await proof.getByRole("button", { name: "Close the whole proof" }).last().click();
  await expect(page.getByTestId("proof-document")).toHaveCount(0);
  await expect(proof.getByRole("button", { name: "Read the whole proof" })).toBeFocused();
  await expect(proof.getByRole("button", { name: "Read the whole proof" })).toHaveAttribute("aria-expanded", "false");
  const file = page.waitForEvent("download");
  await proof.getByRole("link", { name: "Download" }).click();
  expect((await file).suggestedFilename()).toBe("proof.md");
  await proof.getByRole("button", { name: "Keep the proof" }).click();
  await expect(page.getByTestId("proof-kept")).toContainText("kept as long as you ask");
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);
});

const diagnosing = `You are the planner.
FIXTURE @plan json {"summary": "Measure.", "outcome": {"acceptance": ["The slow screen is named", "Its duration is measured"], "deliverables": ["diagnosis.md"]}, "tasks": [{"title": "Measure", "goal": "Measure it.\\\\nFIXTURE @work out baseline.md ## Before\\\\\\\\n\\\\\\\\n- The stock screen takes **4 s** before any change.\\\\nFIXTURE @work out diagnosis.md The stock screen takes 4 s.\\\\nFIXTURE @work reply Saved /out/diagnosis.md", "agent": "worker", "after": []}]}
`;

test("a person reads what done means with the plan, changes it, and sees what the check of the goal found", async ({ page, stack, browser }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/planner/prompt.md": diagnosing });
  // A word fading in or out is read at part of its contrast: the page is checked at rest.
  await page.emulateMedia({ reducedMotion: "reduce" });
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

  // A viewer, who cannot confirm it, reads the plan's summary and what done means on the goal's page.
  await joinPerson(stack, api, "vi@example.com", "Vi Ewer", { workspaces: [{ workspaceId: workspace.id, role: "viewer" }] });
  const other = await browser.newContext({ locale: "en-GB" });
  const viewer = await other.newPage();
  await viewer.goto(stack.url);
  await viewer.getByLabel("Email").fill("vi@example.com");
  await viewer.getByLabel("Password").fill(PASSWORD);
  await viewer.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(viewer)).toBeVisible();
  await viewer.goto(page.url());
  await expect(viewer.getByTestId("goal-understood")).toContainText("Measure.");
  await expect(viewer.getByTestId("goal-understood").getByTestId("criterion")).toHaveCount(3);
  await other.close();

  await page.getByRole("button", { name: "Confirm plan" }).click();
  // The goal is checked as a whole once its task is done: each criterion with what was found, and the file it had to leave.
  await expect(page.getByTestId("goal-status")).toContainText("Done and checked.");
  await expect(page.getByTestId("criterion").getByText("Met", { exact: true })).toHaveCount(3);
  await expect(page.getByTestId("deliverable").getByRole("link", { name: "diagnosis.md" })).toBeVisible();
  // What was asked for leads the page, with its download.
  await expect(page.getByTestId("asked-file").getByRole("link", { name: "Download diagnosis.md" })).toBeVisible();
  // What was measured before the work stands in the proof.
  await expect(page.getByTestId("proof-baseline")).toContainText("The stock screen takes 4 s before any change.");
  await expect(page.getByTestId("proof-baseline")).not.toContainText("**");
  expect(await new AxeBuilder({ page }).analyze().then((result) => result.violations.map((violation) => violation.id))).toEqual([]);
  // The head, the tabs and what it cost stand in one place on every view; the plan and the timeline widen below the tabs only.
  await expect(page.getByRole("button", { name: "Evidence" })).toHaveCount(0);
  const frame = async (): Promise<number[]> => {
    const boxes = await Promise.all([page.getByRole("heading", { level: 1 }), page.getByRole("tablist"), page.getByTestId("goal-rail").getByText("Time at work", { exact: true })].map((part) => part.boundingBox()));
    return boxes.flatMap((box) => [Math.round(box?.x ?? -1), Math.round(box?.y ?? -1)]);
  };
  for (const size of [{ width: 1456, height: 900 }, { width: 1180, height: 760 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.getByRole("tab", { name: "Conversation" }).click();
    // From the top of the page: a reader further down than a shorter view reaches is moved by it, whatever the layout.
    await page.locator("#app-shell-content").evaluate((scroller) => { scroller.scrollTop = 0; });
    const first = await frame();
    expect(first.every((at) => at >= 0)).toBe(true);
    for (const view of ["Evidence", "Plan", "Timeline"]) {
      await page.getByRole("tab", { name: view }).click();
      await expect(page).toHaveURL(new RegExp(`view=${view.toLowerCase()}`, "u"));
      // Clicking a tab below the fold scrolled the page to reach it: measured from the top, as the first was.
      await page.locator("#app-shell-content").evaluate((scroller) => { scroller.scrollTop = 0; });
      expect(await frame(), `${view} at ${size.width}`).toEqual(first);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  // The evidence is grouped by step, the goal's own check among them; its tab is the one way to it.
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(page).toHaveURL(/view=evidence/u);
  await page.getByRole("region", { name: "The goal" }).locator("summary").first().click();
  await expect(page.getByText("Whole goal")).toBeVisible();
  expect(await new AxeBuilder({ page }).analyze().then((result) => result.violations.map((violation) => violation.id))).toEqual([]);
});

const slow = `title = "Investigate"\n[[step]]\nid = "baseline"\nagent = "worker"\nreview_by = "checker"\ngoal = """Measure.\nFIXTURE @work reply Measured."""\n[[step]]\nid = "database"\nagent = "worker"\nafter = ["baseline"]\ngoal = """Read the queries.\n${"FIXTURE @work sleep 500\n".repeat(90)}FIXTURE @work reply Read."""\n`;
/** The planner's change after the direction: the database step is done again, with new words that take a while. */
const redirected = `You are the planner.\nFIXTURE @replan json {"summary": "Look at the network instead of the queries.", "redo": [{"id": "%task:database%", "why": "The network changed, not the queries.", "goal": "Read the network logs.\\\\n${"FIXTURE @work sleep 500\\\\n".repeat(90)}FIXTURE @work reply Read."}]}\n`;

test("a person steers, pauses, resumes and stops a goal that runs: verified work is kept, and the direction reaches the work @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "plays/investigate.toml": slow, "agents/planner/prompt.md": redirected });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "investigate", inputs: {} });
  const read = () => api.query("task.get", { workspaceId: workspace.id, taskId });
  await expect.poll(async () => { const task = await read(); const database = task.subtasks.find((sub) => sub.stepId === "database"); return task.attempts.some((attempt) => attempt.taskId === database?.id && attempt.state === "running"); }, { timeout: 45_000 }).toBe(true);
  // A word fading in or out is read at part of its contrast: the page is checked at rest.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.goto(`${page.url().replace(/\/$/u, "")}/tasks/${taskId}`);
  const status = page.getByTestId("goal-status");
  await expect(status).toContainText("Running. 1 of 2 steps checked.");
  const database = page.getByTestId("step").filter({ hasText: "Database" });
  await expect(database).toContainText("Working");
  // The head says what Brain is doing at this moment, above everything else.
  await expect(page.getByTestId("goal-now")).toContainText("Now: Database · worker");

  // Steer: what is kept is said before anything is sent.
  await page.getByRole("button", { name: "Steer" }).click();
  const steer = page.getByRole("dialog", { name: "Steer this goal" });
  await expect(steer.getByTestId("steer-preview")).toContainText("1 checked step: kept unless the direction changes it.");
  await expect(steer.getByTestId("steer-preview")).toContainText("What was done outside Brain is never undone.");
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);
  await steer.getByLabel("Your direction").fill("The network changed yesterday. Concentrate on that.");
  await steer.getByRole("button", { name: "Send the direction" }).click();
  await expect(page.getByTestId("goal-activity")).toContainText("The network changed yesterday. Concentrate on that.");
  await expect(page.getByTestId("goal-activity").getByText("Direction", { exact: true })).toBeVisible();
  // The planner proposes what is kept and what is done again; nothing is changed before a person confirms.
  const change = page.getByTestId("replan");
  await expect(change).toContainText("Look at the network instead of the queries.", { timeout: 30_000 });
  await expect(change.getByTestId("replan-redo")).toContainText("Database");
  await expect(change.getByTestId("replan-redo")).toContainText("The network changed, not the queries.");
  await expect(change.getByTestId("replan-keep")).toContainText("Baseline");
  await expect(change.getByTestId("replan-effects")).toContainText("Nothing these steps did outside their sandbox.");
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);
  expect((await read()).attempts.filter((attempt) => attempt.yield === "steer")).toHaveLength(0);
  await change.getByRole("button", { name: "Make this change" }).click();
  // The running work saves and ends, then is done again with the new words; what was verified is not done again.
  await expect.poll(async () => (await read()).attempts.filter((attempt) => attempt.yield === "steer").length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await read()).attempts.some((attempt) => attempt.state === "running"), { timeout: 30_000 }).toBe(true);
  expect((await read()).attempts.filter((attempt) => attempt.kind === "work")).toHaveLength(3);

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(status).toContainText("Paused.");
  await expect(status).toHaveAttribute("data-headline", "paused", { timeout: 30_000 });
  await expect(database).toContainText("Paused");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(status).toContainText("Running.", { timeout: 30_000 });
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);

  await page.getByRole("button", { name: "Stop", exact: true }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("Finished steps and files are kept.");
  await confirm.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(status).toContainText("Stopped. 1 of 2 steps checked.");
});

const unproven = `title = "Nightly backup"\n[[step]]\nid = "validate"\nagent = "worker"\nverify = [{ file = "missing.md" }]\nmax_rounds = 1\ngoal = """Validate.\nFIXTURE @work reply Looked."""\n`;

test("a result that code could not prove is judged from what was verified, in the page's language, and passing it is said to be no check", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "plays/backup.toml": unproven });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "backup", inputs: {} });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).waitingForYou, { timeout: 45_000 }).toBe(1);
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}?lang=fr`);
  const needs = page.getByTestId("goal-needs");
  await expect(needs.getByTestId("verification")).toContainText("missing.md");
  await expect(needs.getByTestId("check-waives")).toBeVisible();
  await expect(needs).not.toContainText("Verification failed");
  await needs.getByRole("button", { name: "Accepter" }).click();
  // Done, never verified.
  await expect(page.getByTestId("goal-status")).toHaveAttribute("data-headline", "waived");
});

const ask = `title = "Ask first"\n[[step]]\nid = "ask"\nagent = "worker"\napprove = true\ngoal = """Ask.\nFIXTURE @work reply Asked."""\n`;

test("an archived goal is named in Health, is kept whole, and a person closes it for good", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const { content } = await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" });
  await workspace.write({ "plays/ask.toml": ask, "brain.toml": content.includes("[limits]") ? content.replace("[limits]", "[limits]\narchive_after_days = 1") : `${content}\n[limits]\narchive_after_days = 1\n` });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "ask" });
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).waitingForYou).toBeGreaterThan(0);
  // Two days pass with nothing happening.
  const { clock } = stack.governor.gov;
  const now = clock.nowMs.bind(clock);
  clock.nowMs = () => now() + 2 * 86_400_000;
  expect(archiveIdle(stack.governor.gov)).toBe(1);
  clock.nowMs = now;

  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.goto(`${page.url()}/settings/health`);
  const archived = page.getByTestId("archived-goals");
  await expect(archived).toContainText("1 archived goal is kept whole");
  expect((await new AxeBuilder({ page }).analyze()).violations.map((violation) => violation.id)).toEqual([]);
  await archived.getByRole("link", { name: /^Ask first/u }).click();
  await expect(page.getByTestId("goal-status")).toContainText("Stopped.");
  const kept = page.getByTestId("proof-kept");
  await expect(kept).toContainText("This goal was archived, not finished");
  await expect(page.getByRole("button", { name: "Keep the proof" })).toBeHidden();
  await page.getByRole("button", { name: "Close for good", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("cannot be brought back");
  await page.getByRole("dialog").getByRole("button", { name: "Close for good", exact: true }).click();
  await expect(kept).toContainText("kept until");
  await expect(page.getByRole("button", { name: "Close for good" })).toBeHidden();
  await expect(page.getByText("Closed for good after it was archived.").first()).toBeVisible();
});

