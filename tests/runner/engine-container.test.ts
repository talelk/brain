import { execFile, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { engineSandboxArgs } from "../../apps/launcher/src/engine-sandbox";
import type { EngineChannel } from "../../apps/runner/src/engines/sandboxed";
import type { Launcher } from "../../apps/runner/src/launcher-client";
import { solidPng } from "../unit/images-fixtures";
import { bareRepository } from "./git-repo";
import { compactingGateway, gateway, LONG_STEPS, NOTE_TOOL, smallWindow, textOf } from "./model-gateway";
import { runnerWorld } from "./world";

/**
 * Native resume, compaction after an overflow and yields inside a real engine sandbox: real Pi in a container of the engine image, with the
 * launcher's own container shape and a scripted model gateway. It needs Docker and the image, so it runs only when the image is named:
 *
 *   docker build -f deploy/engine-sandbox.Dockerfile -t brain-sandbox-engine-test .
 *   BRAIN_TEST_ENGINE_IMAGE=brain-sandbox-engine-test pnpm exec vitest run tests/runner/engine-container.test.ts
 *
 * Name a test tag: `brain-sandbox-engine` is the image a Brain on this host runs. Two things differ from the launcher's container: the
 * host's network instead of the egress proxy, so that the gateway on loopback is reached, and no launcher label, so that a launcher on
 * this host does not take the container for one of its own.
 */
const IMAGE = process.env["BRAIN_TEST_ENGINE_IMAGE"];

/** Removes the container, which may be gone already (`--rm`). */
const remove = (name: string): Promise<unknown> => promisify(execFile)("docker", ["rm", "-f", name], { timeout: 30_000 }).catch(() => undefined);

function containers(attemptsRoot: () => string): Launcher & { names: string[] } {
  const launcher = {
    names: [] as string[],
    health: async () => ({ docker: true, missingImages: [] }),
    runTool: async () => { throw new Error("no tool sandbox in this test"); },
    hostCommand: async () => { throw new Error("no host commands in this test"); },
    openEngine: async (request: Parameters<Launcher["openEngine"]>[0]): Promise<EngineChannel> => {
      const name = `brain-test-${process.pid}-${launcher.names.length}-${request.requestId}`;
      launcher.names.push(name);
      const args = engineSandboxArgs({
        name, requestId: request.requestId, cpuMillicores: request.cpuMillicores, memoryMb: request.memoryMb, attemptDirectory: join(attemptsRoot(), request.attemptId),
        work: request.work, user: `${process.getuid!()}:${process.getgid!()}`, network: ["--network", "host"],
      });
      args.splice(args.indexOf("--label"), 2);
      args[args.length - 1] = IMAGE!;
      const child = spawn("docker", args, { stdio: ["pipe", "pipe", "inherit"] });
      child.stdin.on("error", () => undefined);
      child.stdout.setEncoding("utf8");
      let exit: number | undefined;
      child.on("close", (code) => { if (code !== null) exit = code; });
      return {
        exitCode: () => exit,
        send: async (line) => { child.stdin.write(line); },
        lines: () => (async function* () { let rest = ""; for await (const chunk of child.stdout) { rest += String(chunk); const lines = rest.split("\n"); rest = lines.pop() ?? ""; yield* lines; } })(),
        close: async () => { child.stdin.end(); await remove(name); },
      };
    },
  };
  return launcher;
}

async function sandboxedRunner(drainMs = 5000) {
  let root = "";
  const launcher = containers(() => root);
  const world = await runnerWorld({ engines: ["pi"], launcher, unsandboxedForTests: false, attemptTimeoutMs: 120_000, drainMs });
  root = join(world.stateDir, "attempts");
  return { ...world, launcher };
}

describe.skipIf(!IMAGE)("a check that verifies, in an engine sandbox", () => {
  it("runs the setup and each command in the container, on the work's files, and leaves no container behind", { timeout: 180_000 }, async () => {
    const origin = bareRepository({ "total.txt": "42\n" });
    const runner = await sandboxedRunner();
    const offer = runner.gov.offer({
      kind: "check", agent: { engines: ["pi"], native: "all" }, projects: [{ name: "app", repo: origin.repo, branch: "main", access: "write", network: [], setup: "echo ready > ready.log" }],
      context: { review: [{ attemptId: "w1", agent: "dev", result: "Done.", toolCalls: [], files: [{ name: "report.md", ...runner.gov.blob("# Report") }] }] },
      verify: [
        { kind: "command", name: "app: pwd", command: "pwd && cat total.txt ready.log /out/report.md && echo built > build.log", project: "app" },
        { kind: "command", name: "app: no", command: "echo 'one test failed' >&2; exit 3", project: "app" },
        { kind: "command", name: "ls", command: "ls /work" },
      ],
    });
    await runner.runner.runOnce();
    expect(runner.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", engine: "none", output: { verification: [
      { pass: true, exit: 0, tail: "/work/app\n42\nready\n# Report" }, { pass: false, exit: 3, tail: "one test failed" }, { pass: true, exit: 0, tail: "app" },
    ] } });
    expect(runner.launcher.names).toHaveLength(1);
    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
  });
});

