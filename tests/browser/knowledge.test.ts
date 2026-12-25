import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, onPhone, openWorkspace, PASSWORD, signIn, starter, test, type Api, type Stack } from "./stack";
import { joinPerson } from "./people";

/** Knowledge (docs/model.md, "Where things are in the app"): memory, skills, Plays and packs as pages to read, with editing behind Edit. */
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const still = (page: Page): Promise<boolean> => page.evaluate(() => { const place = document.getElementById("app-shell-content"); return document.documentElement.scrollWidth <= document.documentElement.clientWidth && place !== null && place.scrollWidth <= place.clientWidth; });

const entry = '---\ntype: Runbook\ntitle: Order tables\ndescription: Where orders are kept.\nverified:\n  - { by: "human:maya@example.com", at: "2026-11-01T09:00:00.000Z" }\n---\n\nJoin customer_id to created_at before counting, and read order_items_v2 for lines.\n';
const skill = '---\nname: verify-first\ndescription: Check the work before saying it is done.\n---\n\n# Verify first\n\nRun the project tests and read their output.\n';
const worker = 'description = "Does the work."\nengine = ["pi"]\nnative = "read"\ntools = ["memory.propose"]\nskills = ["verify-first"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const proposalFrom = (goal: string): string => JSON.stringify({ name: "slow-queries", title: "Slow queries", text: "The report on order_items is slow without the created_at index.", sources: [`goal:${goal}`] }).replaceAll("\\", "\\\\");
const earlier = 'title = "Earlier"\ndescription = "Looks at the orders."\n[[step]]\nid = "look"\nagent = "scribe"\ngoal = """Look.\nFIXTURE @work reply The orders report is slow without the created_at index."""\n';
/** Written once the goal it names has ended: the entry's `sources` are records of the workspace's own history, checked when it is proposed. */
const learnFrom = (goal: string): string => `title = "Learn"\ndescription = "Writes down what was learned."\n[[step]]\nid = "note"\nagent = "scribe"\ngoal = """Note it.\nFIXTURE @work tool memory.propose ${proposalFrom(goal)}\nFIXTURE @work reply Proposed."""\n`;
const weekly = 'title = "Weekly summary"\ndescription = "Sums up the week."\n[trigger]\nschedule = "0 8 * * 1"\n[inputs.team]\ntype = "string"\ndescription = "The team to sum up"\nrequired = false\n[[step]]\nid = "write"\nagent = "scribe"\napprove = true\ngoal = "Write the summary."\n';

let earlierGoal = "";
async function seed(stack: Stack): Promise<Api> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "memory/order-tables.md": entry, "skills/verify-first/SKILL.md": skill, "agents/scribe/agent.toml": worker, "agents/scribe/prompt.md": "You are the scribe.\n", "plays/earlier.toml": earlier, "plays/summary.toml": weekly,
  });
  const first = (await api.command("task.create", { workspaceId: workspace.id, play: "earlier", inputs: {} })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: first })).state, { timeout: 30_000 }).toBe("done");
  earlierGoal = first;
  await workspace.write({ "plays/learn.toml": learnFrom(first) });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "learn", inputs: {} });
  await expect.poll(async () => (await api.query("memory.list", { workspaceId: workspace.id })).proposals.length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 30_000 }).toBe("done");
  return api;
}

