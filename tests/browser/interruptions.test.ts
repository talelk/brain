import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, goTo, openWorkspace, signIn, starter, test, type Api } from "./stack";

/**
 * Fewer interruptions (docs/model.md, "A tool", "What Brain accepts by itself" and "The daily digest"): a kind of call approved again and
 * again is offered as a standing approval an admin saves; a safe skill that did no worse is accepted by Brain where Settings allows it and
 * undone in one press; and the Inbox opens with what came of yesterday, which a person turns off.
 */
const writer = 'description = "Writes pages."\nengine = ["pi"]\nnative = "none"\ntools = ["notes.write"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const notes = 'description = "Writes one page of the handbook."\neffect = "write"\nneeds = ["bash"]\n[inputs.page]\ntype = "string"\nrequired = true\n';
const play = 'title = "Write a page"\ndescription = "Writes the handbook page."\n[[step]]\nid = "write"\nagent = "writer"\n'
  + 'goal = """Write the handbook page.\nFIXTURE @work tool notes.write {"page": "handbook"}\nFIXTURE @work reply Written: %last%"""\n';

/** Waits for the next call to approve and approves it as the person the API acts as. */
async function approveNext(api: Api, workspaceId: string, seen: Set<string>): Promise<void> {
  await expect.poll(async () => (await api.query("approvals.list", { workspaceId, state: "pending" })).approvals.filter((one) => !seen.has(one.id)).length, { timeout: 30_000 }).toBe(1);
  const [approval] = (await api.query("approvals.list", { workspaceId, state: "pending" })).approvals.filter((one) => !seen.has(one.id));
  seen.add(approval!.id);
  await api.command("approval.decide", { workspaceId, approvalId: approval!.id, decision: "approve", subjectDigest: approval!.subjectDigest, reason: "" });
}

test("a kind of call approved five times is offered as a standing approval, saved only when the admin saves it", async ({ page, stack }) => {
  test.setTimeout(180_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "tools/notes.write/tool.toml": notes, "tools/notes.write/run.sh": "#!/bin/sh\ncat\n", "plays/page.toml": play });
  const seen = new Set<string>();
  for (let at = 0; at < 5; at += 1) {
    await api.command("task.create", { workspaceId: workspace.id, play: "page" });
    await approveNext(api, workspace.id, seen);
  }
  await api.command("task.create", { workspaceId: workspace.id, play: "page" });
  await expect.poll(async () => (await api.query("approvals.list", { workspaceId: workspace.id, state: "pending" })).approvals.length, { timeout: 30_000 }).toBe(1);

  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  // Settings offers it beside the standing approvals, filled in on a press.
  await page.goto(`${stack.url}/w/starter/settings/general?open=approvals`);
  const offered = page.getByTestId("standing-suggestions");
  await expect(offered).toContainText("People approved notes.write 5 times in 30 days and rejected none, on handbook");

  await goTo(page, "Inbox");
  const card = page.getByTestId("inbox-detail");
  const offer = card.getByTestId("standing-offer");
  await expect(offer).toContainText("notes.write");
  await offer.getByRole("button", { name: "Approve this kind of call from now on" }).click();
  await expect(offer.getByLabel("Targets")).toHaveValue("handbook");
  // Nothing is saved before the press.
  expect((await api.query("file.read", { workspaceId: workspace.id, path: "brain.toml" })).content).not.toContain("approvals");
  await offer.getByRole("button", { name: "Save the standing approval" }).click();
  await expect(offer).toContainText("Saved: such calls are approved from now on");
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id, view: "brief" })).snapshot.approvals["notes.write"]?.targets).toEqual(["handbook"]);
  // The call shown is still decided on its own.
  await card.getByRole("button", { name: "Approve this call" }).click();
  await expect(page.getByText("Nothing waits for you")).toBeVisible();
});

const busy = `You are the worker.
${Array.from({ length: 15 }, (_, at) => `FIXTURE @work tool memory.search {"query": "release notes ${at}"}`).join("\n")}
FIXTURE @work reply The release notes are tidied.
`;
const skill = "---\\nname: tidy-notes\\ndescription: How the release notes are tidied.\\n---\\n\\n1. Read every note.\\n2. Write them in order.\\n";

