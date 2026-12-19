import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../../apps/governor/package.json" with { type: "json" };
import { connectModel, freePort, REPO, signedIn, startBrain, until, type Api, type Brain, type Part } from "../../scripts/bench/processes";
import { bundle, bundleOf, NODE_FLAGS, PARTS, RUN_ENV } from "../../scripts/bundle.mjs";

/**
 * Brain's processes as an installation runs them (docs/architecture.md section 1): each is bundled into a folder of its own, started from
 * its bundle and asked for what it reads from beside itself.
 */
const base = mkdtempSync(join(tmpdir(), "brain-bundle-"));
const out = join(base, "built");
let brain: Brain;
let api: Api;

beforeAll(async () => {
  await bundle(undefined, out);
  // A bundle finds the packages it does not hold, and the Governor the web app, as it does in a checkout: by where it lies.
  for (const part of Object.keys(PARTS)) symlinkSync(join(REPO, "apps", part, "node_modules"), join(out, "apps", part, "node_modules"));
  mkdirSync(join(out, "apps", "web"), { recursive: true });
  brain = await startBrain(join(base, "home"), { out });
  api = await signedIn(brain);
}, 120_000);
afterAll(async () => {
  await brain?.stop();
  rmSync(base, { recursive: true, force: true });
});

describe("the bundled processes", () => {
  it("have beside each bundle the files its code reads there, as the sources hold them", () => {
    for (const [part, spec] of Object.entries(PARTS)) {
      for (const [file, place] of Object.entries(spec.files)) {
        const copy = join(out, "apps", part, "dist", place);
        expect(existsSync(copy), copy).toBe(true);
        expect(readFileSync(copy, "utf8")).toBe(readFileSync(join(REPO, "apps", part, file), "utf8"));
      }
    }
  });

  it("are started with the flags of `pnpm brain start` by the image and the demo's services, the image's Governor on jemalloc", () => {
    const image = readFileSync(join(REPO, "Dockerfile"), "utf8");
    const deploy = readFileSync(join(REPO, "scripts", "deploy-demo.sh"), "utf8");
    for (const flag of Object.entries(RUN_ENV).map(([name, value]) => `${name}=${value}`)) expect([flag, deploy.includes(flag), image.includes(flag)]).toEqual([flag, true, false]);
    for (const part of ["launcher", "store", "runner"]) expect(deploy).toContain(`ExecStart=$NODE ${NODE_FLAGS.join(" ")} apps/${part}/dist/main.mjs`);
    expect(image).toContain(`CMD ["node", ${NODE_FLAGS.map((flag) => `"${flag}"`).join(", ")}, "dist/main.mjs"]`);
    // The C library's settings do nothing beside jemalloc, which the image installs and loads first (docs/architecture.md section 11).
    expect(image).toMatch(/apt-get install -y --no-install-recommends libjemalloc2\b/u);
    expect(image).toMatch(/^\s+LD_PRELOAD=\/usr\/local\/lib\/libjemalloc\.so\.2 \\$/mu);
    // The build fails unless a Node started as the Governor has jemalloc mapped: a preload that fails is only a warning.
    expect(image).toMatch(/^RUN node -e .*\/proc\/self\/maps.*libjemalloc/mu);
    expect(image).toMatch(/^\s+MALLOC_CONF=narenas:1,background_thread:true,[a-z_:0-9,]+$/mu);
  });

  it("start a Governor that makes its database, reads the packs, says its version and verifies its log in the reading thread", async () => {
    const { workspaceId } = await api.command("workspace.create", { name: "Bundled", packs: ["base"] });
    expect((await api.query("health", { workspaceId })).version).toBe(pkg.version);
    // The thread is a bundle of its own, with no loader for TypeScript.
    expect(await api.query("audit.verify", {})).toMatchObject({ ok: true });
    expect(brain.parts.governor?.output()).not.toMatch(/level=error/u);
  }, 60_000);

  it("start a store that answers, a launcher that answers on its socket, and a runner that enrols and runs a goal to its result", async () => {
    expect((await (await fetch(`${brain.storeUrl}/health`)).text()).trim()).toBe("ok");
    const health = await new Promise<string>((done, fail) => {
      request({ socketPath: join(brain.home, "launcher", "launcher.sock"), path: "/v1/health" }, (response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); }).on("end", () => done(body));
      }).on("error", fail).end();
    });
    // It was given no Docker, and the proxy it holds the code of is not started with it.
    expect(JSON.parse(health)).toMatchObject({ docker: false });
    expect(brain.parts.launcher?.output()).not.toMatch(/egress proxy listening/u);

    const workspaceId = (await api.query("me", {})).workspaces.find((one) => one.name === "Bundled")!.id;
    await connectModel(api, workspaceId);
    const { taskId } = await api.command("task.create", { workspaceId, goal: "Write one line about the weather." });
    let state = "";
    await until("the goal being planned by the runner", async () => {
      const task = await api.query("task.get", { workspaceId, taskId });
      state = task.state;
      return state === "done" || state === "needs_you";
    }, 60_000);
    expect(["done", "needs_you"]).toContain(state);
    expect(brain.parts.runner?.output()).not.toMatch(/Cannot find|ENOENT/u);
  }, 90_000);
});

