import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, openWorkspace, signIn, switcher, test } from "./stack";

// The capitalizer's prompt is its script: it proposes a tool in the platform workspace's base pack, which an admin approves; releasing the pack makes Alpha offer the update.
const files = [
  { path: "packs/base/io.github.talelk.brain/tools/style.lint/tool.toml", content: 'description = "Lints the repository."\neffect = "read"\nneeds = ["bash"]\n' },
  { path: "packs/base/io.github.talelk.brain/tools/style.lint/run.sh", content: "#!/bin/sh\ncat >/dev/null\necho '{\"ok\": true}'\n" },
  { path: "packs/base/io.github.talelk.brain/tools/style.lint/test.sh", content: '#!/bin/sh\necho "style.lint: ok"\n' },
];
// The fixture engine unescapes a line once, so the JSON's own escapes are written twice.
const call = JSON.stringify({ files, message: "Add the style.lint tool", why: "dev ran lint four times in alpha." }).replaceAll("\\", "\\\\");
const capitalizer = `You are the capitalizer.
FIXTURE @work tool workspace.fix ${call}
FIXTURE @work reply **Proposed**: style.lint for alpha.
`;
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const still = (page: Page): Promise<boolean> => page.evaluate(() => { const place = document.getElementById("app-shell-content"); return document.documentElement.scrollWidth <= document.documentElement.clientWidth && place !== null && place.scrollWidth <= place.clientWidth; });
const model = { name: "main", provider: "openai-compatible" as const, url: "http://127.0.0.1:9/v1", model: "fixture-model" };

test("the platform workspace is badged; a tool it proposes is approved, released with its pack, and a workspace updates to it", async ({ page, stack }) => {
  const api = await stack.setUp();
  const alpha = await api.command("workspace.create", { name: "Alpha", slug: "alpha", description: "", packs: ["base"], model });
  const admin = await api.command("workspace.create", { name: "Brain admin", slug: "brain-admin", description: "", packs: ["base", "platform"], platform: "admin", model });
  await api.command("file.write", { workspaceId: admin.workspaceId, files: [{ path: "agents/capitalizer/prompt.md", content: capitalizer }] });
  await signIn(page, stack);

  // Insights and the switcher mark it.
  await page.goto(`${stack.url}/insights`);
  await expect(page.getByRole("row", { name: /Brain admin/u }).getByText("Platform")).toBeVisible();
  await goTo(page, "Home");
  await expect((await switcher(page)).getByRole("menuitem", { name: /^Brain admin/u }).getByText("Platform")).toBeVisible();
  await page.keyboard.press("Escape");
  await openWorkspace(page, "Brain admin");

  // Its Capitalize Play runs by hand and proposes a change to its own base pack, shown as a diff; approving it commits it there.
  await api.command("task.create", { workspaceId: admin.workspaceId, play: "capitalize" });
  await goTo(page, "Inbox");
  await expect(page.getByTestId("preview-item").filter({ hasText: "style.lint" }).first()).toContainText("New tool");
  await page.getByText("Show the exact changes").click();
  await expect(page.getByText("packs/base/io.github.talelk.brain/tools/style.lint/run.sh").first()).toBeVisible();
  await page.getByRole("button", { name: "Approve this change to the packs" }).click();
  await expect.poll(async () => (await api.query("file.read", { workspaceId: admin.workspaceId, path: "packs/base/io.github.talelk.brain/tools/style.lint/test.sh" }).catch(() => ({ content: "" }))).content).toContain("style.lint: ok");
  expect((await api.query("workspace.get", { workspaceId: alpha.workspaceId })).updates).toEqual([]);

  // Releasing the pack from its Packs tab offers it to the workspaces; Alpha's admin updates and gets the tool.
  await page.goto(`${stack.url}/w/brain-admin/knowledge`);
  await page.getByRole("navigation", { name: "Parts of Knowledge" }).getByRole("link", { name: "Packs" }).click();
  await page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "base", exact: true }) }).getByRole("button", { name: "Release" }).click();
  await expect(page.getByText("base released as v1")).toBeVisible();
  await expect((await switcher(page)).getByRole("menuitem", { name: /^Alpha/u }).getByText("Update available")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goto(`${stack.url}/w/alpha/settings`);
  await page.getByRole("button", { name: "Update to v1" }).click();
  await expect.poll(async () => Object.keys((await api.query("workspace.get", { workspaceId: alpha.workspaceId })).snapshot.tools)).toContain("style.lint");
  expect((await api.query("workspace.get", { workspaceId: alpha.workspaceId })).updates).toEqual([]);
});

const job = 'title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "worker"\nreview_by = "checker"\ngoal = "{{what}}"\n';
/** A goal its checker sends back twice, so that it waits for a person. */
const refused = '\nFIXTURE @check json {"pass": false, "score": 0.2, "findings": "Say more."}';