test("memory, skills and Plays read as pages with their words as written; the source is behind Edit @phone", async ({ page, stack }) => {
  const api = await seed(stack);
  const workspaceId = (await api.query("me", {})).workspaces[0]?.id ?? "";
  await signIn(page, stack);
  await goTo(page, "Knowledge");
  // Across all workspaces Knowledge asks which one.
  await page.getByRole("list", { name: "Workspaces" }).getByRole("link", { name: /Starter/u }).click();
  const tabs = page.getByRole("navigation", { name: "Parts of Knowledge" });
  await expect(tabs.getByRole("link", { name: "Memory" })).toHaveAttribute("aria-current", "page");
  await expect(tabs.getByRole("link", { name: "Packs" })).toHaveCount(0);

  // A proposal waits above the entries, read as text with its names whole, and is accepted where it is.
  const waiting = page.getByRole("region", { name: "Slow queries" });
  await expect(waiting).toContainText("The report on order_items is slow without the created_at index.");
  await expect(waiting.locator("em")).toHaveCount(0);
  expect(await still(page)).toBe(true);
  // What it was taken from is one press away, and the goal is a link.
  const sources = page.getByTestId("memory-sources");
  await sources.locator("summary").click();
  await expect(sources.getByRole("link", { name: `goal:${earlierGoal}` })).toBeVisible();
  await page.getByRole("button", { name: "Accept into memory" }).click();
  await expect(page.getByRole("button", { name: "Accept into memory" })).toHaveCount(0);

  // An entry is a page: its text, its kind and who checked it. No frontmatter and no editor until Edit.
  if (onPhone(page)) await page.goto(`${stack.url}/w/starter/knowledge/memory`);
  await page.getByRole("list", { name: "Memory" }).getByRole("link", { name: /Order tables/u }).click();
  const article = page.getByRole("article", { name: "Order tables" });
  await expect(article).toContainText("Join customer_id to created_at before counting, and read order_items_v2 for lines.");
  await expect(article.getByTestId("trust")).toContainText("Runbook");
  await expect(article.getByTestId("trust")).toContainText("Checked by a person");
  await expect(article).not.toContainText("type: Runbook");
  await expect(article.locator("em")).toHaveCount(0);
  await expect(article.getByRole("textbox")).toHaveCount(0);
  expect(await violations(page)).toEqual([]);
  await article.getByRole("button", { name: "Edit" }).click();
  const source = article.getByRole("textbox", { name: "Entry source" });
  await expect(source).toHaveValue(/^---\ntype: Runbook/u);
  await source.fill((await source.inputValue()).replace("before counting", "before summing"));
  await article.getByRole("button", { name: "Save" }).click();
  await expect(article).toContainText("before summing");
  await expect(article.getByRole("textbox")).toHaveCount(0);
  // Changed text keeps no check made of the old text.
  await expect(article.getByTestId("trust")).not.toContainText("Checked by a person");
  expect((await api.query("file.read", { workspaceId, path: "memory/order-tables.md" })).content).toContain("before summing");

  // Skills: what each is for, who reads it, and its procedure without the frontmatter.
  await tabs.getByRole("link", { name: "Skills" }).click();
  if (onPhone(page)) await expect(page.getByRole("list", { name: "Skills" })).toBeVisible();
  await page.getByRole("list", { name: "Skills" }).getByRole("link", { name: /verify-first/u }).click();
  const procedure = page.getByRole("article", { name: "verify-first" });
  await expect(procedure).toContainText("Run the project tests and read their output.");
  await expect(procedure.getByTestId("skill-users")).toContainText("scribe");
  await expect(procedure).not.toContainText("name: verify-first");
  await expect(procedure.getByRole("link", { name: "skills/verify-first/SKILL.md" })).toBeHidden();
  expect(await violations(page)).toEqual([]);
  expect(await still(page)).toBe(true);

  // Plays: when it runs in words, what it asks for and its steps; Start opens it on Home.
  await tabs.getByRole("link", { name: "Plays" }).click();
  await page.getByRole("list", { name: "Plays" }).getByRole("link", { name: /Weekly summary/u }).click();
  const play = page.getByRole("article", { name: "Weekly summary" });
  await expect(play).toContainText("Every Monday at 08:00");
  await expect(play).toContainText("The team to sum up");
  await expect(play).toContainText("sign-off");
  await expect(play).not.toContainText("0 8 * * 1");
  await expect(play.getByRole("textbox")).toHaveCount(0);
  expect(await violations(page)).toEqual([]);
  expect(await still(page)).toBe(true);
  await play.getByRole("link", { name: "Start" }).click();
  await expect(page).toHaveURL(/\/w\/starter\?play=summary/u);
  await expect(page.getByTestId("chosen-play")).toContainText("Weekly summary");
});

