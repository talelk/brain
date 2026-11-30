import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { FixtureEngine } from "../../apps/runner/src/engines/fixture";
import type { EngineSessionSpec } from "../../apps/runner/src/engines/port";
import { serveEngineHost } from "../../apps/runner/src/engines/sandbox-host";
import { EngineSandboxes } from "../../apps/launcher/src/engine-sandbox";
import { runTool } from "../../apps/launcher/src/tool-sandbox";
import type { EngineSandboxRequest } from "@brain/contracts";
import type { EngineChannel } from "../../apps/runner/src/engines/sandboxed";
import type { Launcher } from "../../apps/runner/src/launcher-client";
import { bareRepository } from "./git-repo";
import { ECHO_SCRIPT, runnerWorld } from "./world";

/**
 * A launcher without Docker: `openEngine` starts the real engine host in this process, serving the fixture under the name of the engine
 * asked for, and speaks the real frame protocol with the runner. The only thing a container would add is the mounts, so the paths the
 * runner sends (`/work`, `/out`, `/state`) are rewritten to the attempt's folders on their way in.
 */
/** With `killedAtStart`, the container is gone as one killed for memory is, the moment a session is asked of it. */
function inProcessLauncher(attemptsRoot: () => string, started: EngineSessionSpec[] = [], killedAtStart = false): Launcher & { opened: EngineSandboxRequest[]; closed: number } {
  const launcher = {
    opened: [] as EngineSandboxRequest[], closed: 0,
    health: async () => ({ docker: true, missingImages: [] }),
    runTool: async () => { throw new Error("no tool sandbox in this test"); },
    hostCommand: async () => { throw new Error("no host commands in this test"); },
    openEngine: async (request: EngineSandboxRequest): Promise<EngineChannel> => {
      launcher.opened.push(request);
      const dir = join(attemptsRoot(), request.attemptId);
      const input = new PassThrough();
      const output = new PassThrough({ encoding: "utf8" });
      let exit: number | undefined;
      void serveEngineHost(input, (text) => { if (!output.writableEnded) output.write(text); }, () => recording(new FixtureEngine(), started)).then(() => output.end());
      return {
        exitCode: () => exit,
        send: async (line) => {
          if (killedAtStart && line.includes('"op":"start"')) { exit = 137; output.end(); return; }
          input.write(line.replace(/"\/(work|out|state)(?=["/])/gu, (_all, name: string) => `"${dir}/${name}`));
        },
        lines: () => (async function* () { let rest = ""; for await (const chunk of output) { rest += String(chunk); const lines = rest.split("\n"); rest = lines.pop() ?? ""; yield* lines; } })(),
        close: async () => { launcher.closed += 1; input.end(); },
      };
    },
  };
  return launcher;
}

/** The engine, keeping the specification of every session it is asked to start. */
function recording(engine: FixtureEngine, started: EngineSessionSpec[]): FixtureEngine {
  const start = engine.start.bind(engine);
  engine.start = async (spec, signal) => { started.push(spec); await start(spec, signal); };
  return engine;
}

