import type { Page } from "@playwright/test";
import { seed } from "../../scripts/bench/seed";
import { expect, goTo, onPhone, signIn, starter, test, type Stack } from "./stack";

/**
 * The lists that are read whole and grow with the work (docs/model.md, "The queue" and "Where things are in the app"; docs/architecture.md section 10,
 * "Long lists"): the queue and the schedules are in groups with the count of each, a group shows its first rows and asks for more, and what is drawn
 * is a window, so that a few hundred of them stay a few hundred elements and a page of a few screens. Live draws a bounded number of rows too.
 */
test.describe.configure({ timeout: 180_000 });

const nodes = (page: Page): Promise<number> => page.evaluate(() => document.getElementsByTagName("*").length);
const bottom = (page: Page): Promise<void> => page.evaluate(() => { const box = document.getElementById("app-shell-content"); if (box) box.scrollTop = box.scrollHeight; });
const top = (page: Page): Promise<void> => page.evaluate(() => { const box = document.getElementById("app-shell-content"); if (box) box.scrollTop = 0; });
const height = (page: Page): Promise<number> => page.evaluate(() => document.getElementById("app-shell-content")?.scrollHeight ?? 0);

/** An agent whose tool needs a capability the runner does not have: what is queued for it waits for that, and stays in the queue. */
const needy = 'description = "Needs docker."\nengine = ["pi"]\nnative = "none"\ntools = ["docker.ps"]\n';
const docker = 'description = "Lists containers."\neffect = "read"\nneeds = ["docker"]\n';

async function queued(stack: Stack, waiting: number): Promise<{ workspace: string }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "agents/needy/agent.toml": needy, "agents/needy/prompt.md": "You are needy.\n", "tools/docker.ps/tool.toml": docker, "tools/docker.ps/run.sh": "echo ok\n", "tools/docker.ps/test.sh": "echo ok\n" });
  const person = (await api.query("me", {})).user?.id ?? "";
  // Waiting for a capability, waiting for the next try, waiting for a person: three reasons, the first of them 150 tasks.
  seed(stack.governor.gov, { workspaceId: workspace.id, person, agent: "needy", queued: waiting, parked: 12, suspended: 30, finished: 40, events: 1 });
  return { workspace: workspace.id };
}

test("the queue is in groups by why a task waits, each with its count, the first group open and windowed, and what is drawn stays a few hundred elements @phone", async ({ page, stack }) => {
  const { workspace } = await queued(stack, 150);
  await signIn(page, stack);
  await goTo(page, "Work");
  await page.getByRole("navigation", { name: "Parts of Work" }).getByRole("link", { name: /^Queue/u }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Waiting" })).toBeVisible();

  // Every reason the Governor gives is one group with the count of its tasks; only the first is open.
  const groups = page.getByTestId("group");
  const kinds = await page.evaluate(async (workspaceId) => {
    const answer = await (await fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "queue", input: { workspaceId } }) })).json();
    const out = answer.output ?? answer;
    return { waiting: out.waiting.length + out.blocked.length, queued: out.waiting.length, later: out.later, kinds: new Set<string>([...out.waiting, ...out.blocked].map((item: { wait: { kind: string } }) => item.wait.kind)).size };
  }, workspace);
  expect(kinds.waiting).toBeGreaterThan(150);
  // The tab counts the tasks that wait for a runner, as the navigation does; the other groups carry their own counts.
  await expect(page.getByRole("navigation", { name: "Parts of Work" }).getByRole("link", { name: /^Queue/u })).toContainText(String(kinds.queued));
  await expect(groups.first().getByRole("button")).toHaveAttribute("aria-expanded", "true");
  // The headings below the open group are reached by scrolling to them: what is drawn is a window.
  expect(kinds.kinds).toBeGreaterThan(1);
  await bottom(page);
  await expect(groups.last().getByRole("button")).toHaveAttribute("aria-expanded", "false");
  expect(await groups.count()).toBeGreaterThanOrEqual(kinds.kinds - 1);
  await top(page);

  // The rows drawn are the first of the open group and the page is a few screens, not hundreds of rows.
  const rows = page.getByTestId("queue-row");
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeLessThanOrEqual(16);
  expect(await nodes(page)).toBeLessThan(900);
  expect(await height(page)).toBeLessThan(5000);
  // Each task still says why it waits.
  await expect(rows.first().getByTestId("queue-wait")).not.toBeEmpty();

  // A group asks for more: the button says how many are left, and reading them goes on until there is none.
  const more = page.getByRole("button", { name: /^Show \d+ more/u });
  await expect(async () => { await bottom(page); await expect(more).toBeVisible({ timeout: 1000 }); }).toPass();
  const before = (await more.textContent()) ?? "";
  await more.click();
  // The rows grew by forty; the button is that much further down, and says how many are left.
  await expect(async () => { await bottom(page); await expect(more).toBeVisible({ timeout: 1000 }); }).toPass();
  await expect(more).not.toHaveText(before);
  expect(await nodes(page)).toBeLessThan(900);
  await top(page);

  // A group closes and opens again.
  await groups.first().getByRole("button").click();
  await expect(groups.first().getByRole("button")).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);
  await groups.first().getByRole("button").click();
  await expect(rows.first()).toBeVisible();

  // The keys: j goes to the first row's link, k comes back.
  if (!onPhone(page)) {
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("j");
    await expect(rows.first().getByRole("link").first()).toBeFocused();
  }

  // By workspace there is one group; the words of the search narrow what the groups hold.
  await page.getByLabel("Group by").selectOption("workspace");
  await expect(groups).toHaveCount(1);
  await expect(groups.first()).toContainText("Starter");
  await page.getByRole("searchbox", { name: "Search waiting tasks" }).fill("goal 100, queued");
  await expect(rows.first()).toContainText("Seeded goal 100, queued");
  await expect(page.getByRole("button", { name: /^Show \d+ more/u })).toHaveCount(0);
});