describe.skipIf(!IMAGE)("an engine sandbox that is full", () => {
  /** Asks for memory until the kernel steps in. */
  const HOG = "node -e 'const held = []; for (;;) held.push(Buffer.alloc(32e6, 1))'";

  it("has its command killed, and the verification fails the attempt with the memory limit and what the sandbox had", { timeout: 180_000 }, async () => {
    const runner = await sandboxedRunner();
    const offer = runner.gov.offer({ kind: "check", agent: { name: "dev", engines: ["pi"], native: "all" }, reserve: { memoryMb: 256, cpuMillicores: 500 }, verify: [{ kind: "command", name: "build", command: HOG }] });
    await runner.runner.runOnce();
    expect(runner.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "limit", cause: "memory", limit: { name: "agent.memory_mb", value: 256 } } });
    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
  });
});

describe.skipIf(!IMAGE)("a Pi attempt in an engine sandbox", () => {
  it("that is lost reopens its session in another container on another runner, with the same files, and runs no command again", { timeout: 180_000 }, async () => {
    const origin = bareRepository({ "a.txt": "a\n" });
    const projects = [{ name: "app", repo: origin.repo, branch: "main", access: "write" as const, network: [] }];
    const model = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] });
    const made = "echo made >> app/log.txt && echo report > /out/report.md && echo ran in $(pwd)";
    const first = await gateway([{ tool: "bash", args: { command: made } }, { fail: "the model went away" }]);
    const lost = await sandboxedRunner();
    const offer = lost.gov.offer({ agent: { engines: ["pi"], native: "all" }, projects, model: model(first.baseUrl), task: { goal: "Keep a log." } });
    await lost.runner.runOnce();
    expect(lost.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed" });
    expect(lost.gov.eventsOf(offer.attemptId, "native.result").map((event) => event.output)).toEqual(["ran in /work\n"]);
    const point = lost.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    expect(point).toMatchObject({ engine: "pi", engineVersion: expect.stringMatching(/^1\./u) as string });
    const session = new TextDecoder().decode(lost.gov.blobs.get(point.session!.digest));
    expect(session).toContain("ran in /work");
    expect(session).not.toContain(`model-token-${offer.attemptId}`);

    const second = await gateway([{ tool: "bash", args: { command: "cat app/log.txt /out/report.md" } }, { text: "Finished." }]);
    const next = await sandboxedRunner();
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"], native: "all" }, projects, model: model(second.baseUrl), task: { goal: "Keep a log." },
      inheritedStates: [{ attemptId: offer.attemptId, commits: point.stateCommits }], store: offer.store!,
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "a log was kept", calls: [] },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished." });
    expect(next.gov.eventsOf(again.attemptId, "status").map((event) => event.detail)).toContainEqual(expect.stringMatching(/the pi session is reopened$/u) as string);
    expect(next.gov.eventsOf(again.attemptId, "text").map((event) => event.text).join("\n")).not.toContain("could not be reopened");
    // The same conversation: the command of the lost run with its result, then what the reopened session is told.
    const sent = second.seen[0]!.messages;
    expect(sent.map((message) => message.role).slice(1)).toEqual(["user", "assistant", "tool", "user"]);
    expect(textOf(sent[3])).toContain("ran in /work");
    expect(textOf(sent[4])).toContain("This session was reopened from where it was last saved");
    // The files are the lost run's, written once.
    expect(next.gov.eventsOf(again.attemptId, "native.result").map((event) => event.output)).toEqual(["made\nreport\n"]);
    expect(next.gov.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name)).toEqual(["report.md"]);
    // It goes on saving the file it was given: the new run's save point holds the whole conversation.
    const saved = new TextDecoder().decode(next.gov.blobs.get(next.gov.eventsOf(again.attemptId, "savepoint").at(-1)!.session!.digest));
    expect(saved).toContain("ran in /work");
    expect(saved).toContain("This session was reopened from where it was last saved");

    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
    expect([...lost.launcher.names, ...next.launcher.names]).toHaveLength(2);
  });

  it("that overflowed the model's window is compacted when it reopens in another container, and goes on", { timeout: 180_000 }, async () => {
    // The model says the window was passed when the conversation was near it, and the summary Pi then asks for fails: the attempt cannot recover by itself.
    const overflowing = await compactingGateway([LONG_STEPS[0]!, { ...LONG_STEPS[1]!, context: 12_000 }, { fail: async () => undefined, error: "context_length_exceeded: maximum context length is 20000 tokens" }], undefined);
    const lost = await sandboxedRunner();
    const offer = lost.gov.offer({ agent: { engines: ["pi"] }, tools: [lost.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(overflowing.baseUrl), task: { goal: "FIRST-TASK-TEXT" } });
    await lost.runner.runOnce();
    expect(lost.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { cause: "overflow", infrastructure: false } });
    expect(lost.gov.brainCalls).toHaveLength(2);
    const point = lost.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    expect(new TextDecoder().decode(lost.gov.blobs.get(point.session!.digest))).not.toContain('"type":"compaction"');

    // The Governor sends such work on once, marked to be compacted.
    const model = await compactingGateway([{ say: "Finished after compacting." }], "SUMMARY-ON-RESUME");
    const next = await sandboxedRunner();
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"] }, tools: [next.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(model.baseUrl), task: { goal: "FIRST-TASK-TEXT" },
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "two notes were written", calls: [], compact: true },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished after compacting." });
    expect(next.gov.eventsOf(again.attemptId, "status").map((event) => event.detail)).toContainEqual(expect.stringMatching(/the pi session is reopened$/u) as string);
    const said = next.gov.eventsOf(again.attemptId, "text").map((event) => event.text).join("\n");
    expect(said).not.toContain("could not be reopened");
    expect(said).not.toContain("could not be compacted");
    // The summary was asked for before the model was, and stands in place of what it dropped.
    expect(model.summaries()).toBeGreaterThan(0);
    expect(model.seen).toHaveLength(1);
    const sent = model.seen[0]!.map(textOf).join("\n");
    expect(sent).toContain("SUMMARY-ON-RESUME");
    expect(sent).toContain("LATER-NARRATION");
    expect(sent).not.toContain("EARLY-NARRATION");
    expect(textOf(model.seen[0]!.at(-1))).toContain("This session was reopened from where it was last saved");
    expect(next.gov.brainCalls).toEqual([]);
    expect(new TextDecoder().decode(next.gov.blobs.get(next.gov.eventsOf(again.attemptId, "savepoint").at(-1)!.session!.digest))).toContain("SUMMARY-ON-RESUME");

    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
    expect([...lost.launcher.names, ...next.launcher.names]).toHaveLength(2);
  });

  it("is asked over the sandbox channel to yield when its runner stops, ends at its next turn boundary and goes on in another container", { timeout: 180_000 }, async () => {
    const origin = bareRepository({ "a.txt": "a\n" });
    const projects = [{ name: "app", repo: origin.repo, branch: "main", access: "write" as const, network: [] }];
    const model = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] });
    const steps = Array.from({ length: 20 }, (_unused, index) => ({ tool: "bash", args: { command: `echo step-${index} >> app/log.txt && sleep 1` } }));
    const first = await gateway([...steps, { text: "never" }]);
    // A drain time far longer than the script: only the frame that asks the engine can end the session before its answer.
    const stopping = await sandboxedRunner(120_000);
    const offer = stopping.gov.offer({ agent: { engines: ["pi"], native: "all" }, projects, model: model(first.baseUrl), task: { goal: "Keep a log." } });
    const drain = new AbortController();
    const running = stopping.runner.run(drain.signal);
    await expect.poll(() => stopping.gov.eventsOf(offer.attemptId, "native.result").length, { timeout: 60_000 }).toBeGreaterThan(0);
    drain.abort();
    await running;
    const done = stopping.gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "drain" } });
    expect(done.failure).toBeUndefined();
    // The turn that ran was finished, its command with it, and the model was not asked again.
    const ran = stopping.gov.eventsOf(offer.attemptId, "native.result");
    expect(ran.length).toBeLessThan(steps.length);
    expect(ran.every((event) => event.ok)).toBe(true);
    expect(first.seen).toHaveLength(ran.length);
    expect(done.usage.turns).toBe(ran.length);
    const point = stopping.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    expect(point).toMatchObject({ engine: "pi" });

    const second = await gateway([{ tool: "bash", args: { command: "cat app/log.txt" } }, { text: "Finished." }]);
    const next = await sandboxedRunner();
    for (const [digest, bytes] of stopping.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"], native: "all" }, projects, model: model(second.baseUrl), task: { goal: "Keep a log." },
      inheritedStates: [{ attemptId: offer.attemptId, commits: point.stateCommits }], store: offer.store!,
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "a log was kept", calls: [] },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished." });
    expect(next.gov.eventsOf(again.attemptId, "status").map((event) => event.detail)).toContainEqual(expect.stringMatching(/the pi session is reopened$/u) as string);
    // Every turn of the first run, each call with its result, and nothing of a reply that was cut off.
    expect(second.seen[0]!.messages.map((message) => message.role).slice(1)).toEqual(["user", ...ran.flatMap(() => ["assistant", "tool"]), "user"]);
    // Each command of the first run ran once.
    expect(next.gov.eventsOf(again.attemptId, "native.result").map((event) => event.output)).toEqual([ran.map((_event, index) => `step-${index}\n`).join("")]);

    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
  });
});