test("a safe skill that did no worse is accepted by Brain where Settings allows it, listed, and undone in one press", async ({ page, stack }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const agent = (await api.query("file.read", { workspaceId: workspace.id, path: "agents/worker/agent.toml" })).content;
  const given = agent.replace(/^tools = /mu, 'skills = ["tidy-notes"]\ntools = ');
  const call = { files: [{ path: "skills/tidy-notes/SKILL.md", content: skill.replaceAll("\\n", "\n") }, { path: "agents/worker/agent.toml", content: given }], message: "Keep how the notes are tidied", why: "It took fifteen calls." };
  await workspace.write({
    "agents/worker/prompt.md": busy,
    "agents/distiller/prompt.md": `You are the distiller.\nFIXTURE @work tool workspace.fix ${JSON.stringify(call).replaceAll("\\", "\\\\")}\nFIXTURE @work reply **Skill**: tidy-notes.\n`,
  });
  await signIn(page, stack);
  await openWorkspace(page, "Starter");
  // The admin lets Brain accept safe changes.
  await page.goto(`${stack.url}/w/starter/settings/general?open=running`);
  await page.getByText("Accept safe changes by itself", { exact: true }).click();
  await expect(page.getByRole("switch", { name: "Accept safe changes by itself" })).toBeChecked();
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id, view: "brief" })).snapshot.learning.auto_accept).toBe(true);

  await page.goto(`${stack.url}/w/starter`);
  await page.getByRole("textbox", { name: "Your goal" }).fill("Tidy the release notes");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("button", { name: "Confirm plan", exact: true }).click();
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id })).snapshot.agents["worker"]?.skills, { timeout: 90_000 }).toEqual(["tidy-notes"]);
  expect((await api.query("approvals.list", { workspaceId: workspace.id, state: "pending" })).approvals).toEqual([]);

  await page.goto(`${stack.url}/w/starter/settings/general`);
  const learned = page.getByTestId("learned");
  await expect(learned.getByTestId("learned-item")).toContainText("Keep how the notes are tidied");
  await expect(learned.getByTestId("learned-item")).toContainText("Nothing got worse");
  await learned.getByRole("button", { name: "Undo" }).click();
  await expect(learned).toContainText("Undone");
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id })).snapshot.agents["worker"]?.skills ?? []).toEqual([]);
});

test("the Inbox opens with what came of yesterday, until the person turns it off @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "tools/notes.write/tool.toml": notes, "tools/notes.write/run.sh": "#!/bin/sh\ncat\n", "plays/page.toml": play });
  const { taskId } = await api.command("task.create", { workspaceId: workspace.id, play: "page" });
  await approveNext(api, workspace.id, new Set());
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId })).state, { timeout: 30_000 }).toBe("done");
  // The goal ended yesterday, and cost something.
  const yesterday = Date.now() - 86_400_000;
  stack.governor.gov.db.prepare("UPDATE tasks SET finished_at_ms=? WHERE root_id=?").run(yesterday, taskId);
  stack.governor.gov.db.prepare("UPDATE usage SET day=?, settled_micro_usd=120000 WHERE task_id IN (SELECT id FROM tasks WHERE root_id=?)").run(new Date(yesterday).toISOString().slice(0, 10), taskId);
  await api.command("task.create", { workspaceId: workspace.id, play: "page" });
  await expect.poll(async () => (await api.query("approvals.list", { workspaceId: workspace.id, state: "pending" })).approvals.length, { timeout: 30_000 }).toBe(1);

  await signIn(page, stack);
  await goTo(page, "Inbox");
  const digest = page.getByTestId("digest");
  await expect(digest).toContainText("Yesterday");
  await expect(digest).toContainText("1 goal finished");
  await expect(digest).toContainText("1 decision waits for you.");
  await digest.getByRole("link", { name: "Turn the digest off" }).click();
  await page.getByText("Daily digest", { exact: true }).click();
  await expect(page.getByText("The daily digest is off.")).toBeVisible();
  await goTo(page, "Inbox");
  await expect(page.getByTestId("inbox-list")).toBeVisible();
  await expect(page.getByTestId("digest")).toHaveCount(0);
});

const shots = process.env.LOOK_SHOTS;
const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

