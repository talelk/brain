import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { join } from "node:path";
import { en } from "../../apps/web/src/i18n/en";
import { fr } from "../../apps/web/src/i18n/fr";
import { ar } from "../../apps/web/src/i18n/ar";
import { joinPerson } from "./people";
import { EMAIL, expect, onPhone, PASSWORD, starter, test, type Api, type Stack } from "./stack";

/**
 * Every screen in every language, theme and width, and a 1180×760 laptop: nothing runs off the page or scrolls past the frame, axe finds
 * nothing, French and Arabic show no English that the UI owns, Arabic tabs start on the right with their mark on the row's rule, and a
 * goal's page keeps one reading column of a readable width. `--grep "dark, phone"` looks at one of them. `MATRIX_SHOTS=<dir>` also saves a 1:1 screenshot of each cell, to look at.
 */
const editor = 'description = "Polishes what the others wrote."\nengine = ["pi"]\nnative = "none"\ntools = []\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const operator = 'description = "Restarts containers."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.restart"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const step = (id: string, agent: string, after: string[], review = false): string =>
  `[[step]]\nid = "${id}"\nagent = "${agent}"\nafter = ${JSON.stringify(after)}\n${review ? 'review_by = "checker"\n' : ""}goal = """Do ${id}.\nFIXTURE @work reply Done ${id}."""\n`;
const chain = (title: string, ids: string[]): string => `title = "${title}"\ndescription = "A long relay."\n${ids.map((id, at) => step(id, at % 2 ? "editor" : "worker", at === 0 ? [] : [ids[at - 1] ?? ""], at % 2 === 1)).join("")}`;
const scheduled = 'title = "Weekly report"\n[trigger]\nschedule = "0 8 * * 1"\n[[step]]\nid = "write"\nagent = "worker"\ngoal = "Write the report."\n';
const signOff = 'title = "Sign off the note"\n[[step]]\nid = "note"\nagent = "worker"\napprove = true\ngoal = "Write the note."\n';
/** Four agents that hand work on, one after another: a team drawn in four columns. */
const crew = ["scout", "analyst", "writer", "approver"] as const;
const relay = `title = "Four hands"\n${crew.map((agent, at) => step(agent, agent, at === 0 ? [] : [crew[at - 1] ?? ""])).join("")}`;
const restartPlay = 'title = "Restart a container"\ndescription = "Restarts one container."\n[[step]]\nid = "restart"\nagent = "operator"\ngoal = """Restart it.\nFIXTURE @work tool deploy.restart {"container": "web-1"}"""\n';

interface Seeded { readonly slug: string; readonly wide: string }
async function seed(stack: Stack, api: Api): Promise<Seeded> {
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({
    "agents/editor/agent.toml": editor, "agents/editor/prompt.md": "You are the editor.\n", "agents/operator/agent.toml": operator, "agents/operator/prompt.md": "You are the operator.\n",
    "tools/deploy.restart/tool.toml": restart, "tools/deploy.restart/run.sh": "#!/bin/sh\ncat\n", "memory/style.md": "---\ntype: Note\ntitle: House style\n---\n\nShort sentences.\n", "skills/verify-first/SKILL.md": "---\nname: verify-first\ndescription: Check the work before saying it is done.\n---\n\nRun the project tests.\n",
    ...Object.fromEntries(crew.flatMap((agent) => [[`agents/${agent}/agent.toml`, editor], [`agents/${agent}/prompt.md`, `You are the ${agent}.\n`]])),
    "plays/wide.toml": chain("Wide relay", ["research", "draft", "review", "revise", "publish", "announce"]), "plays/restart.toml": restartPlay, "plays/report.toml": scheduled, "plays/sign.toml": signOff, "plays/relay.toml": relay,
  });
  const run = async (play: string): Promise<string> => (await api.command("task.create", { workspaceId: workspace.id, play, inputs: {} })).taskId;
  await run("hello");
  const wide = await run("wide");
  await expect.poll(async () => (await api.query("task.get", { workspaceId: workspace.id, taskId: wide })).state, { timeout: 60_000 }).toBe("done");
  await run("restart");
  // Ten and more decisions: the badge that counts them has two digits, which is what its contrast is measured on.
  for (let at = 0; at < 10; at += 1) await run("sign");
  await expect.poll(async () => (await api.query("inbox", { workspaceId: workspace.id, limit: 50 })).total, { timeout: 90_000 }).toBeGreaterThanOrEqual(10);
  // People to look at on the Users screen: two members (one in a group), one deactivated, one invitation not yet used.
  const lena = await joinPerson(stack, api, "lena@example.com", "Lena Moreau", { workspaces: [{ workspaceId: workspace.id, role: "member" }] });
  const omar = await joinPerson(stack, api, "omar@example.com", "Omar Reyes");
  await api.command("group.set", { name: "Support", memberIds: [lena], grants: [{ workspaceId: workspace.id, role: "admin" }] });
  await api.command("user.invite", { email: "pending@example.com", workspaces: [{ workspaceId: workspace.id, role: "viewer" }] });
  await api.command("user.set", { userId: omar, active: false });
  const me = await api.query("me", {});
  return { slug: me.workspaces[0]?.slug ?? "starter", wide };
}

