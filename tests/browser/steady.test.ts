import { expect, signIn, starter, test, type Api } from "./stack";

/**
 * Nothing a person is reading or about to press moves when a late answer lands (docs/architecture.md section 10): each page is opened with
 * every answer arriving on its own, the slowest last, and how far its content moved is added up as the browser counts it (layout shift).
 */
const MOST = 0.1;
/** When each answer lands, in milliseconds after it was asked for. */
const LATE: Readonly<Record<string, number>> = { "workspace.get": 100, "task.get": 160, overview: 220, "tasks.list": 320, health: 420, inbox: 520 };
const OTHER = 200;

const step = (id: string, after: string[]): string => `[[step]]\nid = "${id}"\nagent = "worker"\nafter = ${JSON.stringify(after)}\ngoal = """Do ${id}.\nFIXTURE @work reply Done ${id}."""\n`;
const relay = `title = "Relay"\n${["research", "draft", "review"].map((id, at, all) => step(id, at === 0 ? [] : [all[at - 1] ?? ""])).join("")}`;

const operator = 'description = "Restarts containers."\nengine = ["pi"]\nnative = "none"\ntools = ["deploy.restart"]\n[limits]\nturns = 5\ntokens = 20000\nspend_usd = 0\n';
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const restartPlay = 'title = "Restart a container"\n[[step]]\nid = "restart"\nagent = "operator"\ngoal = """Restart it.\nFIXTURE @work tool deploy.restart {"container": "web-1"}"""\n';

async function seed(api: Api): Promise<{ goal: string; step: string; waiting: string }> {
  const workspace = await starter(api);
  await workspace.connectModel();
  await workspace.write({ "plays/relay.toml": relay, "plays/restart.toml": restartPlay, "agents/operator/agent.toml": operator, "agents/operator/prompt.md": "You are the operator.\n", "tools/deploy.restart/tool.toml": restart, "tools/deploy.restart/run.sh": "#!/bin/sh\ncat\n" });
  const run = async (play: string): Promise<string> => (await api.command("task.create", { workspaceId: workspace.id, play, inputs: {} })).taskId;
  const get = (taskId: string) => api.query("task.get", { workspaceId: workspace.id, taskId });
  const goal = await run("relay");
  for (let at = 0; at < 5; at += 1) await run("relay");
  const waiting = await run("restart");
  await expect.poll(async () => (await get(goal)).state, { timeout: 40_000 }).toBe("done");
  await expect.poll(async () => (await api.query("inbox", { workspaceId: workspace.id })).total, { timeout: 40_000 }).toBeGreaterThan(0);
  return { goal, step: (await get(goal)).subtasks[1]?.id ?? "", waiting: (await get(waiting)).subtasks[0]?.id ?? waiting };
}

test("no page moves under the reader while its answers arrive @phone", async ({ page, stack }) => {
  test.setTimeout(150_000);
  const { goal, step: one, waiting } = await seed(await stack.setUp());
  await signIn(page, stack);
  await page.addInitScript({ content: `(() => {
    window.moved = [];
    const name = (node) => node?.nodeType === 1 ? node.tagName.toLowerCase() + (node.dataset.testid ? "[" + node.dataset.testid + "]" : "") + (typeof node.className === "string" ? "." + node.className.trim().split(/\\s+/).slice(0, 2).join(".") : "") : "gone";
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.moved.push({ value: entry.value, what: Math.round(entry.startTime) + "ms " + entry.value.toFixed(3) + " " + entry.sources.slice(0, 3).map((one) => name(one.node) + " " + Math.round(one.previousRect.y) + "+" + Math.round(one.previousRect.height) + ">" + Math.round(one.currentRect.y) + "+" + Math.round(one.currentRect.height)).join(" | ") }); }).observe({ type: "layout-shift", buffered: true });
  })();` });
  await page.route("**/v1/query", async (route) => {
    const { type } = route.request().postDataJSON() as { type: string };
    await new Promise((done) => setTimeout(done, LATE[type] ?? OTHER));
    await route.continue().catch(() => undefined);
  });
  const at = "/w/starter";
  const pages: ReadonlyArray<readonly [string, string]> = [
    ["home", "/"], ["workspace home", at], ["work", "/work"], ["queue", `${at}/work/queue`], ["scheduled", `${at}/work/scheduled`], ["inbox", "/inbox"], ["goal", `${at}/tasks/${goal}`], ["a waiting step's address", `${at}/tasks/${waiting}`],
    ["evidence", `${at}/tasks/${goal}?view=evidence`], ["plan", `${at}/tasks/${goal}?view=plan`], ["timeline", `${at}/tasks/${goal}?view=timeline`], ["a step's address", `${at}/tasks/${one}`], ["memory", `${at}/knowledge/memory`], ["plays", `${at}/knowledge/plays`],
    ["settings", `${at}/settings/general`], ["agents", `${at}/settings/agents`], ["health", `${at}/settings/health`], ["insights", `${at}/insights`], ["live", `${at}/live`], ["users", "/users"], ["profile", "/profile"],
  ];
  const moving: string[] = [];
  for (const [name, path] of pages) {
    await page.goto(`${stack.url}${path}`);
    await page.locator("h1").first().waitFor();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(400);
    const moved = await page.evaluate<Array<{ value: number; what: string }>>("window.moved");
    const total = moved.reduce((sum, entry) => sum + entry.value, 0);
    if (process.env["STEADY_LOG"]) console.log(`${test.info().project.name} ${name}: ${total.toFixed(3)}${moved.filter((entry) => entry.value > 0.02).map((entry) => `\n     ${entry.what}`).join("")}`);
    if (total > MOST) moving.push(`${name} moves by ${total.toFixed(3)}: ${moved.toSorted((a, b) => b.value - a.value)[0]?.what ?? ""}`);
  }
  expect(moving).toEqual([]);
});

test("code fetched ahead of its use that does not arrive leaves the page a person is on", async ({ page, stack }) => {
  await starter(await stack.setUp());
  await signIn(page, stack);
  await page.waitForLoadState("networkidle");
  await page.evaluate("window.here = true");
  const here = (): Promise<unknown> => page.evaluate("window.here").catch(() => undefined);
  await page.route("**/assets/*.js", (route) => route.abort());
  const link = page.getByRole("navigation").getByRole("link", { name: "Settings" });
  const lost = page.waitForEvent("requestfailed", (request) => request.url().includes("/assets/"));
  await link.hover();
  await lost;
  await page.waitForTimeout(500);
  expect(await here()).toBe(true);
  // Needed now, and gone: the new app is loaded.
  await link.click();
  await expect.poll(here).toBeUndefined();
});
