import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import type { CommandRequest, CommandOutputs, CommandType, QueryOutputs, QueryRequest, QueryType } from "@brain/contracts";
import { createGovernor, type Governor } from "../../apps/governor/src/app";
import type { RunnerConfig } from "../../apps/runner/src/config";
import { Runner } from "../../apps/runner/src/runner";

/**
 * What a browser test runs against: a Governor on a temporary data directory, serving the built web app on a free port, and the real runner on
 * the fixture engine in the same process. A test gets its own, empty, install.
 */
export const PASSWORD = "correct horse battery";
export const NAME = "Maya Haddad";
export const EMAIL = "maya@example.com";

export interface Api {
  command<T extends CommandType>(type: T, input: CommandRequest<T>): Promise<CommandOutputs[T]>;
  query<T extends QueryType>(type: T, input: QueryRequest<T>): Promise<QueryOutputs[T]>;
}
export interface Stack {
  readonly url: string;
  /** What the install prints on a fresh data directory. */
  readonly setupLink: string;
  /** Creates the first account the way the setup page does and answers an API that acts as that person. */
  setUp(): Promise<Api>;
  /** The Starter workspace's id, once there is an account. */
  readonly runnerName: string;
  /** The running Governor, for a test that has to age what is in its database. */
  readonly governor: Governor;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function startStack(storeUrl: string | undefined, approvalWaitMs: number): Promise<{ stack: Stack; stop(): Promise<void> }> {
  const base = join(process.env["TMPDIR"] ?? join(homedir(), ".cache", "brain-tmp"));
  mkdirSync(base, { recursive: true });
  const home = mkdtempSync(join(base, "brain-browser-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const tokenFile = join(home, "runner.token");
  const governor: Governor = await createGovernor({ dataDir: join(home, "data"), baseUrl: url, localRunnerTokenFile: tokenFile, ...(storeUrl ? { storeUrl } : {}) });
  const server: Server = serve({ fetch: governor.app.fetch, port, hostname: "127.0.0.1" }) as Server;
  await new Promise((done) => server.once("listening", done));
  governor.startTimers();

  // The real runner, on the fixture engine standing in for the engines the packs name. Two slots, claiming at once instead of every two seconds.
  const config: RunnerConfig = {
    governorUrl: url, stateDir: join(home, "runner"), name: "browser runner", enrollToken: readFileSync(tokenFile, "utf8").trim(), capabilities: ["bash", "python3", "curl", "git"], engines: ["fixture"],
    fixtureFor: ["pi", "claude", "opencode", "codex"], slots: 2, attemptTimeoutMs: 60_000, drainMs: 5_000, renewEveryMs: 500, sandbox: { cpuMillicores: 1000, memoryMb: 512 }, unsandboxedForTests: true, approval: { pollMs: 250, waitMs: approvalWaitMs },
  };
  const runner = await Runner.connect(config);
  let stopping = false;
  const loops = [
    ...[0, 1].map(async () => { while (!stopping) { try { if (!(await runner.runOnce())) await sleep(100); } catch { await sleep(500); } } }),
    (async () => { while (!stopping) { await runner.heartbeat().catch(() => undefined); await sleep(5000); } })(),
  ];
  await runner.heartbeat();

  const stack: Stack = {
    url, governor, setupLink: `${url}/#token=${readFileSync(join(home, "data", "setup.token"), "utf8").trim()}`, runnerName: config.name,
    async setUp() {
      const response = await fetch(`${url}/v1/command`, {
        method: "POST", headers: { "content-type": "application/json", origin: url },
        body: JSON.stringify({ type: "setup.create", idempotencyKey: crypto.randomUUID(), input: { token: readFileSync(join(home, "data", "setup.token"), "utf8").trim(), name: NAME, email: EMAIL, password: PASSWORD } }),
      });
      if (!response.ok) throw new Error(`setup failed: ${await response.text()}`);
      const cookie = response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
      const call = async (path: string, body: object): Promise<never> => {
        const answer = (await (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: url, cookie }, body: JSON.stringify(body) })).json()) as { output?: never; error?: { message: string; problems?: ReadonlyArray<{ path: string; message: string }> } };
        if (answer.error) throw new Error([answer.error.message, ...(answer.error.problems ?? []).map((problem) => `${problem.path}: ${problem.message}`)].join("; "));
        return answer.output as never;
      };
      return { command: (type, input) => call("/v1/command", { type, input, idempotencyKey: crypto.randomUUID() }), query: (type, input) => call("/v1/query", { type, input }) };
    },
  };
  return {
    stack,
    async stop() {
      stopping = true;
      await Promise.race([Promise.all(loops), sleep(1000)]);
      server.closeAllConnections();
      server.close();
      governor.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** `storeUrl`: the git store the Governor is told of; none unless a test says one. `approvalWaitMs`: how long an attempt stays on its runner for a call that waits for a person. */
export const test = base.extend<{ stack: Stack; storeUrl: string | undefined; approvalWaitMs: number }>({
  storeUrl: [undefined, { option: true }],
  approvalWaitMs: [20_000, { option: true }],
  stack: async ({ storeUrl, approvalWaitMs }, use) => {
    const running = await startStack(storeUrl, approvalWaitMs);
    try { await use(running.stack); } finally { await running.stop(); }
  },
});
export { expect };

/** Signs in on the sign-in page as the person `setUp` made, and lands on Home. */
export async function signIn(page: Page, stack: Stack): Promise<void> {
  await page.goto(stack.url);
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(home(page)).toBeVisible();
}

/** Home's one heading, of every workspace or of one. */
export const home = (page: Page): Locator => page.getByRole("heading", { level: 1, name: "What do you want to accomplish?" });

/** Whether the page has a phone's width: the destinations are a bar at the foot and a goal shows its chain or its record, one at a time. Decided by the width, never by what happens to be visible. */
export const onPhone = (page: Page): boolean => (page.viewportSize()?.width ?? 1440) < 640;

/** The main navigation: the sidebar, or the bar at the foot of a phone. */
export const navigation = (page: Page): Locator => page.getByRole("navigation", { name: "Main" });

/** Goes to one of the five destinations (its link carries its name; the count of what waits sits beside it). */
export async function goTo(page: Page, destination: "Home" | "Work" | "Inbox" | "Knowledge" | "Settings"): Promise<void> {
  await navigation(page).getByRole("link", { name: new RegExp(`^${destination}`, "u") }).click();
}

/** Opens the workspace switcher and answers its menu. */
export async function switcher(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Workspace shown:/u }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

/** Chooses a workspace (or "All workspaces") in the switcher; from Home it opens that Home. */
export async function switchTo(page: Page, name: string): Promise<void> {
  await (await switcher(page)).getByRole("menuitem", { name: new RegExp(`^${name}`, "u") }).click();
}

export async function openWorkspace(page: Page, name: string): Promise<void> {
  await switchTo(page, name);
  await expect(page.getByRole("button", { name: `Workspace shown: ${name}` })).toBeVisible();
  await expect(page).toHaveURL(/\/w\/[^/]+$/u);
  await expect(home(page)).toBeVisible();
}

/** The Starter workspace the first setup made, and what a test writes into it before the person arrives. */
export async function starter(api: Api): Promise<{ id: string; write(files: Record<string, string>): Promise<void>; connectModel(): Promise<void> }> {
  const id = (await api.query("me", {})).workspaces[0]?.id ?? "";
  const write = async (files: Record<string, string>): Promise<void> => {
    await api.command("file.write", { workspaceId: id, files: Object.entries(files).map(([path, content]) => ({ path, content })) });
  };
  return {
    id, write,
    async connectModel() {
      const { content } = await api.query("file.read", { workspaceId: id, path: "brain.toml" });
      await write({ "brain.toml": `${content}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n` });
    },
  };
}
