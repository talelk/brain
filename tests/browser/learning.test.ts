import { expect, goTo, openWorkspace, signIn, starter, test } from "./stack";

// The worker searches its way through fifteen calls; the distiller (its prompt is its script) writes that down as a skill. The distiller reads
// the worker's prompt as evidence, so the fixture runs these lines in its session too: they call only what it may call.
const busy = `You are the worker.
${Array.from({ length: 15 }, (_, at) => `FIXTURE @work tool memory.search {"query": "release notes ${at}"}`).join("\n")}
FIXTURE @work reply The release notes are tidied.
`;
const skill = "---\\nname: tidy-notes\\ndescription: How the release notes are tidied.\\n---\\n\\n1. Read every note.\\n2. Write them in order.\\n";

test("a goal that succeeds after much work is proposed as a skill, tried on that goal, and an admin adds it", async ({ page, stack }) => {
  test.setTimeout(150_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const agent = (await api.query("file.read", { workspaceId: workspace.id, path: "agents/worker/agent.toml" })).content;
  const given = agent.replace(/^tools = /mu, 'skills = ["tidy-notes"]\ntools = ');
  const call = { files: [{ path: "skills/tidy-notes/SKILL.md", content: skill.replaceAll("\\n", "\n") }, { path: "agents/worker/agent.toml", content: given }], message: "Keep how the notes are tidied", why: "It took fifteen calls." };
  await workspace.write({
    "agents/worker/prompt.md": busy,
    // A backslash is doubled: the fixture reads `\n` as a line break and `\\` as one backslash.
    "agents/distiller/prompt.md": `You are the distiller.\nFIXTURE @work tool workspace.fix ${JSON.stringify(call).replaceAll("\\", "\\\\")}\nFIXTURE @work reply **Skill**: tidy-notes.\n`,
  });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await page.getByRole("textbox", { name: "Your goal" }).fill("Tidy the release notes");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("button", { name: "Confirm plan", exact: true }).click();
  const address = page.url();

  // The goal ends checked, and leads to what Brain proposes to keep of it.
  await expect(page.getByTestId("goal-learned").getByRole("link", { name: "Brain proposes a skill from this" })).toBeVisible({ timeout: 60_000 });

  await goTo(page, "Inbox");
  await expect(page.getByText("Brain proposes a skill from Tidy the release notes").first()).toBeVisible();
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByTestId("proposal-evidence").getByRole("row").nth(1)).toContainText(/The goal that succeeded.*Passed.*Passed/u, { timeout: 60_000 });
  await detail.getByRole("button", { name: "Approve and add this skill" }).click();
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id })).snapshot.agents["worker"]?.skills, { timeout: 30_000 }).toEqual(["tidy-notes"]);

  await page.goto(address);
  // The learning goal says that the skill was added, and leads to it.
  await page.getByTestId("goal-learned").getByRole("link", { name: "What Brain kept of how this was done" }).click({ timeout: 30_000 });
  const changes = page.getByTestId("goal-changes");
  await expect(changes).toContainText("The change was made", { timeout: 30_000 });
  await expect(changes.locator('[data-kind="skill"]')).toContainText(/New skill\s*tidy-notes/u);
  await changes.getByRole("link", { name: "Open the skill: tidy-notes" }).click();
  await expect(page).toHaveURL(/\/w\/starter\/knowledge\/skills\/tidy-notes$/u);
  await expect(page.getByText("tidy-notes").first()).toBeVisible();
  // Settings holds how Brain learns, beside how it heals.
  await page.goto(`${stack.url}/w/starter/settings/general?open=running`);
  await expect(page.getByRole("group", { name: "When a goal succeeds" }).or(page.getByText("When a goal succeeds"))).toBeVisible();
});
