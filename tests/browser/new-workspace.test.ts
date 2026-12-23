import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { joinPerson } from "./people";
import { EMAIL, expect, home, PASSWORD, signIn, switchTo, test } from "./stack";

test("a workspace is made from a pack and its first goal is started", async ({ page, stack }) => {
  await stack.setUp();
  await signIn(page, stack);
  await switchTo(page, "New workspace");
  await expect(page.getByRole("heading", { level: 1, name: "New workspace" })).toBeVisible();

  await page.getByRole("textbox", { name: /^Name/u }).fill("Customer care");
  // The address is made from the name and kept out of the way until the person asks to change it.
  await expect(page.getByTestId("address-preview")).toContainText("/w/customer-care");
  await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveCount(0);
  // One page: the name, what it is for, its packs, and if wished a repository and a model.
  await page.getByRole("textbox", { name: "What is it for?" }).fill("Answers our customers.");
  await page.getByRole("checkbox", { name: /customer-operations/u }).check();
  await expect(page.getByRole("textbox", { name: /^Code repository/u })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Model name" })).toBeVisible();
  await page.getByRole("button", { name: "Create the workspace" }).click();

  // The last step says what would stop its work, with the way to put it right, and offers to set it up in plain words once a model answers.
  await expect(page.getByTestId("made")).toContainText(/Customer care.? is created/u);
  await expect(page).toHaveURL(/\/new\?made=customer-care$/u);
  await expect(page.getByTestId("readiness")).toContainText("No model is connected");
  await expect(page.getByTestId("readiness").getByRole("link", { name: /^Fix: No model is connected/u })).toHaveAttribute("href", "/w/customer-care/settings/general?open=models");
  await page.getByRole("link", { name: "Open the workspace" }).click();

  // The new workspace is open on its Home, with the pack's Plays to start from.
  await expect(page.getByRole("button", { name: "Workspace shown: Customer care" })).toBeVisible();
  await expect(page).toHaveURL(/\/w\/customer-care/u);
  await expect(page.getByRole("heading", { name: "Connect a model" })).toBeVisible();
  await page.getByLabel("Address").fill("http://127.0.0.1:9/v1");
  await page.getByLabel("Model name").fill("fixture-model");
  await page.getByRole("button", { name: "Connect the model" }).click();
  await expect(page.getByTestId("sample-model")).toContainText("main (fixture-model)");
  await expect(page.getByTestId("suggested")).toContainText("Handle a customer request");

  await page.getByRole("textbox", { name: "Your goal" }).fill("Answer the customer who asked where their invoice is");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Answer the customer who asked where their invoice is" })).toBeVisible();
  await expect(page.getByText("Confirm the plan").first()).toBeVisible();
});

test("a workspace with no model asks for one in the place of the goal box, and one given when it is made is enough", async ({ page, stack }) => {
  const api = await stack.setUp();
  const made = await api.command("workspace.create", { name: "Plain", packs: ["base"] });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/${made.slug}`);
  await expect(page.getByTestId("connect-model")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Your goal" })).toHaveCount(0);

  await page.goto(`${stack.url}/new`);
  await page.getByRole("textbox", { name: /^Name/u }).fill("With a model");
  await page.getByRole("textbox", { name: "Model address" }).fill("http://127.0.0.1:9/v1");
  await page.getByRole("textbox", { name: "Model name" }).fill("given-model");
  await page.getByRole("button", { name: "Create the workspace" }).click();
  await expect(page.getByRole("textbox", { name: "What should change" })).toBeVisible();
  await expect(page.getByTestId("readiness")).toContainText("The model main (given-model) is not answering.");
  await page.getByRole("link", { name: "Open the workspace" }).click();
  await expect(page).toHaveURL(/\/w\/with-a-model/u);
  await expect(page.getByRole("textbox", { name: "Your goal" })).toBeFocused();
  await expect(page.getByTestId("sample-model")).toContainText("main (given-model)");
  await expect(page.getByTestId("connect-model")).toHaveCount(0);
});

test("a workspace with no model of its own uses the admin workspace's model and does not ask for one", async ({ page, stack }) => {
  const api = await stack.setUp();
  const hub = await api.command("workspace.create", { name: "Hub", packs: ["base"], platform: "admin" });
  await api.command("file.write", { workspaceId: hub.workspaceId, files: [{ path: "brain.toml", content: 'name = "Hub"\nplatform = "admin"\npacks = ["base"]\n[[model]]\nname = "shared"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "shared-model"\n' }], message: "A model" });
  const made = await api.command("workspace.create", { name: "Plain two", packs: ["base"] });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/${made.slug}`);
  await expect(page.getByTestId("sample-model")).toContainText("shared (shared-model)");
  await expect(page.getByText("uses the model of hub")).toBeVisible();
  await expect(page.getByTestId("connect-model")).toHaveCount(0);
});