test("a release that did worse shows it on its card, is rolled out further only with a reason, and is put back @phone", async ({ page, stack }) => {
  // Four workspaces and ten goals before the page opens: 30 s on a desktop run, past the default minute on a loaded machine.
  test.setTimeout(180_000);
  // A button measured while it turns on is read at part of its contrast.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const admin = await api.command("workspace.create", { name: "Brain admin", slug: "brain-admin", description: "", packs: ["base", "platform"], platform: "admin", model });
  const ids: Record<string, string> = {};
  for (const name of ["Alpha", "Beta", "Gamma", "Delta"]) {
    ids[name] = (await api.command("workspace.create", { name, slug: name.toLowerCase(), description: "", packs: ["base"], model })).workspaceId;
    const { content } = await api.query("file.read", { workspaceId: ids[name]!, path: "brain.toml" });
    await api.command("file.write", { workspaceId: ids[name]!, files: [{ path: "brain.toml", content: `${content}\n[healing]\nmode = "off"\n[learning]\nmode = "off"\n` }, { path: "plays/job.toml", content: job }] });
  }
  /** Runs five goals in a workspace, of which `bad` are refused by their checker: the first is left waiting, the others are stopped. */
  const five = async (name: string, bad: number): Promise<void> => {
    const workspaceId = ids[name]!;
    for (let n = 1; n <= 5; n += 1) {
      const { taskId } = await api.command("task.create", { workspaceId, play: "job", inputs: { what: `Job ${n} of ${name}${n <= bad ? refused : ""}` } });
      const state = async (): Promise<string> => (await api.query("task.get", { workspaceId, taskId })).subtasks[0]?.state ?? "none";
      await expect.poll(state, { timeout: 30_000 }).toBe(n <= bad ? "needs_you" : "done");
      if (n > 1 && n <= bad) await api.command("task.stop", { workspaceId, taskId });
    }
  };
  await api.command("pack.release", { workspaceId: admin.workspaceId, name: "base" });
  await api.command("packs.updateAll", { workspaceId: admin.workspaceId });
  await five("Alpha", 0);
  await api.command("file.write", { workspaceId: admin.workspaceId, files: [{ path: "packs/base/io.github.talelk.brain/memory/short.md", content: "---\ntype: Note\ntitle: Be short\n---\n\nBe short.\n" }] });
  await api.command("pack.release", { workspaceId: admin.workspaceId, name: "base" });
  await api.command("packs.updateAll", { workspaceId: admin.workspaceId, pack: "base", workspaces: ["beta"] });
  await five("Beta", 2);

  await signIn(page, stack);
  await page.goto(`${stack.url}/w/brain-admin/knowledge/packs`);
  const base = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "base", exact: true }) });
  const scores = base.getByTestId("pack-scores");
  await expect(scores.getByRole("row", { name: /^v2 /u })).toContainText("60%");
  await expect(scores.getByRole("row", { name: /^v2 /u }).getByTestId("score-behind")).toHaveText("Worse than v1");
  await expect(scores.getByRole("row", { name: /^v1 /u })).toContainText("100%");
  // A goal that waits after a failed check is counted, as not checked, and said under its version.
  await expect(scores.getByRole("row", { name: /^v2 /u }).getByTestId("score-waiting")).toHaveText("1 waits after a failed check");

  // Compare puts the two releases side by side, with every figure.
  await base.getByRole("button", { name: "Compare" }).click();
  const compare = base.getByTestId("score-compare");
  await expect(compare.getByRole("row", { name: /Checked/u })).toContainText("100% (5)");
  await expect(compare.getByRole("row", { name: /Checked/u })).toContainText("60% (3)");
  // With no price, the tokens say what a goal cost, once.
  await expect(compare.getByRole("row", { name: /Tokens per goal/u })).toBeVisible();
  await expect(compare.getByRole("row", { name: /Cost per goal/u })).toHaveCount(0);
  expect(await violations(page)).toEqual([]);
  expect(await still(page)).toBe(true);
  await base.getByRole("button", { name: "Compare" }).click();

  // Moving everything holds the release back and says why.
  await page.getByRole("button", { name: "Update all workspaces" }).click();
  await expect(page.getByTestId("held-back")).toContainText("base v2 was checked in 60% of its goals (3 of 5), against 100% for v1.");

  // One workspace first, with a reason, then the rest.
  await base.getByRole("button", { name: "Roll out" }).click();
  const dialog = page.getByTestId("rollout");
  await expect(dialog.getByTestId("rollout-worse")).toContainText("v2 was checked in 60% of its goals, against 100% for v1.");
  await dialog.getByText("Gamma", { exact: true }).click();
  const move = dialog.getByRole("button", { name: "Move 1 workspace to v2" });
  await expect(move).toBeDisabled();
  await dialog.getByLabel("Why roll it out anyway?").fill("The two refusals were about length only.");
  expect(await violations(page)).toEqual([]);
  expect(await still(page)).toBe(true);
  await move.click();
  await expect(page.getByText("1 workspace moved to v2")).toBeVisible();
  const pin = async (name: string): Promise<number> => (await api.query("workspace.get", { workspaceId: ids[name]! })).snapshot.pins?.["base"] ?? 0;
  expect(await pin("Gamma")).toBe(2);
  expect(await pin("Alpha")).toBe(1);

  await base.getByRole("button", { name: "Roll out" }).click();
  await dialog.getByLabel("Why roll it out anyway?").fill("The rest follow.");
  // Starter, Alpha and Delta are still behind; the admin workspace too.
  await dialog.getByRole("button", { name: /^Roll out to the other \d+$/u }).click();
  await expect.poll(() => pin("Delta")).toBe(2);
  expect(await pin("Alpha")).toBe(2);

  // And back: no reason is asked.
  await base.getByRole("button", { name: "Roll out" }).click();
  await dialog.getByRole("combobox", { name: "Version to move to" }).click();
  await page.getByRole("option", { name: "v1", exact: true }).click();
  for (const name of ["Alpha", "Beta"]) await dialog.getByText(name, { exact: true }).click();
  await expect(dialog.getByLabel("Why roll it out anyway?")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Put 2 workspaces back to v1" }).click();
  await expect.poll(() => pin("Alpha")).toBe(1);
  expect(await pin("Beta")).toBe(1);
  expect(await pin("Gamma")).toBe(2);
  await expect(base.getByTestId("pack-users")).toContainText("release v1");
});