describe.skipIf(!IMAGE)("a picture for an agent that reads no files, in an engine sandbox", () => {
  it("is read by Pi from the state folder the container mounts, and reaches the model as an image part", { timeout: 180_000 }, async () => {
    const png = solidPng(30, 20);
    const { baseUrl, seen } = await gateway([{ text: "A grey rectangle." }]);
    const runner = await sandboxedRunner();
    const documents = [{ name: "screenshot.png", ...runner.gov.blob(png), type: "image/png", kind: "image" }];
    const offer = runner.gov.offer({
      agent: { engines: ["pi"], native: "none" }, model: { gatewayUrl: baseUrl, routes: [{ provider: "openai-compatible", route: "main", contextTokens: 200_000, compactAt: 0.7, images: true }] },
      task: { goal: "What is in the picture?" }, context: { documents },
    });
    await runner.runner.runOnce();
    expect(runner.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: "A grey rectangle." });
    const parts = seen[0]!.messages.find((message) => message.role === "user")!.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(parts.find((part) => part.type === "image_url")?.image_url?.url).toBe(`data:image/png;base64,${Buffer.from(png).toString("base64")}`);
    expect(execFileSync("docker", ["ps", "-aq", "--filter", `name=brain-test-${process.pid}-`], { encoding: "utf8" })).toBe("");
  });
});