test("a name that makes an address a workspace already has is refused while typing; the optional URLs fill the project and the folder remote", async ({ page, stack }) => {
  const api = await stack.setUp();
  await api.command("workspace.create", { name: "Café Réseau", packs: ["base"] });
  await signIn(page, stack);
  await page.goto(`${stack.url}/new`);
  await page.getByRole("textbox", { name: /^Name/u }).fill("CAFE reseau");
  await expect(page.getByText("A workspace already has the address cafe-reseau. Change the name.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create the workspace" })).toBeDisabled();

  await page.getByRole("textbox", { name: /^Name/u }).fill("Corner shop");
  await expect(page.getByText("A workspace already has the address")).toHaveCount(0);
  await page.getByRole("button", { name: "Change the address" }).click();
  // The workspace's address, asked for now, is empty: it follows the name.
  await expect(page.getByRole("textbox", { name: "Address", exact: true })).toHaveValue("");

  // One repository field: the name and branch are inferred, and write access is one switch, on until turned off.
  await page.getByRole("textbox", { name: /^Code repository/u }).fill("http://127.0.0.1:9/acme/billing-api.git");
  await expect(page.getByTestId("inferred-project")).toContainText("billing-api");
  await page.getByText("Let agents open pull requests", { exact: true }).click();
  await page.getByText("More settings", { exact: true }).click();
  await page.getByRole("textbox", { name: /^Git remote/u }).fill("http://127.0.0.1:9/acme/corner-shop-files.git");
  await page.getByRole("button", { name: "Create the workspace" }).click();
  await expect(page).toHaveURL(/\/new\?made=corner-shop$/u);

  const made = (await api.query("me", {})).workspaces.find((workspace) => workspace.slug === "corner-shop");
  const text = (await api.query("file.read", { workspaceId: made?.id ?? "", path: "brain.toml" })).content;
  expect(text).toContain('name = "billing-api"');
  expect(text).toContain('access = "read"');
  expect(text).toContain("[git]");
  expect(text).toContain('remote = "http://127.0.0.1:9/acme/corner-shop-files.git"');
});