test("the offer, the digest, what Brain learned and the switches hold in dark, French and Arabic @phone", async ({ page, stack }) => {
  test.setTimeout(300_000);
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  const agent = (await api.query("file.read", { workspaceId: workspace.id, path: "agents/worker/agent.toml" })).content;
  const call = { files: [{ path: "skills/tidy-notes/SKILL.md", content: skill.replaceAll("\\n", "\n") }, { path: "agents/worker/agent.toml", content: agent.replace(/^tools = /mu, 'skills = ["tidy-notes"]\ntools = ') }], message: "Keep how the notes are tidied", why: "It took fifteen calls." };
  await workspace.write({
    "brain.toml": 'name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[learning]\nauto_accept = true\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n',
    "agents/worker/prompt.md": busy, "agents/distiller/prompt.md": `You are the distiller.\nFIXTURE @work tool workspace.fix ${JSON.stringify(call).replaceAll("\\", "\\\\")}\nFIXTURE @work reply **Skill**: tidy-notes.\n`,
    "agents/writer/agent.toml": writer, "agents/writer/prompt.md": "You are the writer.\n", "tools/notes.write/tool.toml": notes, "tools/notes.write/run.sh": "#!/bin/sh\ncat\n", "plays/page.toml": play,
  });
  const learning = (await api.command("task.create", { workspaceId: workspace.id, goal: "Tidy the release notes" })).taskId;
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: learning })).state, { timeout: 60_000 }).toBe("done");
  await expect.poll(async () => (await api.query("workspace.get", { workspaceId: workspace.id, view: "brief" })).learned.length, { timeout: 90_000 }).toBe(1);
  const seen = new Set<string>();
  for (let at = 0; at < 5; at += 1) {
    await api.command("task.create", { workspaceId: workspace.id, play: "page" });
    await approveNext(api, workspace.id, seen);
  }
  const yesterday = Date.now() - 86_400_000;
  stack.governor.gov.db.prepare("UPDATE tasks SET finished_at_ms=? WHERE parent_id IS NULL AND state='done'").run(yesterday);
  stack.governor.gov.db.prepare("UPDATE usage SET day=?, settled_micro_usd=120000").run(new Date(yesterday).toISOString().slice(0, 10));
  await api.command("task.create", { workspaceId: workspace.id, play: "page" });
  await expect.poll(async () => (await api.query("approvals.list", { workspaceId: workspace.id, state: "pending" })).approvals.length, { timeout: 30_000 }).toBe(1);

  await signIn(page, stack);
  const phone = (page.viewportSize()?.width ?? 1440) < 640;
  for (const [name, scheme, lang] of [["light-en", "light", "en"], ["dark-en", "dark", "en"], ["light-fr", "light", "fr"], ["light-ar", "light", "ar"], ["dark-ar", "dark", "ar"]] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const [screen, path] of [["inbox", `/inbox?lang=${lang}`], ["settings", `/w/starter/settings/general?open=approvals&lang=${lang}`], ["profile", `/profile?lang=${lang}`]] as const) {
      await page.goto(`${stack.url}${path}`);
      await page.waitForTimeout(800);
      if (screen === "inbox") {
        await expect(page.getByTestId("digest")).toBeVisible();
        if (phone) await page.getByTestId("inbox-list").getByRole("button").first().click();
        await expect(page.getByTestId("standing-offer")).toBeVisible();
        if (shots) await page.screenshot({ path: `${shots}/inbox-top-${name}-${test.info().project.name}.png` });
        if (phone) { await page.getByTestId("standing-offer").getByRole("button").click(); await page.getByTestId("standing-offer").scrollIntoViewIfNeeded(); }
      }
      if (screen === "settings") {
        await expect(page.getByTestId("learned")).toBeVisible();
        await expect(page.getByTestId("standing-suggestions")).toBeVisible();
        if (shots) for (const part of ["learned", "standing-suggestions"]) await page.getByTestId(part).screenshot({ path: `${shots}/part-${part}-${name}-${test.info().project.name}.png` });
      }
      expect(await violations(page), `${name} ${screen}`).toEqual([]);
      expect(await sideways(page), `${name} ${screen} sideways`).toBe(false);
      if (shots) await page.screenshot({ path: `${shots}/${screen}-${name}-${test.info().project.name}.png`, fullPage: true });
    }
  }
  // The learning goal says Brain accepted its change by itself, on its trial's verdict; the switch that allows it is in Settings.
  await page.emulateMedia({ colorScheme: "light" });
  const [learnt] = (await api.query("workspace.get", { workspaceId: workspace.id, view: "brief" })).learned;
  await page.goto(`${stack.url}/w/starter/tasks/${learnt!.taskId}?lang=en`);
  await expect(page.getByText(/Accepted by Brain by itself, made/u)).toBeVisible();
  await page.getByRole("tab", { name: "Plan" }).click();
  await expect(page.getByText("workspace.fix accepted by Brain by itself")).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/part-rule-${test.info().project.name}.png` });
  await page.goto(`${stack.url}/w/starter/settings/general?open=running&lang=fr`);
  await expect(page.getByTestId("auto-accept").or(page.getByRole("switch", { name: "Accepter seul les changements sûrs" })).first()).toBeChecked();
  if (shots) { await page.getByText("Accepter seul les changements sûrs").scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/part-switch-${test.info().project.name}.png` }); }
});
