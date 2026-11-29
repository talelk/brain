import { expect, signIn, switchTo, test } from "./stack";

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
  await expect(page).toHaveURL(/\/w\/corner-shop/u);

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
  await expect(page.getByTestId("step-id").first()).toContainText("checker");
});