test("the other forms infer what can be inferred: file names from titles, step ids from agents, no defaults in the file", async ({ page, stack }) => {
  const api = await stack.setUp();
  const made = await api.command("workspace.create", { name: "Forms", packs: ["base"] });
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/${made.slug}/settings/agents`);
  await page.getByRole("button", { name: "New agent" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Release Manager");
  // Where the file goes is a detail.
  await expect(page.getByTestId("file-preview")).toBeHidden();
  await page.getByText("Details", { exact: true }).click();
  await expect(page.getByTestId("file-preview")).toContainText("agents/release-manager/agent.toml");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page).toHaveURL(/settings\/agents\/release-manager/u);
  await page.getByRole("textbox", { name: /^Description/u }).first().fill("Prepares a release.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved")).toBeVisible();
  const agent = (await api.query("file.read", { workspaceId: made.workspaceId, path: "agents/release-manager/agent.toml" })).content;
  expect(agent).not.toContain("turns");
  expect(agent).not.toContain("tokens");

  await page.goto(`${stack.url}/w/${made.slug}/knowledge/plays`);
  await page.getByRole("button", { name: "New Play" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Weekly report");
  await expect(page.getByTestId("file-preview")).toContainText("plays/weekly-report.toml");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("textbox", { name: /^Title/u })).toHaveValue("Weekly report");
  await expect(page.getByTestId("step-id").first()).toContainText("answerer");

  // Save goes to a field that has nothing in it, and sends nothing; a refusal is listed beside Save.
  const save = page.getByRole("button", { name: "Save", exact: true });
  const title = page.getByRole("textbox", { name: /^Title/u });
  let sent = 0;
  page.on("request", (request) => { if ((request.postData() ?? "").includes('"file.write"')) sent += 1; });
  await title.fill("");
  await save.click();
  await expect(title).toBeFocused();
  expect(sent).toBe(0);
  await title.fill("Weekly report");
  await page.getByText("Check, sign-off and conditions").first().click();
  await page.getByRole("textbox", { name: "Run only if" }).fill("steps.nothing.result.ok == true");
  await save.click();
  const refused = page.getByRole("alert").filter({ hasText: "Nothing was saved" });
  await expect(refused).toContainText("plays/weekly-report.toml");
  await expect(refused.getByRole("listitem").first()).toBeInViewport();
});

const advisories = 'description = "Reads the security advisories of the dependencies."\neffect = "read"\nneeds = ["bash"]\nnetwork = ["api.osv.dev"]\nsecrets = ["advisories-token"]\n[inputs.project]\ntype = "string"\n';
const checker = 'description = "Checks dependencies and proposes pull requests."\nnative = "all"\ntools = ["advisories.read", "git.open-pr"]\n[limits]\nspend_usd = 0.5\n';
const daily = 'title = "Daily dependency check"\n[trigger]\nschedule = "0 7 * * *"\n[[step]]\nid = "check"\nagent = "dependency-checker"\ngoal = "Check every project."\n';
/** What the workspace builder proposes: its prompt is its script on the fixture engine. */
const proposal = (extra: ReadonlyArray<{ path: string; content: string }> = []): string => `You are the workspace builder.\nFIXTURE @work tool workspace.fix ${JSON.stringify({
  message: "Check dependencies every morning", why: "A new agent checks the dependencies every day and proposes pull requests without merging them.",
  files: [
    { path: "agents/dependency-checker/agent.toml", content: checker }, { path: "agents/dependency-checker/prompt.md", content: "You check dependencies. Never merge.\n" },
    { path: "tools/advisories.read/tool.toml", content: advisories }, { path: "tools/advisories.read/run.sh", content: "#!/bin/sh\necho {}\n" }, { path: "tools/advisories.read/test.sh", content: "#!/bin/sh\necho 'advisories.read: ok'\n" },
    { path: "plays/daily-check.toml", content: daily }, ...extra,
  ],
}).replaceAll("\\", "\\\\")}\nFIXTURE @work read .workspace/brain.toml\nFIXTURE @work reply I propose a daily dependency check, from these settings: %last%\n`;
const accessible = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical").map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);

test("an admin sets a workspace up in plain words: a preview of what changes, asked for changes, rejected, and approved @phone", async ({ page, stack }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const made = await api.command("workspace.create", { name: "Watch", packs: ["base"], model: { name: "main", provider: "openai-compatible", url: "http://127.0.0.1:9/v1", model: "fixture-model" } });
  await api.command("file.write", { workspaceId: made.workspaceId, files: [{ path: "agents/workspace-builder/prompt.md", content: proposal() }] });
  await signIn(page, stack);
  const request = "Create a daily agent that checks dependencies and proposes pull requests";
  const propose = async (): Promise<void> => {
    await page.goto(`${stack.url}/w/${made.slug}`);
    // Typed on Home, an admin's words that ask for a change are taken for one, and the box shows what it will do before it starts.
    await page.getByRole("textbox", { name: "Your goal" }).fill(request);
    await expect(page.getByTestId("understood")).toContainText("Change how this workspace works · It asks to change how this workspace works.");
    await page.getByRole("button", { name: "Propose the change" }).click();
    await expect(page.getByTestId("change-preview")).toBeVisible({ timeout: 60_000 });
  };
  await propose();

  // The set-up is a conversation: the admin's request, then Brain's turn with the preview of what changes, then the decision.
  const turns = page.getByTestId("setup-turns");
  await expect(turns.getByTestId("surface-turn").first()).toContainText(request);
  await expect(turns.getByTestId("surface-turn").first()).toHaveAttribute("data-role", "you");
  await expect(turns.getByTestId("change-preview")).toBeVisible();
  await expect(turns).toHaveAttribute("data-surface", /^(light|library)$/u);

  // The preview names the agent, the tool with its effect, hosts and secrets, the Play and when it runs next.
  const item = (kind: string) => page.getByTestId("change-preview").locator(`[data-kind="${kind}"]`);
  await expect(item("agent")).toContainText(/New agent\s*dependency-checker/u);
  await expect(item("agent")).toContainText("git.open-prchanges something");
  await expect(item("tool")).toContainText(/New tool\s*advisories\.read/u);
  await expect(item("tool")).toContainText("reads only");
  await expect(item("tool")).toContainText("api.osv.dev");
  await expect(item("tool").getByTestId("preview-secret")).toContainText("advisories-tokennot set");
  await expect(item("tool").getByRole("link", { name: "Set it" })).toHaveAttribute("href", `/w/${made.slug}/settings/people`);
  await expect(item("play")).toContainText(/New Play\s*Daily dependency check/u);
  await expect(item("schedule")).toContainText("Every day at 07:00");
  await expect(item("schedule").getByTestId("next-times").getByRole("listitem")).toHaveCount(3);
  await expect(page.getByText("FIXTURE @work tool workspace.fix").first()).toBeHidden();
  await page.getByText("Show the exact changes").click();
  await expect(page.getByText("agents/dependency-checker/agent.toml").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve and make the change" })).toBeEnabled({ timeout: 60_000 });
  expect(await accessible(page)).toEqual([]);

  // Asking for changes sends the person's words back to the agent.
  await page.getByRole("button", { name: "Ask for changes" }).click();
  await expect(page.getByRole("button", { name: "Send and revise" })).toBeDisabled();
  await page.getByRole("textbox", { name: "What should be different" }).fill("On weekdays only");
  await page.getByRole("button", { name: "Send and revise" }).click();
  await expect.poll(async () => (await api.query("approvals.list", { workspaceId: made.workspaceId, state: "rejected" })).approvals.map((approval) => approval.reason)).toEqual(["On weekdays only"]);

  // Rejecting says that nothing changes, and stops the goal.
  await propose();
  // By keyboard: rejecting takes the focus to the word that confirms it, and cancelling gives it back.
  await page.getByRole("button", { name: "Reject", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Reject and stop" })).toBeFocused();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Reject", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Ask for changes" }).click();
  await expect(page.getByRole("textbox", { name: "What should be different" })).toBeFocused();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Ask for changes" })).toBeFocused();
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByTestId("reject-ends")).toContainText("Rejecting changes nothing and stops this goal.");
  await page.getByRole("button", { name: "Reject and stop" }).click();
  await expect(page.getByText(/^Stopped/u).first()).toBeVisible();
  expect((await api.query("workspace.get", { workspaceId: made.workspaceId })).snapshot.agents["dependency-checker"]).toBeUndefined();

  // A member is offered no way to set it up, to steer a set-up or to decide what it proposes.
  await propose();
  const waiting = page.url();
  await joinPerson(stack, api, "mo@example.com", "Mo Haddad", { workspaces: [{ workspaceId: made.workspaceId, role: "member" }] });
  const signInAs = async (email: string): Promise<void> => {
    await page.context().clearCookies();
    await page.goto(stack.url);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(home(page)).toBeVisible();
  };
  // An admin may also describe a change where they would otherwise make it by hand.
  await page.goto(`${stack.url}/w/${made.slug}/settings/agents`);
  await page.getByText("Describe a change", { exact: true }).click();
  await expect(page.getByRole("textbox", { name: "What should change" })).toBeVisible();
  await signInAs("mo@example.com");
  await page.goto(`${stack.url}/w/${made.slug}/knowledge/plays`);
  await expect(page.getByRole("heading", { level: 1, name: "Knowledge" })).toBeVisible();
  await expect(page.getByText("Describe a change", { exact: true })).toHaveCount(0);
  await page.goto(`${stack.url}/w/${made.slug}`);
  await expect(page.getByRole("textbox", { name: "Your goal" })).toBeVisible();
  // A member's words that ask for a change are a goal: the card offers no change.
  await page.getByRole("textbox", { name: "Your goal" }).fill(request);
  await expect(page.getByTestId("understood")).toContainText("It repeats; an admin schedules, so this runs once.");
  await expect(page.getByRole("radio", { name: "Change how this workspace works" })).toHaveCount(0);
  await page.goto(waiting);
  await expect(page.getByTestId("change-preview")).toBeVisible();
  await expect(page.getByText("An admin of this workspace has to decide a change of its files.")).toBeVisible();
  for (const name of ["Steer", "Approve and make the change", "Ask for changes", "Reject"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);

  // Approved by the admin, the files are written, and the approval is the goal's check.
  await signInAs(EMAIL);
  await page.goto(waiting);
  await page.getByRole("button", { name: "Approve and make the change" }).click({ timeout: 60_000 });
  await expect(page.getByText("Done and checked.").first()).toBeVisible({ timeout: 60_000 });
  // The agent starts from the workspace's own files as written, which the runner places beside its work.
  await expect(page.getByTestId("goal-result")).toContainText('name = "Watch"');
  expect((await api.query("workspace.get", { workspaceId: made.workspaceId })).snapshot.plays["daily-check"]?.trigger?.schedule).toBe("0 7 * * *");

  // The goal says that the change was made, shows what the admin approved with the way to each thing, and under it the agent's proposal.
  const changes = page.getByTestId("goal-changes");
  await expect(changes).toContainText("The change was made");
  await expect(changes).toContainText("Approved by Maya Haddad");
  await expect(changes.locator('[data-kind="agent"]')).toContainText(/New agent\s*dependency-checker/u);
  await expect(changes.getByRole("link", { name: "Open the Play: Daily dependency check" })).toHaveAttribute("href", `/w/${made.slug}/knowledge/plays/daily-check`);
  await expect(changes.getByRole("link", { name: "Open the schedule: Daily dependency check" })).toHaveAttribute("href", `/w/${made.slug}/work/scheduled`);
  await expect(page.getByRole("heading", { name: "What the agent proposed" })).toBeVisible();
  expect(await accessible(page)).toEqual([]);
  await changes.getByRole("link", { name: "Open the agent: dependency-checker" }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${made.slug}/settings/agents/dependency-checker$`, "u"));
  await expect(page.getByRole("heading", { name: "dependency-checker" }).first()).toBeVisible();
  // Nothing differs from the file: there is nothing to save yet.
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});