describe("the launcher's engine sandbox", () => {
  it("says what a container that ended by itself ended with, and nothing of one it stopped itself", async () => {
    const root = mkdtempSync(join(tmpdir(), "brain-launcher-"));
    for (const folder of ["work", "out", "state"]) mkdirSync(join(root, "a1", folder), { recursive: true });
    const bin = mkdtempSync(join(tmpdir(), "brain-docker-"));
    // A docker that starts the "container", which ends as one killed for memory does unless a line tells it to stay.
    writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = run ] || exit 1\necho \'@brain-engine {"type":"ready"}\'\nread line\n[ "$line" = die ] && exit 137\nread line\nexit 137\n', { mode: 0o755 });
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path}`;
    try {
      const sandboxes = new EngineSandboxes({ attemptsRoot: root, egressGrantsDir: undefined, user: "1000:1000", verifyImage: async () => undefined, idleMs: 60_000 });
      const open = async (requestId: string): Promise<string> => String((await sandboxes.create({ engine: "pi", attemptId: "a1", requestId, cpuMillicores: 500, memoryMb: 512, work: "none", egressHosts: [] })).body["sandboxId"]);
      const died = await open("one");
      sandboxes.input(died, { lines: ["die"] });
      await expect.poll(async () => (await sandboxes.output(died, 0, 100)).body, { timeout: 5000 }).toMatchObject({ closed: true, exitCode: 137 });
      const stopped = await open("two");
      await sandboxes.stop(stopped, 100);
      expect((await sandboxes.output(stopped, 0, 100)).body).not.toHaveProperty("exitCode");
    } finally {
      process.env["PATH"] = path;
      for (const folder of [root, bin]) rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("the launcher's tool sandbox", () => {
  it("mounts neither the working copy nor /out for a run that sees its input only", async () => {
    const root = mkdtempSync(join(tmpdir(), "brain-launcher-"));
    mkdirSync(join(root, "a1", "tools", "rate.lookup"), { recursive: true });
    for (const folder of ["work", "out"]) mkdirSync(join(root, "a1", folder));
    const bin = mkdtempSync(join(tmpdir(), "brain-docker-"));
    writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$1" = run ] || exit 1\necho "$@" >> ${join(bin, "argv")}\necho '{}'\n`, { mode: 0o755 });
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path}`;
    try {
      const options = { attemptsRoot: root, egressGrantsDir: undefined, user: "1000:1000", verifyImage: async () => undefined };
      const run = { attemptId: "a1", tool: "rate.lookup", egressHosts: [], input: "{}", timeoutMs: 5000, secretEnv: {} };
      expect((await runTool(options, { ...run, requestId: "one" })).status).toBe(200);
      expect((await runTool(options, { ...run, requestId: "two", inputOnly: true })).status).toBe(200);
      const [whole, alone] = readFileSync(join(bin, "argv"), "utf8").trim().split("\n");
      expect(whole).toContain(":/work:ro");
      expect(whole).toContain(":/out:rw");
      expect(alone).not.toMatch(/:\/work|:\/out/u);
      expect(alone).toContain("-w /tmp");
    } finally {
      process.env["PATH"] = path;
      for (const folder of [root, bin]) rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("an engine in its sandbox", () => {
  it("is given what its offer reserves, never more than the runner gives one sandbox", async () => {
    let root = "";
    const launcher = inProcessLauncher(() => root);
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false, slots: 2, sandbox: { memoryMb: 2048, cpuMillicores: 1500 } });
    root = join(stateDir, "attempts");
    expect(gov.hellos[0]).toMatchObject({ resources: { memoryMb: 4096, cpuMillicores: 3000, sandbox: { memoryMb: 2048, cpuMillicores: 1500 } } });
    for (const reserve of [{ memoryMb: 512, cpuMillicores: 500 }, { memoryMb: 100_000, cpuMillicores: 64_000 }]) {
      gov.offer({ agent: { engines: ["pi"] }, reserve, task: { goal: "FIXTURE reply ran" } });
      await runner.runOnce();
    }
    expect(launcher.opened.map((request) => [request.memoryMb, request.cpuMillicores])).toEqual([[512, 500], [2048, 1500]]);
  });

  it("that is killed for memory fails the attempt with the limit and what it had", async () => {
    let root = "";
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher: inProcessLauncher(() => root, [], true), unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    const offer = gov.offer({ agent: { engines: ["pi"] }, reserve: { memoryMb: 512, cpuMillicores: 500 }, task: { goal: "FIXTURE reply never" } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "limit", cause: "memory", infrastructure: false, limit: { name: "agent.memory_mb", value: 512, used: null, agent: "worker" } } });
  });

  it("whose verification command is killed for memory runs no verification: the attempt fails with the limit, and no check is recorded as failed", async () => {
    let root = "";
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher: inProcessLauncher(() => root), unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    const offer = gov.offer({ kind: "check", agent: { engines: ["pi"] }, reserve: { memoryMb: 1024, cpuMillicores: 1000 }, verify: [{ kind: "command", name: "build", command: "exit 137" }] });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { cause: "memory", limit: { name: "agent.memory_mb", value: 1024 } } });
  });

  it("gives the commands of an agent with model_in_commands the gateway and the attempt's token, and no other agent's", async () => {
    let root = "";
    const started: EngineSessionSpec[] = [];
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher: inProcessLauncher(() => root, started), unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    for (const modelInCommands of [true, false]) {
      gov.offer({ agent: { engines: ["pi"], native: "all", modelInCommands }, task: { goal: "FIXTURE reply ran" } });
      await runner.runOnce();
    }
    expect(started.map((spec) => spec.commandEnv)).toEqual([{ BRAIN_MODEL_URL: "http://governor.test/model/v1/commands", BRAIN_MODEL_TOKEN: expect.any(String) as string, BRAIN_MODEL_NAME: "main", BRAIN_MODEL_API: "openai-compatible" }, undefined]);
    expect(started[0]!.commandEnv!["BRAIN_MODEL_TOKEN"]).toBe(started[0]!.model.token);
    expect(started.map((spec) => spec.task.includes("BRAIN_MODEL_TOKEN"))).toEqual([true, false]);
  });

  it("sends no event and no result that holds the attempt's model token", async () => {
    let root = "";
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher: inProcessLauncher(() => root), unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    // The fake Governor's token of the first attempt, printed by a command and repeated in the answer.
    const offer = gov.offer({ agent: { engines: ["pi"], native: "all", modelInCommands: true }, task: { goal: "FIXTURE write note.txt model-token-attempt-1\nFIXTURE read note.txt\nFIXTURE reply it is model-token-attempt-1" } });
    await runner.runOnce();
    expect(offer.attemptId).toBe("attempt-1");
    expect(gov.completions.get(offer.attemptId)!.result).toBe("it is [redacted]");
    expect(JSON.stringify(gov.events.get(offer.attemptId))).not.toContain("model-token-attempt-1");
  });

  it("is asked to yield over the sandbox channel, and ends there at its next turn boundary", async () => {
    let root = "";
    // A drain time far longer than the script: only the frame that asks the engine can end the session early.
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher: inProcessLauncher(() => root), unsandboxedForTests: false, drainMs: 60_000 });
    root = join(stateDir, "attempts");
    const offer = gov.offer({ agent: { engines: ["pi"] }, task: { goal: `${"FIXTURE usage 1 1\nFIXTURE sleep 50\n".repeat(40)}FIXTURE reply never` } });
    const drain = new AbortController();
    const running = runner.run(drain.signal);
    // The session is running: it has reported what it used.
    await expect.poll(() => gov.eventsOf(offer.attemptId, "usage").length, { timeout: 5000 }).toBeGreaterThan(0);
    drain.abort();
    await running;
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "drain" } });
  });

  it("runs setup and the session over the sandbox channel, with the working copy mounted for the agent's native level", async () => {
    let root = "";
    const launcher = inProcessLauncher(() => root);
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    // An engine that runs sandboxed may be given native tools, so the runner states the capability.
    expect(gov.hellos[0]).toMatchObject({ engines: ["pi"], capabilities: ["bash", "native-tools"] });
    const origin = bareRepository({ "a.txt": "a\n", ".gitignore": "*.log\n" });
    const offer = gov.offer({
      agent: { engines: ["pi"], native: "all" }, model: { gatewayUrl: "https://Brain.Example.test:8443/model/v1", routes: [{ provider: "openai-compatible", route: "main", contextTokens: 200_000, compactAt: 0.7 }] },
      projects: [{ name: "app", repo: origin.repo, branch: "main", access: "write", network: ["registry.npmjs.org", "*.example.test", "*"], setup: "echo installed > setup.log" }],
      tools: [gov.tool("task.note", { runs: "brain", inputSchema: { type: "object" } })],
      task: { goal: 'FIXTURE read app/setup.log\nFIXTURE write app/b.txt b\\n\nFIXTURE tool task.note {"text": "hello"}\nFIXTURE reply done: %last%' },
    });
    await runner.runOnce();
    expect(launcher.opened).toEqual([{ engine: "pi", attemptId: offer.attemptId, requestId: `engine-${offer.attemptId}-1`, cpuMillicores: 1000, memoryMb: 1024, work: "rw", egressHosts: ["brain.example.test:8443", "registry.npmjs.org", "*"] }]);
    expect(launcher.closed).toBe(1);
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "succeeded", engine: "pi", result: 'done: {"ok":true}' });
    expect(gov.eventsOf(offer.attemptId, "native.result")[0]).toMatchObject({ ok: true, output: "installed\n" });
    expect(gov.eventsOf(offer.attemptId, "status").map((event) => event.detail)).toContain("the egress proxy grants exact host names only, so these are not reachable: *.example.test");
    expect(Buffer.from(gov.artifacts.find((artifact) => artifact.kind === "patch")!.bytes).toString("utf8")).toContain("+b");
  });

  it("mounts the working copy read-only for a reading agent, not at all for one without native tools, and runs no setup for either", async () => {
    let root = "";
    const launcher = inProcessLauncher(() => root);
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    const origin = bareRepository({ "a.txt": "a\n" });
    const projects = [{ name: "app", repo: origin.repo, branch: "main", access: "read" as const, network: [], setup: "exit 9" }];
    const reader = gov.offer({ agent: { engines: ["pi"], native: "read" }, projects, task: { goal: "FIXTURE read app/a.txt\nFIXTURE reply %last%" } });
    const talker = gov.offer({ agent: { engines: ["pi"], native: "none" }, projects, task: { goal: "FIXTURE reply nothing to read" } });
    await runner.runOnce();
    await runner.runOnce();
    expect(launcher.opened.map((request) => request.work)).toEqual(["ro", "none"]);
    expect(gov.completions.get(reader.attemptId)).toMatchObject({ outcome: "succeeded", result: "a\n" });
    expect(gov.completions.get(talker.attemptId)).toMatchObject({ outcome: "succeeded", result: "nothing to read" });
  });

  it("runs a check's verifications in a sandbox of the agent's engine, on the projects they name and with only their hosts, and starts no session", async () => {
    let root = "";
    const started: EngineSessionSpec[] = [];
    const launcher = inProcessLauncher(() => root, started);
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    const origin = bareRepository({ "a.txt": "a\n" });
    const named = (name: string, network: string[]) => ({ name, repo: origin.repo, branch: "main", access: "write" as const, network, setup: "echo ready > ready.log" });
    const offer = gov.offer({
      kind: "check", agent: { engines: ["pi"], native: "all" }, projects: [named("app", ["registry.npmjs.org"]), named("other", ["pypi.org"])],
      verify: [{ kind: "command", name: "app: ok", command: "cat a.txt ready.log", project: "app" }, { kind: "command", name: "app: no", command: "exit 4", project: "app" }],
    });
    await runner.runOnce();
    expect(launcher.opened).toEqual([{ engine: "pi", attemptId: offer.attemptId, requestId: `verify-${offer.attemptId}-1`, cpuMillicores: 1000, memoryMb: 1024, work: "rw", egressHosts: ["registry.npmjs.org"] }]);
    expect(launcher.closed).toBe(1);
    expect(started).toEqual([]);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", engine: "none", output: { verification: [{ pass: true, exit: 0, tail: "a\nready" }, { pass: false, exit: 4 }] } });
  });

  it("gives a replay's sandboxes the model gateway and no other host, for its setup, its session and its verifications", async () => {
    let root = "";
    const launcher = inProcessLauncher(() => root);
    const { gov, runner, stateDir } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false });
    root = join(stateDir, "attempts");
    const projects = [{ name: "app", repo: bareRepository({ "a.txt": "a\n" }).repo, branch: "main", access: "write" as const, network: ["registry.npmjs.org", "*"], setup: "echo installed > setup.log" }];
    const model = { gatewayUrl: "https://brain.example.test:8443/model/v1", routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] };
    gov.offer({ agent: { engines: ["pi"], native: "all" }, model, projects, mocks: [], task: { goal: "FIXTURE reply replayed" } });
    gov.offer({ kind: "check", agent: { engines: ["pi"], native: "all" }, projects, mocks: [], verify: [{ kind: "command", name: "app: ok", command: "cat a.txt", project: "app" }] });
    await runner.runOnce();
    await runner.runOnce();
    expect(launcher.opened.map((request) => request.egressHosts)).toEqual([["brain.example.test:8443"], []]);
  });

  it("fails the attempt as the runner's problem when the sandbox cannot start, and never runs the engine in the runner", async () => {
    const launcher: Launcher = { health: async () => ({ docker: true, missingImages: [] }), runTool: async () => { throw new Error("unused"); }, hostCommand: async () => { throw new Error("unused"); }, openEngine: async () => { throw new Error("engine sandbox create failed 503: docker run failed") ; } };
    const { gov, runner } = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false });
    const offer = gov.offer({ agent: { engines: ["pi"] }, tools: [gov.tool("echo.back", { script: ECHO_SCRIPT })] });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "runner", infrastructure: true, detail: "engine sandbox create failed 503: docker run failed" } });
  });

  it("does not state native tools while the engine image is missing: the engine then runs in the runner, with its own tools off", async () => {
    const launcher: Launcher = { health: async () => ({ docker: true, missingImages: ["brain-sandbox-engine"] }), runTool: async () => { throw new Error("unused"); }, hostCommand: async () => { throw new Error("unused"); }, openEngine: async () => { throw new Error("unused"); } };
    const { gov } = await runnerWorld({ engines: ["pi"], launcher, capabilities: ["bash", "native-tools"] });
    expect(gov.hellos[0]).toMatchObject({ engines: ["pi"], capabilities: ["bash"] });
  });
});
