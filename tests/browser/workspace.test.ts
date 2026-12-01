import { expect, goTo, home, onPhone, openWorkspace, PASSWORD, signIn, starter, test } from "./stack";
import { joinPerson } from "./people";

test("an agent's prompt is edited in Settings; its file moves from the pack to the workspace, and a broken file is refused on its line", async ({ page, stack }) => {
  await starter(await stack.setUp());
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await goTo(page, "Settings");
  await page.getByRole("navigation", { name: "Parts of Settings" }).getByRole("link", { name: "Agents" }).click();
  await page.getByRole("link", { name: /^worker/u }).click();
  await expect(page.getByRole("heading", { level: 2, name: "worker" })).toBeVisible();
  await expect(page.getByText("From the pack base.")).toBeVisible();
  // The first level holds what a person changes most, in plain words; engines and the model are behind More settings, and the limits behind their line.
  const agent = page.getByRole("article", { name: "worker" });
  for (const name of ["Description", "Workspace tools", "What it may do in its sandbox", "Instructions"]) await expect(agent.getByText(name, { exact: false }).first()).toBeVisible();
  await expect(agent.getByText("Engines", { exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: "Change Turns" })).toBeHidden();
  const shown = (await page.locator("#app-shell-content").allInnerTexts()).join();
  expect(shown).not.toMatch(/\.toml|\.md\b|BRAIN_|[Nn]ative tool|[Aa]ttempt|cron|sha256/u);
  await agent.getByText("More settings", { exact: true }).click();
  await expect(agent.getByText("Engines", { exact: true })).toBeVisible();

  const prompt = page.getByRole("textbox", { name: "Instructions" });
  await prompt.fill("You are the worker. Answer in short sentences.\n");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved and committed")).toBeVisible();
  await expect(page.getByText("A file of this workspace.")).toBeVisible();

  // The same thing as files: a broken line is refused where it is, and nothing is written.
  await page.getByRole("radio", { name: "File", exact: true }).click();
  await page.getByRole("radio", { name: "agent.toml" }).click();
  const file = page.getByRole("textbox", { name: "agents/worker/agent.toml" });
  await expect(file).toHaveValue(/native/u);
  await file.fill('description = "A worker"\nengine = ["pi"]\nnative = all\n');
  await page.getByRole("button", { name: "Save" }).click();
  const problem = page.getByRole("listitem").filter({ hasText: "not valid TOML" });
  await expect(problem).toContainText("3");
  await expect(page.getByRole("alert").filter({ hasText: "Nothing was saved" })).toBeVisible();
  // Nothing was written: the file as the pack gave it is still what Settings reads back.
  await page.reload();
  await page.getByRole("radio", { name: "File", exact: true }).click();
  await page.getByRole("radio", { name: "agent.toml" }).click();
  await expect(page.getByRole("textbox", { name: "agents/worker/agent.toml" })).toHaveValue(/native = "all"/u);
});

