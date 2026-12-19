import { spawn, type ChildProcess } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandOutputs, CommandRequest, CommandType, QueryOutputs, QueryRequest, QueryType } from "../../packages/contracts/src/index";
import { bundleOf, NODE_FLAGS, type PARTS, RUN_ENV } from "../bundle.mjs";

/**
 * Brain's own processes as an installation runs them, each from its bundle, in a folder of their own and on ports of their own: what the
 * test of the bundles and the measurements start. Nothing of the machine's own Brain is read, and no process is given Docker: the launcher
 * clears away the sandboxes it finds when it starts and stops, which would be those of another Brain on this machine.
 */
export type Part = keyof typeof PARTS;
export const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const EMAIL = "maya@example.com";
export const PASSWORD = "correct horse battery";

export interface Running {
  readonly pid: number;
  /** What it printed so far. */
  output(): string;
  /** Asks it to stop and waits until it has; one that has not within ten seconds is killed. */
  stop(): Promise<void>;
}
export interface Api {
  command<T extends CommandType>(type: T, input: CommandRequest<T>): Promise<CommandOutputs[T]>;
  query<T extends QueryType>(type: T, input: QueryRequest<T>): Promise<QueryOutputs[T]>;
  readonly cookie: string;
}

export const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * A port nothing listens on, below the range the system gives out by itself: a part starts seconds after its port was chosen (the store
 * after the Governor), and a port of that range may by then be another server's or the near end of a connection.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_000);
    const probe = createServer();
    const free = await new Promise<boolean>((done) => probe.once("error", () => done(false)).listen(port, "127.0.0.1", () => done(true)));
    if (!free) continue;
    await new Promise((done) => probe.close(done));
    return port;
  }
}

/** Waits until `done` answers true, asking ten times a second; fails with `what` after `ms`. */
export async function until(what: string, done: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`${what} did not happen within ${ms / 1000} s`);
    await wait(100);
  }
}