test("scheduled Plays are sorted by next start and grouped by when, the paused and the failing a chip away, and a long list is drawn a window at a time @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const files: Record<string, string> = {};
  for (let at = 0; at < 60; at += 1) {
    const trigger = at % 10 === 9 ? 'webhook = "github.issues.opened"' : `schedule = "${at % 60} ${at % 24} * * *"${at % 10 === 4 ? "\npaused = true" : ""}`;
    files[`plays/job-${at}.toml`] = `title = "Job ${at}"\n[trigger]\n${trigger}\n[[step]]\nid = "write"\nagent = "worker"\ngoal = "Write it."\n`;
  }
  await workspace.write(files);
  await signIn(page, stack);
  await goTo(page, "Work");
  await page.getByRole("navigation", { name: "Parts of Work" }).getByRole("link", { name: "Scheduled" }).click();

  const rows = page.getByTestId("schedule-row");
  await expect(rows.first()).toBeVisible();
  const groups = page.getByTestId("group");
  // The first group is the soonest; the paused and those that start on an event come last, below the window.
  await expect(groups.first()).toContainText(/Today|Tomorrow/u);
  await expect(async () => { await bottom(page); await expect(groups.filter({ hasText: "Paused" })).toHaveCount(1, { timeout: 1000 }); }).toPass();
  await expect(groups.filter({ hasText: "Start on an event" })).toHaveCount(1);
  await top(page);
  await expect(page.getByRole("status").filter({ hasText: /\d+ Plays start by themselves/u })).toBeVisible();
  expect(await rows.count()).toBeLessThanOrEqual(24);
  expect(await nodes(page)).toBeLessThan(900);
  expect(await height(page)).toBeLessThan(5000);

  // The paused schedules are a chip away, with their count.
  const filters = page.getByRole("group", { name: "Show" });
  const paused = filters.getByRole("button", { name: /^Paused\s*\d+$/u });
  await expect(paused).toBeVisible();
  await paused.click();
  await expect(rows.first()).toContainText("Paused");
  await expect(groups).toHaveCount(1);
  await filters.getByRole("button", { name: /^All/u }).click();
  await expect(groups.first()).toBeVisible();

  // By workspace there is one group of all of them.
  await page.getByLabel("Group by").selectOption("workspace");
  await expect(groups).toHaveCount(1);
});

test("Live draws eight attempts of a runner as cards and the rest as lines, a few feed lines and workspaces first with the count of the rest, and says goals and steps apart @phone", async ({ page, stack }) => {
  const api = await stack.setUp();
  const workspace = await starter(api);
  const person = (await api.query("me", {})).user?.id ?? "";
  seed(stack.governor.gov, { workspaceId: workspace.id, person, agent: "worker", finished: 30, events: 1, queued: 3 });
  for (let at = 0; at < 8; at += 1) await api.command("workspace.create", { name: `Team ${at}`, packs: ["base"] });
  // The test stack has one small runner: the queue's answer is given twenty attempts running in one lane, as a large installation would show.
  await page.route("**/v1/query", async (route) => {
    if (!(route.request().postData() ?? "").includes('"type":"queue"')) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const out = body.output ?? body;
    const first = out.waiting[0] ?? { taskId: "t", rootId: "r", workspaceSlug: "starter" };
    out.runners = [{ id: "r1", name: "big runner", online: true, domains: [], slots: 24, freeSlots: 4, resources: null, engines: [], capabilities: [], hiddenOccupied: 0,
      occupied: Array.from({ length: 20 }, (_, at) => ({ attemptId: `a${at}`, taskId: first.taskId, rootId: first.rootId, title: `Step ${at}`, stepId: null, goalTitle: `Goal ${at}`, agent: "worker", kind: "work", workspaceSlug: first.workspaceSlug, workspaceName: "Starter", startedAt: Date.now() - at * 60_000, tokens: 0, microUsd: 0, doing: [] })) }];
    out.running = 20;
    await route.fulfill({ response, json: body.output ? { ...body, output: out } : out });
  });
  await signIn(page, stack);
  await page.goto(`${stack.url}/live`);
  await expect(page.getByRole("heading", { level: 1, name: "Live" })).toBeVisible();

  // Eight cards, the others one line each behind one button that counts them; the free slots are one line.
  await expect(page.getByTestId("live-run")).toHaveCount(8);
  await expect(page.getByTestId("live-lane").getByText("4 free slots")).toBeVisible();
  const rest = page.getByText("12 more running, as lines");
  await expect(rest).toBeVisible();
  await rest.click();
  await expect(page.getByTestId("live-run-line")).toHaveCount(12);
  expect(await nodes(page)).toBeLessThan(1200);

  // Done and Failed count steps and say how many goals they are in.
  await expect(page.getByTestId("river")).toContainText(/steps · \d+ goals? finished, last hour/u);

  // The feed shows its first lines and counts the others; the workspaces are eight tiles and one more on request.
  await expect(page.getByRole("button", { name: /^Show \d+ earlier events?$/u })).toBeVisible();
  await expect(page.getByTestId("live-tile")).toHaveCount(8);
  await page.getByRole("button", { name: "Show 1 more workspace" }).click();
  await expect(page.getByTestId("live-tile")).toHaveCount(9);
});
