import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../../apps/governor/package.json" with { type: "json" };
import { connectModel, REPO, signedIn, startBrain, until, type Api, type Brain } from "../../scripts/bench/processes";
import { bundle, NODE_FLAGS, PARTS, RUN_ENV } from "../../scripts/bundle.mjs";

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

  it("are started the same way by the image and the demo's services as by `pnpm brain start`", () => {
    const flags = [...NODE_FLAGS, ...Object.entries(RUN_ENV).map(([name, value]) => `${name}=${value}`)];
    const image = readFileSync(join(REPO, "Dockerfile"), "utf8");
    const deploy = readFileSync(join(REPO, "scripts", "deploy-demo.sh"), "utf8");
    for (const flag of flags) expect([flag, image.includes(flag), deploy.includes(flag)]).toEqual([flag, true, true]);
    for (const part of ["launcher", "store", "runner"]) expect(deploy).toContain(`ExecStart=$NODE ${NODE_FLAGS.join(" ")} apps/${part}/dist/main.mjs`);
    expect(image).toContain(`CMD ["node", ${NODE_FLAGS.map((flag) => `"${flag}"`).join(", ")}, "dist/main.mjs"]`);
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