test("Settings of all workspaces ask which one, a section is one choice on a phone, and every part reads without jargon @phone", async ({ page, stack }) => {
  await starter(await stack.setUp());
  await signIn(page, stack);
  await goTo(page, "Settings");
  await page.getByRole("list", { name: "Workspaces" }).getByRole("link", { name: /Starter/u }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  const section = async (name: string): Promise<void> => {
    if (onPhone(page)) await page.getByRole("combobox", { name: "Section" }).selectOption({ label: name });
    else await page.getByRole("navigation", { name: "Parts of Settings" }).getByRole("link", { name }).click();
  };
  /** Words of the machinery that no screen shows before a person asks for details. */
  const jargon = /BRAIN_|[Nn]ative tool|[Aa]ttempts?\b|[Cc]ron|sha256:|\.toml|\.sh\b/u;
  for (const name of ["General", "Agents", "Team", "Tools", "Projects", "People and secrets", "Health"]) {
    await section(name);
    await page.waitForLoadState("networkidle");
    expect((await page.locator("#app-shell-content").allInnerTexts()).join(), name).not.toMatch(jargon);
    expect(await page.evaluate(() => { const place = document.getElementById("app-shell-content"); return place !== null && place.scrollWidth <= place.clientWidth; }), name).toBe(true);
  }
  // A project list with nothing in it says what a project is and offers one thing to do.
  await section("Projects");
  await expect(page.getByTestId("empty")).toContainText("No project yet");
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
  await page.getByRole("button", { name: "Add a project" }).click();
  await page.getByRole("textbox", { name: /^Repository/u }).fill("https://github.com/acme/shop.git");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved and committed")).toBeVisible();
  // What a runner has is told to an admin who asks for it.
  await section("Health");
  await expect(page.getByTestId("host-commands")).toBeHidden();
  await page.getByText("Details", { exact: true }).first().click();
  await expect(page.getByTestId("host-commands")).toBeVisible();
});

test("Settings shows how long results are kept, and asks before anything is deleted sooner", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await goTo(page, "Settings");
  const retention = page.getByTestId("retention");
  const kept = async (): Promise<string> => (await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" })).content;
  await expect(retention.getByLabel("Keep logs and files (days)")).toHaveValue("7");
  await expect(retention.getByLabel("Keep proofs and their files (days)")).toHaveValue("365");
  // Longer is saved at once.
  await retention.getByLabel("Keep logs and files (days)").fill("30");
  await retention.getByRole("button", { name: "Save" }).click();
  await expect.poll(kept).toContain("bytes_days = 30");
  // Shorter is asked about first: saying no leaves the file as it is.
  await retention.getByLabel("Keep proofs and their files (days)").fill("90");
  await retention.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("dialog")).toContainText("Proofs of goals that ended more than 90 days ago");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  expect(await kept()).not.toContain("proof_days");
  await retention.getByRole("button", { name: "Save" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Keep for less time" }).click();
  await expect.poll(kept).toContain("proof_days = 90");
});

test("a person who may not change a workspace is offered no way to, and no comparison of its packs", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const admin = await api.command("workspace.create", { name: "Brain admin", slug: "brain-admin", packs: ["base", "platform"], platform: "admin" });
  // A new release of base: Starter, on the shipped version, can update.
  await api.command("file.write", { workspaceId: admin.workspaceId, files: [{ path: "packs/base/io.github.talelk.brain/tools/style.lint/tool.toml", content: 'description = "Lints."\neffect = "read"\nneeds = ["bash"]\n' }, { path: "packs/base/io.github.talelk.brain/tools/style.lint/run.sh", content: "#!/bin/sh\ncat\n" }, { path: "packs/base/io.github.talelk.brain/tools/style.lint/test.sh", content: "#!/bin/sh\necho ok\n" }] });
  await api.command("pack.release", { workspaceId: admin.workspaceId, name: "base" });
  await joinPerson(stack, api, "mina@example.com", "Mina Roy", { workspaces: [{ workspaceId: workspace.id, role: "member" }] });
  await page.goto(stack.url);
  await page.getByLabel("Email").fill("mina@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(page)).toBeVisible();
  await page.goto(`${stack.url}/w/starter/settings`);
  await expect(page.getByText("Update available").first()).toBeVisible();
  for (const name of ["Compare", "Update to v1", "Save", "Share", "New agent"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(page.getByText("Add a model")).toHaveCount(0);
});

test("Settings fit a phone: the limits open from one line, every value and Change button within reach, and the page does not scroll sideways @phone", async ({ page, stack }) => {
  await starter(await stack.setUp());
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/settings/general`);
  // Closed at first: one line that says how many limits are set.
  const change = page.locator('[data-limit="goal.elapsed_time"]').getByRole("button", { name: "Change Elapsed time of a goal" });
  await expect(change).toBeHidden();
  await page.getByText(/^Limits: /u).click();
  await expect(change).toBeVisible();
  for (const button of await page.locator("[data-limit] button").all()) {
    const box = await button.boundingBox();
    expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= (page.viewportSize()?.width ?? 0)).toBe(true);
  }
  await change.click();
  await expect(page.locator('[data-limit="goal.elapsed_time"] input')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("the models an agent chooses among are ordered with the keyboard, which keeps its place and says each move", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const { content } = await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" });
  await workspace.write({
    "brain.toml": `${content}\n[[model]]\nname = "small"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-small"\n`,
    "agents/worker/agent.toml": 'description = "Does the work."\nengine = ["pi"]\n[routing]\nmodels = ["small", "main"]\n',
    "agents/worker/prompt.md": "You do the work.\n",
  });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  await goTo(page, "Settings");
  await page.getByRole("navigation", { name: "Parts of Settings" }).getByRole("link", { name: "Agents" }).click();
  await page.getByRole("link", { name: /^worker/u }).click();
  await page.getByRole("article", { name: "worker" }).getByText("More settings", { exact: true }).click();
  const models = page.getByTestId("route-models").getByRole("listitem");
  await expect(models).toHaveText([/^1\s*small/u, /^2\s*main/u]);
  // Pressing the arrow keeps the focus with the model that moved, on the arrow that can still move it, and says where it stands now.
  await page.getByRole("button", { name: "Move small down (dearer)" }).focus();
  await page.keyboard.press("Enter");
  await expect(models).toHaveText([/^1\s*main/u, /^2\s*small/u]);
  await expect(page.getByRole("button", { name: "Move small up (cheaper)" })).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: "small is now number 2 of 2." })).toBeAttached();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Move small down (dearer)" })).toBeFocused();
});