/** Starts one bundle of `out` (the repository, unless bundles were made elsewhere) with this environment and nothing else of the caller's; `drop` names settings of RUN_ENV to leave out. */
export function start(part: Part, env: Record<string, string>, out = REPO, drop: readonly string[] = []): Running {
  const settings = Object.fromEntries(Object.entries(RUN_ENV).filter(([name]) => !drop.includes(name)));
  const child: ChildProcess = spawn(process.execPath, [...NODE_FLAGS, join(out, bundleOf(part))], { cwd: out, env: { ...settings, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  const keep = (chunk: Buffer): void => { said = `${said}${chunk.toString("utf8")}`.slice(-200_000); };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  return {
    pid: child.pid as number,
    output: () => said,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const late = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await gone;
      clearTimeout(late);
    },
  };
}

export interface Brain {
  readonly url: string;
  readonly storeUrl: string;
  readonly home: string;
  readonly data: string;
  readonly parts: Partial<Record<Part, Running>>;
  stop(): Promise<void>;
}

/**
 * A Brain in `home`: the Governor, then whatever else `parts` names. The runner is the fixture engine's unless `engines` names others,
 * uses the launcher where one is started, and has no sandbox. `home` may hold an earlier run's data, which is used as it is. `env` is
 * added to every part's, and the settings of RUN_ENV `drop` names are left out of it.
 */
export async function startBrain(home: string, options: { readonly parts?: readonly Part[]; readonly out?: string; readonly port?: number; readonly storePort?: number; readonly env?: Record<string, string>; readonly drop?: readonly string[]; readonly slots?: number; readonly engines?: string } = {}): Promise<Brain> {
  const parts = options.parts ?? ["governor", "store", "launcher", "runner"];
  const out = options.out ?? REPO;
  const port = options.port ?? (await freePort());
  const storePort = options.storePort ?? (await freePort());
  const url = `http://127.0.0.1:${port}`;
  const data = join(home, "data");
  const none = join(home, "no-programs");
  mkdirSync(none, { recursive: true });
  const base = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", NODE_ENV: "production", ...(process.env["TMPDIR"] ? { TMPDIR: process.env["TMPDIR"] } : {}), ...options.env };
  const tokenFile = join(home, "runner.token");
  const running: Partial<Record<Part, Running>> = {};
  const brain: Brain = {
    url, storeUrl: `http://127.0.0.1:${storePort}`, home, data, parts: running,
    async stop() { for (const part of ["runner", "launcher", "store", "governor"] as const) await running[part]?.stop(); },
  };
  const answers = async (address: string): Promise<boolean> => { try { return (await fetch(address, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
  const started = async (part: Part, ready: () => boolean | Promise<boolean>): Promise<void> => {
    try { await until(`the ${part} starting`, ready, 60_000); } catch (error) { const said = running[part]?.output(); await brain.stop(); throw new Error(`${error instanceof Error ? error.message : error}\n${said}`); }
  };
  if (parts.includes("governor")) {
    running.governor = start("governor", { ...base, BRAIN_DATA_DIR: data, PORT: String(port), BRAIN_BASE_URL: url, BRAIN_PACKS_DIR: join(REPO, "packs"), BRAIN_STORE_URL: brain.storeUrl, BRAIN_LOCAL_RUNNER_TOKEN_FILE: tokenFile }, out, options.drop);
    await started("governor", () => answers(`${url}/health/ready`));
  }
  if (parts.includes("store")) {
    running.store = start("store", { ...base, BRAIN_STORE_DIR: join(home, "store"), BRAIN_STORE_PUBLIC_KEY_FILE: join(data, "store.pub"), PORT: String(storePort) }, out, options.drop);
    await started("store", () => answers(`${brain.storeUrl}/health`));
  }
  const socket = join(home, "launcher", "launcher.sock");
  if (parts.includes("launcher")) {
    // Its PATH holds nothing but what the caller puts there (a `docker` that only notes what it is asked), never the machine's Docker.
    running.launcher = start("launcher", { ...base, PATH: none, DOCKER_HOST: `unix://${join(none, "docker.sock")}`, BRAIN_LAUNCHER_SOCKET: socket }, out, options.drop);
    await started("launcher", () => (running.launcher as Running).output().includes("launcher listening"));
  }
  if (parts.includes("runner")) {
    const state = join(home, "runner");
    running.runner = start("runner", {
      ...base, BRAIN_GOVERNOR_URL: url, BRAIN_RUNNER_STATE_DIR: state, BRAIN_RUNNER_NAME: "measured", BRAIN_RUNNER_ENGINES: options.engines ?? "fixture", BRAIN_RUNNER_FIXTURE_FOR: "pi,claude,opencode,codex",
      ...(parts.includes("launcher") ? { BRAIN_LAUNCHER_SOCKET: socket } : {}),
      BRAIN_RUNNER_CAPABILITIES: "bash,python3,curl,git", BRAIN_RUNNER_SLOTS: String(options.slots ?? 2),
      ...(existsSync(tokenFile) && !existsSync(join(state, "credential")) ? { BRAIN_RUNNER_ENROLL_TOKEN: readFileSync(tokenFile, "utf8").trim() } : {}),
    }, out, options.drop);
    await started("runner", () => (running.runner as Running).output().includes("connected to"));
  }
  return brain;
}

/** Signs the first person up on a fresh install, or in on one that has them, and answers an API that acts as that person. */
export async function signedIn(brain: Pick<Brain, "url" | "data">): Promise<Api> {
  const { url } = brain;
  const headers = { "content-type": "application/json", origin: url };
  const tokenFile = join(brain.data, "setup.token");
  const response = existsSync(tokenFile)
    ? await fetch(`${url}/v1/command`, { method: "POST", headers, body: JSON.stringify({ type: "setup.create", idempotencyKey: randomUUID(), input: { token: readFileSync(tokenFile, "utf8").trim(), name: "Maya", email: EMAIL, password: PASSWORD } }) })
    : await fetch(`${url}/api/auth/sign-in/email`, { method: "POST", headers, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!response.ok) throw new Error(`sign-in failed: ${response.status} ${await response.text()}`);
  const cookie = response.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
  const call = async (kind: "command" | "query", type: string, input: unknown): Promise<never> => {
    const answered = await fetch(`${url}/v1/${kind}`, { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ type, input, ...(kind === "command" ? { idempotencyKey: randomUUID() } : {}) }) });
    const body = (await answered.json()) as { output?: never; error?: { message: string } };
    if (body.error) throw new Error(`${type}: ${body.error.message}`);
    return body.output as never;
  };
  return { cookie, command: (type, input) => call("command", type, input), query: (type, input) => call("query", type, input) };
}

/** Adds to a workspace a model that answers nowhere (or at `address`), so that work may start. */
export async function connectModel(api: Api, workspaceId: string, address = "http://127.0.0.1:9/v1"): Promise<void> {
  const { content } = await api.query("file.read", { workspaceId, path: "brain.toml" });
  await api.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "${address}"\nmodel = "bench"\n` }] });
}

/** The processor time, in seconds, and the resident memory, in MB, of a process and of those it started (Linux). */
export function used(pid: number): { readonly cpu: number; readonly rss: number } {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const rss = Number(/VmRSS:\s+(\d+)/u.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
  const own = { cpu: (Number(fields[11]) + Number(fields[12])) / 100, rss };
  // Every thread may have started processes of its own.
  const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number);
  return children.map(used).reduce((sum, child) => ({ cpu: sum.cpu + child.cpu, rss: sum.rss + child.rss }), own);
}