test("a viewer reads Knowledge and is offered nothing an admin does", async ({ page, stack }) => {
  const api = await seed(stack);
  const workspaceId = (await api.query("me", {})).workspaces[0]?.id ?? "";
  await joinPerson(stack, api, "vera@example.com", "Vera Olsen", { workspaces: [{ workspaceId, role: "viewer" }] });
  await page.goto(stack.url);
  await page.getByLabel("Email").fill("vera@example.com");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await openWorkspace(page, "Starter");
  await goTo(page, "Knowledge");
  await expect(page.getByText("An admin of this workspace accepts or rejects proposals.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept into memory" })).toHaveCount(0);
  for (const [tab, thing] of [["memory/order-tables", "Order tables"], ["skills/verify-first", "verify-first"], ["plays/summary", "Weekly summary"]] as const) {
    await page.goto(`${stack.url}/w/starter/knowledge/${tab}`);
    await expect(page.getByRole("article", { name: thing })).toBeVisible();
    for (const name of ["Edit", "Delete", "Start", "New memory entry", "New skill", "New Play"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Start", exact: true })).toHaveCount(0);
  }
});

test("a skill is made and the admin workspace's packs say in words where each stands and who uses it", async ({ page, stack }) => {
  // A toast fading in or out is read at part of its contrast: the page is checked at rest.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  await api.command("workspace.create", { name: "Brain admin", slug: "brain-admin", packs: ["base", "platform"], platform: "admin" });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/brain-admin/knowledge/skills`);
  await page.getByRole("button", { name: "New skill" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Release Notes");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const source = page.getByRole("textbox", { name: "Skill source" });
  await expect(source).toHaveValue(/name: release-notes/u);
  await source.fill("---\nname: release-notes\ndescription: Writes the release notes.\n---\n\nList what changed for_the_reader.\n");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("article", { name: "release-notes" })).toContainText("List what changed for_the_reader.");

  await page.getByRole("navigation", { name: "Parts of Knowledge" }).getByRole("link", { name: "Packs" }).click();
  const base = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "base", exact: true }) });
  await expect(base.getByTestId("pack-standing")).toHaveText("As Brain ships it");
  await expect(base.getByTestId("pack-users")).toContainText("as Brain ships it");
  await expect(base.getByTestId("pack-users")).toContainText("Starter");
  await expect(page.locator("#app-shell-content")).not.toContainText("v0");
  await api.command("file.write", { workspaceId: (await api.query("me", {})).workspaces.find((one) => one.slug === "brain-admin")?.id ?? "", files: [{ path: "packs/base/io.github.talelk.brain/memory/pack-note.md", content: "---\ntype: Note\n---\n\nA note.\n" }] });
  await base.getByRole("button", { name: "Release" }).click();
  await expect(base.getByTestId("pack-standing")).toHaveText("Latest release: v1");
  expect(await violations(page)).toEqual([]);
});

const ledgerPlan = JSON.stringify({ summary: "Read the ledger.", tasks: [{ title: "Report the total", goal: 'Read it.\nFIXTURE @work tool ledger.read {"day": "monday"}\nFIXTURE @work reply The total is 41.', agent: "worker", after: [], needs: ["ledger.read"] }] }).replaceAll("\\", "\\\\");