/** The English messages a language has not translated (missing, or the same words as English), and the design system's English-only phrases. */
const untranslated = (catalog: Readonly<Record<string, string>>): string[] =>
  Object.entries(en).filter(([key, text]) => !text.includes("{") && text.split(/\s+/u).length > 2 && (catalog[key] === undefined || catalog[key] === text)).map(([, text]) => text);
/** The English a shipped pack wrote for people (descriptions, titles, memory lines), which a French or Arabic page must show translated. */
const PACKS = join(import.meta.dirname, "../../packs");
const packEnglish = (): { titles: string[]; texts: string[] } => {
  const out = new Set<string>();
  const titles = new Set<string>();
  for (const entry of readdirSync(PACKS, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (entry.name.endsWith(".toml")) {
      const file = parseToml(readFileSync(path, "utf8")) as { title?: string; description?: string; inputs?: Record<string, { description?: string }> };
      for (const text of [file.description, ...Object.values(file.inputs ?? {}).map((input) => input.description)]) if (text) out.add(text.trim());
      if (file.title) titles.add(file.title.trim());
    } else if (/\.md$/u.test(entry.name) && path.includes("/memory/") && !/\.(fr|ar)\.md$/u.test(entry.name)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        const plain = line.replace(/^\s*(?:[-*]|\d+\.|#+|title:)\s+/u, "").trim();
        if (plain.split(/\s+/u).length > 3 && !/[`*<>_]/u.test(plain)) out.add(plain);
      }
    }
  }
  return { titles: [...titles], texts: [...out] };
};
const LIBRARY = ["Skip to workspace", "values from", "No values."];
/** Visible text and aria-labels that are one of `phrases`, or hold one of the library's. */
const strayEnglish = (page: Page, phrases: string[]): Promise<string[]> =>
  page.evaluate(([list, library]) => {
    const exact = new Set(list);
    const found = new Set<string>();
    const check = (text: string | null, at: Element | null): void => {
      if (!at || at.getClientRects().length === 0) return;
      const clean = (text ?? "").trim();
      if (clean && (exact.has(clean) || library.some((phrase) => clean.includes(phrase)))) found.add(clean.slice(0, 80));
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) check(node.textContent, node.parentElement);
    for (const element of Array.from(document.querySelectorAll("[aria-label],[title]"))) { check(element.getAttribute("aria-label"), element); check(element.getAttribute("title"), element); }
    return [...found];
  }, [phrases, LIBRARY] as const);

/** Every rule in the light theme; the dark theme changes only colours, so only their contrast is asked again. */
const axe = async (page: Page, dark: boolean): Promise<string[]> =>
  (await (dark ? new AxeBuilder({ page }).withRules(["color-contrast"]) : new AxeBuilder({ page })).analyze()).violations.flatMap((violation) => violation.nodes.map((node) => `${violation.id}: ${node.target.join(" ")} ${node.any[0]?.message ?? ""}`.slice(0, 200)));

/** What the frame promises of every page, read from the page itself. */
const frame = (page: Page, lang: string): Promise<string[]> => page.evaluate((language) => {
  const found: string[] = [];
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth) found.push(`overflows by ${doc.scrollWidth - doc.clientWidth}px`);
  if (doc.scrollHeight > doc.clientHeight) found.push(`the document scrolls ${doc.scrollHeight - doc.clientHeight}px past the frame`);
  const main = document.getElementById("app-shell-content");
  if (main && main.scrollWidth > main.clientWidth) found.push(`the page is ${main.scrollWidth - main.clientWidth}px wider than its place`);
  for (const row of Array.from(document.querySelectorAll<HTMLElement>(".tabs"))) {
    const tabs = Array.from(row.querySelectorAll<HTMLElement>(".tab"));
    const chosen = row.querySelector<HTMLElement>('.tab[aria-current="page"], .tab[aria-selected="true"]');
    const first = tabs[0]?.getBoundingClientRect();
    const last = tabs.at(-1)?.getBoundingClientRect();
    if (language === "ar" && first && last && tabs.length > 1 && first.left <= last.left) found.push("the tabs run left to right in Arabic");
    if (chosen && Math.abs(chosen.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom) > 1) found.push("the tab's mark is off the row's rule");
  }
  return found;
}, lang);

const LANGS = ["en", "fr", "ar"] as const;
const SIZES = [{ name: "wide", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }, { name: "laptop", width: 1180, height: 760 }] as const;
/** What of the team drawing lies outside its place: nothing may, at any width that draws it. */
const clipped = (page: Page): Promise<string[]> => page.evaluate(() => {
  const place = document.querySelector('[data-testid="team-graph"]');
  if (!place || place.getClientRects().length === 0) return [];
  const bounds = place.getBoundingClientRect();
  return Array.from(place.querySelectorAll(".gnode")).filter((node) => node.getClientRects().length > 0).filter((node) => { const box = node.getBoundingClientRect(); return box.left < bounds.left - 1 || box.right > bounds.right + 1; }).map((node) => `the box ${node.textContent?.slice(0, 20)} is cut by the drawing's edge`);
});

/** The laptop is looked at in one theme: its widths are what it adds. */
const LOOKS = SIZES.flatMap((size) => (size.name === "laptop" ? ["light"] as const : ["light", "dark"] as const).map((scheme) => ({ scheme, size })));
// One test for each theme and size, each with a Brain of its own, so that they can be shared among workers and machines.
test.describe.configure({ mode: "parallel" });
for (const { scheme, size } of LOOKS) test(`every screen reads right in every language, ${scheme}, ${size.name} @matrix`, async ({ page, stack }) => {
  const shots = process.env["MATRIX_SHOTS"];
  test.setTimeout(shots ? 900_000 : 600_000);
  const api = await stack.setUp();
  const { slug, wide } = await seed(stack, api);
  if (shots) mkdirSync(shots, { recursive: true });
  const w = `/w/${slug}`;
  const screens: [string, string][] = [
    ["home", "/"], ["wshome", w], ["work", "/work"], ["wswork", `${w}/work`], ["queue", `${w}/work/queue`], ["scheduled", "/work/scheduled"], ["wsscheduled", `${w}/work/scheduled`],
    ["inbox", "/inbox"], ["wsinbox", `${w}/inbox`], ["task", `${w}/tasks/${wide}`], ["evidence", `${w}/tasks/${wide}?view=evidence`], ["plan", `${w}/tasks/${wide}?view=plan`], ["timeline", `${w}/tasks/${wide}?view=timeline`],
    ["knowledge", "/knowledge"], ["memory", `${w}/knowledge/memory`], ["skills", `${w}/knowledge/skills`], ["plays", `${w}/knowledge/plays`],
    ["settingsall", "/settings"], ["general", `${w}/settings/general`], ["limits", `${w}/settings/general?limit=workspace.daily_spend_usd`], ["agents", `${w}/settings/agents`], ["team", `${w}/settings/team`], ["tools", `${w}/settings/tools`],
    ["projects", `${w}/settings/projects`], ["people", `${w}/settings/people`], ["health", `${w}/settings/health`], ["files", `${w}/settings/files`],
    ["live", `${w}/live`], ["liveall", "/live"], ["village", "/live?view=village"], ["insights", `${w}/insights`], ["new", "/new"], ["users", "/users"], ["profile", "/profile"], ["missing", "/w/nowhere"],
  ];
  // Without MATRIX_SHOTS (a normal run) the screens that between them carry every kind of component; with it, every screen.
  const kinds = new Set(["home", "wshome", "work", "queue", "scheduled", "inbox", "task", "evidence", "plan", "timeline", "team", "knowledge", "memory", "skills", "plays", "projects", "people", "health", "settingsall", "limits", "agents", "team", "tools", "health", "files", "live", "insights", "new", "users", "profile"]);
  const problems: string[] = [];
  const authored = packEnglish();
  /** A task's title is a record of the goal as it was started, so the screens that list tasks may show a Play's title in the language it was started in. */
  const recordsTitles = new Set(["home", "wshome", "work", "wswork", "queue", "inbox", "wsinbox", "task", "evidence", "plan", "timeline", "step", "live", "liveall", "village", "insights"]);
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript(([theme]) => { try { localStorage.setItem("brain.theme", theme ?? "light"); } catch { /* none */ } }, [scheme]);
  for (const lang of LANGS) {
    const cell = `${lang}-${scheme}-${size.name}`;
    await page.context().clearCookies();
    await page.goto(`${stack.url}/?lang=${lang}`);
    await page.locator('input[type="email"], input[autocomplete="username"]').first().waitFor();
    const look = async (name: string): Promise<void> => {
      if (process.env["MATRIX_LOG"]) console.log(cell, name, page.url());
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(350);
      for (const line of [...(await frame(page, lang)), ...(name === "team" ? await clipped(page) : [])]) problems.push(`${cell} ${name}: ${line}`);
      for (const line of await axe(page, scheme === "dark")) problems.push(`${cell} ${name}: ${line}`);
      if (lang !== "en") for (const text of await strayEnglish(page, [...untranslated(lang === "fr" ? fr : ar), ...authored.texts, ...(recordsTitles.has(name) ? [] : authored.titles)])) problems.push(`${cell} ${name}: English "${text}"`);
      if (shots) await page.screenshot({ path: join(shots, `${cell}-${name}.png`), fullPage: false });
    };
    await look("signin");
    await page.locator('input[type="email"], input[autocomplete="username"]').first().fill(EMAIL);
    await page.locator('input[type="password"]').first().fill(PASSWORD);
    await page.locator('button[type="submit"]').first().click();
    await page.locator('a[href^="/w/"]').first().waitFor({ state: "attached" });
    for (const [name, path] of screens) {
      if (!shots && !kinds.has(name)) continue;
      await page.goto(`${stack.url}${path}`);
      await look(name);
      if (name === "task") {
        // The reading column stays readable, and what the goal costs stands beside it only where there is room for both.
        const column = await page.getByTestId("goal-progress").boundingBox();
        const rail = await page.getByTestId("goal-rail").boundingBox();
        if (!onPhone(page) && ((column?.width ?? 0) < 515 || (column?.width ?? 0) > 761)) problems.push(`${cell} ${name}: the reading column is ${Math.round(column?.width ?? 0)}px wide`);
        const beside = column !== null && rail !== null && (lang === "ar" ? rail.x + rail.width <= column.x : rail.x >= column.x + column.width);
        if (beside !== (size.name === "wide")) problems.push(`${cell} ${name}: the cost is ${beside ? "" : "not "}beside the column`);
        await page.getByTestId("step").first().getByRole("button").first().click();
        await page.getByTestId("step-record").waitFor();
        await look("step");
        await page.keyboard.press("Escape");
      }
      if (name === "users") {
        const words = { en, fr, ar }[lang];
        await page.getByRole("button", { name: /Lena Moreau/u }).first().click();
        await look("userdrawer");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: words["users.invite"], exact: true }).click();
        await look("invite");
        await page.keyboard.press("Escape");
        await page.getByRole("tab", { name: new RegExp(words["users.tab.groups"], "u") }).click();
        await look("groups");
        await page.getByRole("button", { name: words["groups.edit.action"], exact: true }).first().click();
        await look("group");
        await page.keyboard.press("Escape");
      }
    }
  }
  if (shots) writeFileSync(join(shots, `problems-${scheme}-${size.name}.txt`), problems.join("\n"));
  expect(problems).toEqual([]);
});