/** A process started in a way it refuses: it ends with 1 and says, in two plain lines, what is wrong and what to do, with none of its source. */
function refused(command: readonly string[], env: Record<string, string>, wrong: RegExp, todo: RegExp): void {
  const ran = spawnSync(process.execPath, command, { cwd: out, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: base, ...env }, encoding: "utf8", timeout: 30_000 });
  const said = ran.stderr.trim().split("\n");
  expect([ran.status, said.length], ran.stderr.slice(-2000)).toEqual([1, 2]);
  expect(said[0]).toMatch(wrong);
  expect(said[1]).toMatch(/^What to do: /u);
  expect(said[1]).toMatch(todo);
  expect(Math.max(...`${ran.stdout}\n${ran.stderr}`.split("\n").map((line) => line.length))).toBeLessThan(600);
}
const part = (name: Part, env: Record<string, string>, wrong: RegExp, todo: RegExp): void => refused([...NODE_FLAGS, join(out, bundleOf(name))], env, wrong, todo);

describe("a refusal at start", () => {
  let held: Server;
  let taken: string;
  beforeAll(async () => {
    taken = String(await freePort());
    held = createServer();
    await new Promise<void>((listening) => { held.listen(Number(taken), "127.0.0.1", () => listening()); });
  });
  afterAll(() => { held.close(); });
  const file = (name: string, content: string): string => { const path = join(base, name); writeFileSync(path, content, { mode: 0o600 }); return path; };

  it("of the Governor says another schema, a port taken, a key file, a missing or bad setting in plain words", () => {
    const old = join(base, "old-schema");
    mkdirSync(old);
    const db = new Database(join(old, "brain.db"));
    db.exec("CREATE TABLE instance(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE tasks(id TEXT)");
    db.close();
    part("governor", { BRAIN_DATA_DIR: old }, /^The Brain Governor did not start: .*brain\.db was made by another version of Brain; it is kept as it is and not opened\.$/u, /mv .*old-schema .*old-schema\.old/u);
    part("governor", { BRAIN_DATA_DIR: join(base, "fresh"), PORT: taken }, new RegExp(`port ${taken} of 127\\.0\\.0\\.1 is already in use`, "u"), /PORT \(BRAIN_PORT with pnpm brain start\)/u);
    part("governor", {}, /BRAIN_DATA_DIR must name/u, /pnpm brain start/u);
    part("governor", { BRAIN_DATA_DIR: join(base, "fresh"), PORT: "three" }, /PORT is "three", which is not a port/u, /1 to 65535/u);
    part("governor", { BRAIN_DATA_DIR: join(base, "fresh"), BRAIN_BASE_URL: "brain.example" }, /BRAIN_BASE_URL is "brain\.example", which is not a web address/u, /http:\/\//u);
    part("governor", { BRAIN_DATA_DIR: file("a-file", "") }, /a file stands in its place/u, /another folder/u);
    const damaged = join(base, "damaged");
    mkdirSync(damaged);
    writeFileSync(join(damaged, "brain.db"), "not a database ".repeat(400));
    part("governor", { BRAIN_DATA_DIR: damaged }, /brain\.db is damaged or is no database/u, /pnpm brain restore/u);
    const keyed = join(base, "short-key");
    mkdirSync(keyed);
    writeFileSync(join(keyed, "instance.key"), "short", { mode: 0o600 });
    part("governor", { BRAIN_DATA_DIR: keyed }, /instance\.key must be a 64-byte file only its owner can read/u, /pnpm brain restore/u);
  }, 120_000);

  it("of the store, the launcher and the runner says the same way what is wrong and what to do", async () => {
    const store = { BRAIN_STORE_DIR: join(base, "repos"), BRAIN_STORE_PUBLIC_KEY_FILE: join(brain.data, "store.pub") };
    part("store", {}, /^The Brain git store did not start: BRAIN_STORE_DIR and BRAIN_STORE_PUBLIC_KEY_FILE must be set\.$/u, /store\.pub/u);
    part("store", { ...store, PORT: taken }, /is already in use/u, /BRAIN_STORE_PORT/u);
    part("store", { ...store, BRAIN_STORE_PUBLIC_KEY_FILE: file("bad.pub", "no key") }, /bad\.pub holds no public key/u, /restart the Governor/u);
    const socket = join(base, "sock", "l.sock");
    part("launcher", { BRAIN_LAUNCHER_SOCKET: socket, BRAIN_LAUNCHER_SOCKET_GROUP: "brain" }, /^The Brain launcher did not start: BRAIN_LAUNCHER_SOCKET_GROUP must be a numeric group id\.$/u, /getent group/u);
    part("launcher", { BRAIN_LAUNCHER_SOCKET: socket, BRAIN_LAUNCHER_HOST_COMMANDS: file("commands.json", "{") }, /commands\.json cannot be used/u, /host-commands\.example\.json/u);
    // A pin that is miswritten would leave its image unpinned.
    part("launcher", { BRAIN_LAUNCHER_SOCKET: socket, BRAIN_LAUNCHER_IMAGE_DIGESTS: "brain-sandbox-engin=sha256:0" }, /BRAIN_LAUNCHER_IMAGE_DIGESTS holds "brain-sandbox-engin=sha256:0", which pins no sandbox image/u, /brain-sandbox-tool or brain-sandbox-engine/u);
    part("launcher", { BRAIN_LAUNCHER_SOCKET: socket, BRAIN_LAUNCHER_ENGINE_IDLE_MS: "soon" }, /BRAIN_LAUNCHER_ENGINE_IDLE_MS is "soon"/u, /whole number|set BRAIN_LAUNCHER_ENGINE_IDLE_MS to one/u);
    const runner = { BRAIN_RUNNER_STATE_DIR: join(base, "refused-runner") };
    part("runner", { ...runner, BRAIN_GOVERNOR_URL: brain.url }, /^The Brain runner did not start: this runner is not enrolled yet\.$/u, /BRAIN_RUNNER_ENROLL_TOKEN/u);
    part("runner", { ...runner, BRAIN_GOVERNOR_URL: brain.url, BRAIN_RUNNER_ENROLL_TOKEN: "not-a-token-of-this-brain" }, /refused the enrolment token/u, /Health/u);
    part("runner", { ...runner, BRAIN_GOVERNOR_URL: `http://127.0.0.1:${await freePort()}`, BRAIN_RUNNER_ENROLL_TOKEN: "x".repeat(40) }, /does not answer \(ECONNREFUSED\)/u, /BRAIN_GOVERNOR_URL/u);
    part("runner", { ...runner, BRAIN_RUNNER_ENGINES: "pi,gpt" }, /names "gpt", which no runner knows/u, /fixture, pi, claude/u);
    part("runner", { ...runner, BRAIN_RUNNER_SLOTS: "many" }, /BRAIN_RUNNER_SLOTS is "many"/u, /set BRAIN_RUNNER_SLOTS to one/u);
  }, 120_000);

  it("of `pnpm brain start` says the same way a setting it cannot use, before it builds or starts anything", () => {
    refused(["--import", join(REPO, "node_modules", "tsx", "dist", "loader.mjs"), join(REPO, "scripts", "brain.ts"), "start"], { BRAIN_HOME: join(base, "brain-start"), BRAIN_PORT: "all" }, /^Brain did not start: BRAIN_PORT is "all", which is not a port\.$/u, /1 to 65535/u);
    expect(existsSync(join(base, "brain-start"))).toBe(false);
  }, 60_000);
});

