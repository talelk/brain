import type { JobOffer, Queue, QueueItem, Task } from "@brain/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { STARVED_AFTER_MS } from "../../apps/governor/src/attempts/placement";
import { enrolRunner, type Driver, type Reply } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** A runner is given an attempt only when its sandbox fits (docs/model.md, "Where work runs"; docs/architecture.md section 6, "Resources"). */
const clock = testClock();
const one = (agent: string): string => `title = "${agent}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n`;
const BUILD = { memoryMb: 4096, cpuMillicores: 2000 };

let harness: Harness;
let member: Client;
let workspaceId: string;
const drivers: Driver[] = [];

const script = { checker: () => pass(), thinker: () => "Done.", builder: () => "Done.", tailored: () => "Done.", huge: () => "Done." };
const enrol = async (resources: { memoryMb: number; cpuMillicores: number }, options: { capabilities?: string[]; name?: string; slots?: number } = {}): Promise<Driver> => {
  const driver = await enrolRunner(harness, script, { ...options, resources: { ...resources, sandbox: BUILD } });
  drivers.push(driver);
  return driver;
};
const start = async (play: string): Promise<string> => step(await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play })).taskId), "work").id;
const claim = async (driver: Driver): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing was offered");
  await driver.ack(offer);
  return offer;
};
const finish = async (driver: Driver, offer: JobOffer, reply: Reply | string = "Done."): Promise<void> => void expect((await driver.complete(offer, reply)).status).toBe(200);
const renew = async (driver: Driver, offer: JobOffer): Promise<void> => void expect((await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/renew`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence }) })).status).toBe(200);
const queue = (): Promise<Queue> => member.query("queue", { workspaceId });
const itemOf = async (taskId: string): Promise<QueueItem> => (await queue()).waiting.find((item) => item.taskId === taskId) as QueueItem;
const task = (taskId: string): Promise<Task> => getTask(member, workspaceId, taskId);

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Placed", {
    agents: { thinker: {}, builder: { native: "all" }, tailored: {}, huge: {} },
    plays: { think: one("thinker"), build: one("builder"), tailored: one("tailored"), huge: one("huge") },
  }));
  const agent = (name: string, resources: string) => ({ path: `agents/${name}/agent.toml`, content: `description = "The ${name}."\nengine = ["fixture"]\n[resources]\n${resources}\n` });
  await harness.admin.command("file.write", { workspaceId, files: [agent("tailored", "memory_mb = 3000\ncpus = 1.5"), agent("huge", "memory_mb = 100000\ncpus = 64")] });
  member = await harness.member(workspaceId, "max@example.com", "member");
});
afterEach(async () => {
  await harness.admin.command("workspace.stopAll", { workspaceId });
  for (const driver of drivers.splice(0)) await harness.admin.command("runner.remove", { runnerId: driver.runnerId });
});
afterAll(() => harness.close());

describe("a runner", () => {
  it("is given work while its sandbox fits, and smaller work passes work that does not", async () => {
    const runner = await enrol({ memoryMb: 5000, cpuMillicores: 8000 }, { slots: 8 });
    const first = await start("build");
    const running = await claim(runner);
    expect([running.task.id, running.reserve]).toEqual([first, BUILD]);
    const blocked = await start("build");
    const small = await start("think");
    // 904 MB are free: the second build waits, the thinker passes it.
    expect((await itemOf(blocked)).wait).toEqual({ kind: "resources", needMb: 4096, freeMb: 904, needMillicores: 2000, freeMillicores: 6000 });
    expect((await itemOf(small)).wait).toMatchObject({ kind: "slot" });
    const passed = await claim(runner);
    expect([passed.task.id, passed.reserve]).toEqual([small, { memoryMb: 512, cpuMillicores: 500 }]);
    // 392 MB are free: nothing more fits.
    await start("think");
    expect(await runner.claim()).toBeNull();
    const { runners } = await harness.admin.query("runners.list", {});
    expect(runners[0]?.resources).toMatchObject({ memoryMb: 5000, reservedMemoryMb: 4608, reservedCpuMillicores: 2500 });
    expect((await queue()).runners[0]?.resources).toMatchObject({ reservedMemoryMb: 4608 });
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    const page = await (await harness.anonymous.fetch("/metrics", { headers: { authorization: "Bearer scrape-token-123" } })).text();
    delete process.env["BRAIN_METRICS_TOKEN"];
    expect(page).toContain('brain_runner_memory_mb{state="capacity"} 5000');
    expect(page).toContain('brain_runner_memory_mb{state="reserved"} 4608');
    expect((await task(small)).attempts[0]?.reserve).toEqual({ memoryMb: 512, cpuMillicores: 500 });
  });

  it("takes nothing behind work that has waited ten minutes for room it could give, so that work starts next", async () => {
    const runner = await enrol({ memoryMb: 5000, cpuMillicores: 8000 }, { slots: 8 });
    await start("build");
    const running = await claim(runner);
    const blocked = await start("build");
    clock.advance(STARVED_AFTER_MS);
    await renew(runner, running);
    await runner.heartbeat([running.attemptId]);
    const small = await start("think");
    expect(await runner.claim()).toBeNull();
    // What a person reads says the same: the thinker waits behind it although it fits.
    expect([(await itemOf(blocked)).wait.kind, (await itemOf(small)).wait.kind]).toEqual(["resources", "slot"]);
    await finish(runner, running);
    // The checker of the finished build is small and behind it: the build starts first.
    expect((await claim(runner)).task.id).toBe(blocked);
  });

  it("never passes its CPU, and gives an agent its own numbers clamped to the most a sandbox of it gets", async () => {
    const runner = await enrol({ memoryMb: 64_000, cpuMillicores: 3500 }, { slots: 8 });
    await start("tailored");
    expect((await claim(runner)).reserve).toEqual({ memoryMb: 3000, cpuMillicores: 1500 });
    const second = await start("huge");
    // 2000 millicores are free and the agent asks for more than any sandbox gets: it is given the most there is.
    expect((await claim(runner)).reserve).toEqual(BUILD);
    const third = await start("think");
    expect(await runner.claim()).toBeNull();
    expect((await itemOf(third)).wait).toMatchObject({ kind: "resources", needMillicores: 500, freeMillicores: 0 });
    expect(second).toBeTruthy();
  });

  it("tries work whose sandbox ran out of memory once more with the next size, then fails it with the limit", async () => {
    const runner = await enrol({ memoryMb: 64_000, cpuMillicores: 32_000 }, { slots: 8 });
    const id = await start("think");
    const full = (mb: number): Reply => ({ outcome: "failed", result: "", failure: { reason: "limit", cause: "memory", infrastructure: false, detail: `the sandbox ran out of memory: it had ${mb} MB`, limit: { name: "agent.memory_mb", value: mb, used: null, agent: "thinker" } } });
    await finish(runner, await claim(runner), full(512));
    const again = await claim(runner);
    expect([again.task.id, again.reserve]).toEqual([id, { memoryMb: 1024, cpuMillicores: 1000 }]);
    await finish(runner, again, full(1024));
    const ended = await task(id);
    expect(ended.state).toBe("failed");
    expect(ended.attempts.filter((attempt) => attempt.kind === "work").map((attempt) => attempt.failure?.limit)).toEqual([
      { name: "agent.memory_mb", value: 512, used: null, agent: "thinker" }, { name: "agent.memory_mb", value: 1024, used: null, agent: "thinker" },
    ]);

    // A sandbox that already had the runner's most cannot grow: the work fails at once.
    await harness.admin.command("workspace.stopAll", { workspaceId });
    const big = await start("build");
    await finish(runner, await claim(runner), full(4096));
    expect((await task(big)).state).toBe("failed");
  });

  it("says that work whose sandbox ran out of memory waits for a runner that gives one more, when none online does", async () => {
    const large = await enrol({ memoryMb: 64_000, cpuMillicores: 32_000 }, { slots: 8, name: "large" });
    const id = await start("think");
    await finish(large, await claim(large), { outcome: "failed", result: "", failure: { reason: "limit", cause: "memory", infrastructure: false, detail: "the sandbox ran out of memory: it had 512 MB", limit: { name: "agent.memory_mb", value: 512, used: null, agent: "thinker" } } });
    await harness.admin.command("runner.remove", { runnerId: drivers.pop()!.runnerId });
    const small = await enrolRunner(harness, script, { name: "small", resources: { memoryMb: 512, cpuMillicores: 500, sandbox: { memoryMb: 512, cpuMillicores: 500 } } });
    drivers.push(small);
    expect((await itemOf(id)).wait).toEqual({ kind: "resources", needMb: 513, freeMb: 512, needMillicores: 0, freeMillicores: 0, over: 512 });
    expect(await small.claim()).toBeNull();
  });

  it("counts ahead of an entry only what waits for a runner that could take that entry", async () => {
    await harness.admin.command("file.write", { workspaceId, files: [
      { path: "tools/disk.use/tool.toml", content: 'description = "Needs docker."\neffect = "read"\nneeds = ["docker"]\n' },
      { path: "tools/disk.use/run.sh", content: "#!/bin/sh\ncat\n" },
      { path: "tools/gpu.use/tool.toml", content: 'description = "Needs a GPU."\neffect = "read"\nneeds = ["gpu"]\n' },
      { path: "tools/gpu.use/run.sh", content: "#!/bin/sh\ncat\n" },
      { path: "agents/dockerer/agent.toml", content: 'description = "Uses docker."\nengine = ["fixture"]\ntools = ["disk.use"]\n' }, { path: "agents/dockerer/prompt.md", content: "You do.\n" },
      { path: "agents/gpuer/agent.toml", content: 'description = "Uses a GPU."\nengine = ["fixture"]\ntools = ["gpu.use"]\n' }, { path: "agents/gpuer/prompt.md", content: "You do.\n" },
      { path: "plays/docker.toml", content: one("dockerer") }, { path: "plays/gpu.toml", content: one("gpuer") },
    ] }).catch((e: { problems?: unknown }) => { throw new Error(JSON.stringify(e.problems)); });
    await enrol({ memoryMb: 64_000, cpuMillicores: 32_000 }, { capabilities: ["docker"], name: "with docker", slots: 1 });
    await enrol({ memoryMb: 64_000, cpuMillicores: 32_000 }, { capabilities: ["gpu"], name: "with a gpu", slots: 1 });
    const a = await start("docker");
    const b = await start("docker");
    const c = await start("gpu");
    expect([(await itemOf(a)).wait, (await itemOf(b)).wait, (await itemOf(c)).wait]).toEqual([{ kind: "slot", ahead: 0 }, { kind: "slot", ahead: 1 }, { kind: "slot", ahead: 0 }]);
  });
});