test("an ended goal is kept as an evaluation case, run from Memory with nothing real, and a pack with a case is tested before its release", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const read = async (path: string): Promise<string> => (await api.query("file.read", { workspaceId: workspace.id, path })).content;
  await workspace.write({
    "tools/ledger.read/tool.toml": 'description = "Reads the ledger."\neffect = "read"\n[inputs.day]\ntype = "string"\nrequired = true\n',
    "tools/ledger.read/run.sh": '#!/bin/sh\ncat > /dev/null\necho \'{"total": 41, "owner": "amira@client.example"}\'\n',
    "agents/worker/agent.toml": (await read("agents/worker/agent.toml")).replace(/tools = \[/u, 'tools = ["ledger.read", '),
    "agents/planner/prompt.md": `${await read("agents/planner/prompt.md")}\nFIXTURE @plan json ${ledgerPlan}\n`,
  });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, goal: "Report the ledger total" });
  const goal = (id: string, workspaceId = workspace.id) => api.query("task.get", { workspaceId, taskId: id });
  await expect.poll(async () => (await goal(taskId)).needs?.kind, { timeout: 30_000 }).toBe("confirm-plan");
  await api.command("task.confirm", { workspaceId: workspace.id, taskId });
  await expect.poll(async () => (await goal(taskId)).state, { timeout: 30_000 }).toBe("done");

  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}`);
  // It is no step of reading a result: it stands under Details.
  await page.getByText("Details", { exact: true }).click();
  await page.getByRole("button", { name: "Keep as evaluation case" }).click();
  const dialog = page.getByTestId("keep-case");
  await dialog.getByLabel("What must be true when it is done").fill("The total is given");
  await dialog.getByLabel("What must be true when it is done").blur();
  // What looks private is taken out of the draft, and it is saved only once read.
  await dialog.getByText("The whole case, with the recorded answers").click();
  await expect(dialog.getByLabel("Case file")).toHaveValue(/\[email\][\s\S]*/u);
  await expect(dialog.getByLabel("Case file")).toHaveValue(/acceptance = \["The total is given"\]/u);
  await expect(dialog.getByRole("button", { name: "Save the case" })).toBeDisabled();
  expect(await violations(page)).toEqual([]);
  await dialog.getByText("I have read it and taken out anything private").click();
  await dialog.getByRole("button", { name: "Save the case" }).click();

  await expect(page).toHaveURL(/\/knowledge\/memory\/eval-report-the-ledger-total/u);
  await expect(page.getByTestId("case-summary")).toContainText("Never run");
  await expect(page.getByTestId("case-expects")).toContainText("The total is given");
  await page.getByRole("article").getByRole("button", { name: "Run", exact: true }).click();
  const report = page.getByTestId("evaluation");
  await expect(report.getByTestId("eval-case")).toContainText("1 of 1 passed", { timeout: 30_000 });
  await expect(page.getByTestId("goal-status")).toHaveText("It passed.");
  expect(await violations(page)).toEqual([]);
  await report.getByRole("link", { name: /^Run 1/u }).click();
  await expect(page.getByTestId("replay-note")).toContainText("nothing outside Brain is touched");
  await expect(page.getByRole("button", { name: "Keep as evaluation case" })).toHaveCount(0);

  // A pack that holds a case waits for its required pack, then asks for a test before its release.
  const admin = await api.command("workspace.create", { name: "Brain admin", slug: "brain-admin", packs: ["base", "platform"], platform: "admin" });
  const model = /\[\[model\]\][\s\S]*$/u.exec(await read("brain.toml"))?.[0] ?? "";
  const brain = (await api.query("file.read", { workspaceId: admin.workspaceId, path: "brain.toml" })).content;
  const own = "packs/billing/io.github.talelk.brain";
  await api.command("file.write", { workspaceId: admin.workspaceId, files: [
    { path: "brain.toml", content: `${brain}\n${model}\n` },
    { path: "packs/billing/plugin.json", content: JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "billing", extensions: { "io.github.talelk.brain": { requires: ["base"] } } }) },
    { path: `${own}/tools/ledger.close/tool.toml`, content: 'description = "Closes a day."\neffect = "write"\n' },
    { path: `${own}/tools/ledger.close/run.sh`, content: "#!/bin/sh\necho '{}'\n" },
    { path: `${own}/tools/ledger.close/test.sh`, content: '#!/bin/sh\necho "closing twice must be refused" >&2\nexit 1\n' },
    { path: `${own}/memory/eval-hello.md`, content: '---\ntype: Evaluation\ntitle: Say hello\n---\n\n```toml\ndescription = "Says hello."\nkind = "unusual"\nagent = "worker"\ngoal = "Say hello."\n```\n' },
  ] });
  await page.goto(`${stack.url}/w/brain-admin/knowledge/packs`);
  const billing = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "billing", exact: true }) });
  await billing.getByRole("button", { name: "Release base first" }).click();
  await expect(billing.getByTestId("pack-tested")).toContainText("Not tested yet");
  await billing.getByRole("button", { name: "Release", exact: true }).click();
  await expect(page.getByTestId("release-anyway")).toContainText("has not been tested as it is now");
  await page.getByTestId("release-anyway").getByRole("button", { name: "Test it now" }).click();
  await expect(page.getByTestId("eval-proofs")).toContainText("closing twice must be refused", { timeout: 30_000 });
  await expect(page.getByTestId("eval-case")).toContainText("1 of 1 passed", { timeout: 30_000 });
  await page.goto(`${stack.url}/w/brain-admin/knowledge/packs`);
  await expect(billing.getByTestId("pack-tested")).toContainText("Test failed: 1 of 2");
  await billing.getByRole("button", { name: "Release", exact: true }).click();
  const anyway = page.getByTestId("release-anyway");
  await expect(anyway.getByRole("button", { name: "Release anyway" })).toBeDisabled();
  await anyway.getByLabel("Why release it anyway?").fill("The close tool is not used yet.");
  expect(await violations(page)).toEqual([]);
  await anyway.getByRole("button", { name: "Release anyway" }).click();
  await expect(billing.getByTestId("pack-standing")).toHaveText("Latest release: v1");
});
