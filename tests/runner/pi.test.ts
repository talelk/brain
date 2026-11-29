import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { NativeLevel, ResumeCall } from "@brain/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { PiEngine } from "../../apps/runner/src/engines/pi";
import type { EngineEvent, EngineSessionSpec } from "../../apps/runner/src/engines/port";
import { bareRepository, tempDir } from "./git-repo";
import { runnerWorld } from "./world";

/**
 * The Pi adapter against the real Pi library and a scripted model gateway on loopback (OpenAI-compatible chat completions, streamed).
 * No model is involved: the gateway answers each request with the next step of the script, a tool call or the final text.
 */
type Step = { tool: string; args: Record<string, unknown> } | { text: string };
interface Message { role: string; content?: unknown; tool_call_id?: string }
interface Seen { authorization: string | undefined; model: unknown; tools: string[]; path: string; messages: Message[] }

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

async function gateway(steps: Step[]): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}") as { model?: unknown; tools?: Array<{ function?: { name?: string } }>; messages?: Message[] };
      const step = steps[seen.length] ?? { text: "nothing left in the script" };
      seen.push({ authorization: request.headers.authorization, model: body.model, tools: (body.tools ?? []).map((tool) => tool.function?.name ?? ""), path: request.url ?? "", messages: body.messages ?? [] });
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: `c${seen.length}`, object: "chat.completion.chunk", created: 1, model: "main", choices, ...extra })}\n\n`;
      const delta = "tool" in step
        ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        : { role: "assistant", content: step.text };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(chunk([{ index: 0, delta, finish_reason: null }]) + chunk([{ index: 0, delta: {}, finish_reason: "tool" in step ? "tool_calls" : "stop" }]) + chunk([], { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) + "data: [DONE]\n\n");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function run(native: NativeLevel, steps: Step[], limits: Partial<EngineSessionSpec["limits"]> = {}, commandEnv?: Record<string, string>): Promise<{ events: EngineEvent[]; seen: Seen[]; workDir: string; requests: Array<[string, unknown]> }> {
  const { baseUrl, seen } = await gateway(steps);
  const workDir = tempDir("pi-work");
  const stateDir = tempDir("pi-state");
  const engine = new PiEngine();
  const spec: EngineSessionSpec = {
    attemptId: "a1", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl, token: "attempt-token", name: "main" }, native, workDir, outDir: stateDir, stateDir, ...(commandEnv ? { commandEnv } : {}),
    tools: [{ name: "task.note", description: "Writes a note on the shared board.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, effect: "read" }],
    limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20, ...limits },
  };
  const signal = new AbortController().signal;
  const events: EngineEvent[] = [];
  const requests: Array<[string, unknown]> = [];
  await engine.start(spec, signal);
  for await (const event of engine.events(signal)) {
    events.push(event);
    if (event.kind === "tool.request") { requests.push([event.tool, event.input]); await engine.toolResult(event.callId, '{"id":"note-1"}'); }
  }
  await engine.dispose();
  return { events, seen, workDir, requests };
}

const kinds = (events: EngineEvent[]): string[] => events.map((event) => event.kind);

describe("the Pi adapter", () => {
  it("is ready when the Pi library is installed", async () => {
    expect(await new PiEngine().probe()).toMatchObject({ id: "pi", ready: true, version: expect.stringMatching(/^\d+\.\d+\.\d+/u) as string });
  });

  it("offers Pi's own tools at native all, runs them in the working copy and reports each as a native call", async () => {
    const ran = await run("all", [
      { tool: "write", args: { path: "notes/a.md", content: "hello from pi\n" } },
      { tool: "bash", args: { command: "cat notes/a.md && pwd" } },
      { tool: "task_note", args: { text: "wrote the note" } },
      { text: "Wrote notes/a.md." },
    ]);
    // The gateway is called with the attempt's token and the route as the model; the model is offered exactly Pi's tools and the workspace tool.
    expect(ran.seen).toHaveLength(4);
    expect(ran.seen[0]).toMatchObject({ authorization: "Bearer attempt-token", model: "main", path: "/v1/chat/completions" });
    expect([...ran.seen[0]!.tools].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "read", "task_note", "write"]);
    expect(readFileSync(join(ran.workDir, "notes/a.md"), "utf8")).toBe("hello from pi\n");
    const calls = ran.events.filter((event) => event.kind === "native.call");
    expect(calls.map((event) => [event.name, event.input])).toEqual([["write", { path: "notes/a.md", content: "hello from pi\n" }], ["bash", { command: "cat notes/a.md && pwd" }]]);
    const results = ran.events.filter((event) => event.kind === "native.result");
    expect(results.map((event) => [event.callId, event.ok])).toEqual(calls.map((event) => [event.callId, true]));
    expect(results[1]!.output).toContain("hello from pi");
    expect(results[1]!.output).toContain(ran.workDir);
    // The workspace tool is not a native call: it goes to the runner.
    expect(ran.requests).toEqual([["task.note", { text: "wrote the note" }]]);
    expect(ran.events.filter((event) => event.kind === "text" && event.channel === "assistant").map((event) => (event as { text: string }).text)).toEqual(["Wrote notes/a.md."]);
    expect(ran.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 400, outputTokens: 80, turns: 4 });
    expect(ran.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
  });

  it("gives the commands it runs the variables of the session, and takes them back after it", async () => {
    const steps: Step[] = [{ tool: "bash", args: { command: 'echo "token=$BRAIN_MODEL_TOKEN"' } }, { text: "Done." }];
    const given = await run("all", steps, {}, { BRAIN_MODEL_TOKEN: "attempt-token" });
    expect(given.events.find((event) => event.kind === "native.result")).toMatchObject({ output: expect.stringContaining("token=attempt-token") as string });
    expect(process.env["BRAIN_MODEL_TOKEN"]).toBeUndefined();
    const without = await run("all", steps);
    expect(without.events.find((event) => event.kind === "native.result")).toMatchObject({ output: expect.stringMatching(/^token=\s*$/u) as string });
  });

  it("offers only reading and searching at native read, and nothing of its own at native none", async () => {
    const read = await run("read", [{ tool: "write", args: { path: "b.md", content: "must not exist" } }, { text: "I cannot write." }]);
    expect([...read.seen[0]!.tools].sort()).toEqual(["find", "grep", "ls", "read", "task_note"]);
    // A model that calls a tool it was not offered gets an error from Pi; nothing is written and nothing is reported as a native call.
    expect(existsSync(join(read.workDir, "b.md"))).toBe(false);
    expect(kinds(read.events)).not.toContain("native.call");
    const none = await run("none", [{ text: "Nothing to do." }]);
    expect(none.seen[0]!.tools).toEqual(["task_note"]);
    expect(none.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
  });

  it("stops a session that keeps calling tools past the agent's turns, with the numbers as the reason", async () => {
    const ran = await run("all", Array.from({ length: 8 }, (_unused, index) => ({ tool: "bash", args: { command: `echo ${index}` } })), { maxTurns: 3 });
    expect(ran.events.at(-1)).toMatchObject({ kind: "stopped", reason: "limit" });
    expect((ran.events.at(-1) as { detail: string }).detail).toMatch(/of 3 turns/u);
    expect(ran.seen.length).toBeLessThanOrEqual(5);
  });
});

const textOf = (message: Message | undefined): string => (typeof message?.content === "string" ? message.content : ((message?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join(""));

describe("a Pi session that is reopened", () => {
  const note = { name: "task.note", description: "Writes a note on the shared board.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, effect: "write" as const };
  const spec = (baseUrl: string, stateDir: string, workDir: string, resume?: EngineSessionSpec["resume"]): EngineSessionSpec => ({
    attemptId: "a1", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl, token: "attempt-token", name: "main" }, native: "all", workDir, outDir: stateDir, stateDir,
    tools: [note], limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20 }, ...(resume ? { resume } : {}),
  });

  /** A session cut off at the moment `at` says, as a runner that is lost leaves it: its file as it was then. */
  async function cutOff(steps: Step[], at: (event: EngineEvent) => boolean): Promise<{ saved: string; workDir: string }> {
    const { baseUrl } = await gateway(steps);
    const workDir = tempDir("pi-work");
    const stateDir = tempDir("pi-state");
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    let file = "";
    let saved = "";
    await engine.start(spec(baseUrl, stateDir, workDir), signal);
    for await (const event of engine.events(signal)) {
      if (event.kind === "session") file = event.file;
      if (at(event)) { saved = readFileSync(join(stateDir, file), "utf8"); break; }
      if (event.kind === "tool.request") await engine.toolResult(event.callId, '{"id":"note-1"}');
    }
    await engine.dispose();
    expect(file).toMatch(/^pi\/sessions\/.+\.jsonl$/u);
    return { saved, workDir };
  }

  async function reopen(saved: string, workDir: string, calls: ResumeCall[], subtractUsage: boolean) {
    const { baseUrl, seen } = await gateway([{ text: "Done after the interruption." }]);
    const stateDir = tempDir("pi-other");
    mkdirSync(join(stateDir, "pi", "sessions"), { recursive: true });
    const sessionFile = join(stateDir, "pi", "sessions", "resume.jsonl");
    writeFileSync(sessionFile, saved);
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    const events: EngineEvent[] = [];
    await engine.start(spec(baseUrl, stateDir, workDir, { sessionFile, calls, note: "You were interrupted. Go on.", subtractUsage }), signal);
    for await (const event of engine.events(signal)) events.push(event);
    await engine.dispose();
    return { seen, events, sessionFile };
  }

  const callsNote = (event: EngineEvent): boolean => event.kind === "tool.request";
  const written: Step[] = [{ tool: "bash", args: { command: "echo made > made.txt" } }, { tool: "task_note", args: { text: "made it" } }];

  it("goes on in the same conversation, answers the unfinished call from the record and runs no command again", async () => {
    let engineCallId = "";
    const lost = await cutOff(written, (event) => { if (event.kind === "tool.request") engineCallId = event.engineCallId ?? ""; return callsNote(event); });
    expect(engineCallId).toBe("call_2");
    writeFileSync(join(lost.workDir, "made.txt"), "untouched");
    const again = await reopen(lost.saved, lost.workDir, [{ engineCallId, tool: "task.note", input: { text: "made it" }, state: "unknown", output: null }], false);
    expect(again.seen).toHaveLength(1);
    const messages = again.seen[0]!.messages;
    expect(messages.map((message) => message.role)).toEqual(["developer", "user", "assistant", "tool", "assistant", "tool", "user"]);
    expect(textOf(messages[1])).toBe("Do the scripted work.");
    expect(textOf(messages[5])).toContain("The outcome of this call is unknown: it was started, and whether it happened is not known. Do not call it again until that is resolved");
    expect(textOf(messages[6])).toBe("You were interrupted. Go on.");
    expect(readFileSync(join(lost.workDir, "made.txt"), "utf8")).toBe("untouched");
    // The same attempt counts what its session had used, and the session goes on in the file it was given.
    expect(again.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 300, outputTokens: 60, turns: 3 });
    expect(again.events.find((event) => event.kind === "session")).toEqual({ kind: "session", file: "pi/sessions/resume.jsonl" });
    expect(readFileSync(again.sessionFile, "utf8")).toContain("Done after the interruption.");
    expect(again.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
  });

  it("tells the model what the record says of a finished call, and that a command of its own may have run", async () => {
    const finished = await cutOff(written, callsNote);
    const answered = await reopen(finished.saved, finished.workDir, [{ engineCallId: "call_2", tool: "task.note", input: {}, state: "succeeded", output: { id: "note-7" } }], true);
    expect(textOf(answered.seen[0]!.messages[5])).toBe('{"id":"note-7"}');
    // Another attempt that goes on in this session starts its own count.
    expect(answered.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 100, outputTokens: 20, turns: 1 });

    const running = await cutOff([{ tool: "bash", args: { command: "sleep 5" } }], (event) => event.kind === "native.call");
    const interrupted = await reopen(running.saved, running.workDir, [], false);
    expect(textOf(interrupted.seen[0]!.messages[3])).toBe("Interrupted: whether this finished is not known. Check its effect before repeating it.");
  });

  it("starts a new session from the whole task, and says so, when the saved one holds no conversation", async () => {
    const header = `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: new Date().toISOString(), cwd: "/work" })}\n`;
    const fresh = await reopen(header, tempDir("pi-work"), [], false);
    expect(fresh.events.some((event) => event.kind === "text" && event.channel === "diagnostic" && event.text.includes("could not be reopened"))).toBe(true);
    expect(fresh.seen[0]!.messages.map((message) => message.role)).toEqual(["developer", "user"]);
    expect(textOf(fresh.seen[0]!.messages[1])).toBe("Do the scripted work.");
    expect(fresh.events.find((event) => event.kind === "session")).not.toEqual({ kind: "session", file: "pi/sessions/resume.jsonl" });
  });
});

describe("a Pi attempt that is lost", () => {
  it("goes on in the same conversation on another runner, from the save point the first one reported", async () => {
    const first = await gateway([{ tool: "task_note", args: { text: "looked" } }]);
    const tool = { name: "task.note", description: "Writes a note.", effect: "write" as const, runs: "brain" as const, inputSchema: { type: "object", properties: { text: { type: "string" } } } };
    const model = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] });
    const offered = (world: Awaited<ReturnType<typeof runnerWorld>>, baseUrl: string) => ({ agent: { engines: ["pi"] }, tools: [world.gov.tool("task.note", tool)], model: model(baseUrl) });
    const lost = await runnerWorld({ engines: ["pi"] });
    // The second request to the model fails, with nothing left to try: the attempt ends there.
    const failing = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
      request.on("end", () => {
        if (raw.includes('"role":"tool"')) { response.writeHead(400, { "content-type": "application/json" }); response.end('{"error":{"message":"the model went away"}}'); return; }
        void fetch(`${first.baseUrl}/chat/completions`, { method: "POST", body: raw }).then(async (answer) => { response.writeHead(200, { "content-type": "text/event-stream" }); response.end(await answer.text()); });
      });
    });
    servers.push(failing);
    await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
    const offer = lost.gov.offer(offered(lost, `http://127.0.0.1:${(failing.address() as AddressInfo).port}/v1`));
    await lost.runner.runOnce();
    expect(lost.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed" });
    const point = lost.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    expect(point).toMatchObject({ engine: "pi", engineVersion: expect.stringMatching(/^1\./u) as string });
    const session = new TextDecoder().decode(lost.gov.blobs.get(point.session!.digest));
    // The attempt's model token is not in what was saved.
    expect(session).not.toContain(`model-token-${offer.attemptId}`);

    const second = await gateway([{ text: "Finished." }]);
    const next = await runnerWorld({ engines: ["pi"] });
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      ...offered(next, second.baseUrl),
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "task.note was made", calls: [] },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished." });
    expect(next.gov.eventsOf(again.attemptId, "status").some((event) => event.detail.endsWith("the pi session is reopened"))).toBe(true);
    const messages = second.seen[0]!.messages;
    expect(messages.filter((message) => message.role === "assistant").length).toBeGreaterThanOrEqual(1);
    expect(textOf(messages.at(-1))).toContain("This session was reopened from where it was last saved");
    expect(textOf(messages.at(-1))).toContain("task.note was made");
    expect(next.gov.brainCalls).toEqual([]);
  });
});
describe("a Pi attempt that goes on in a new session", () => {
  it("is sent the task, what the working copy already changed and the record, on the files another engine left", async () => {
    const origin = bareRepository({ "a.txt": "a\n" });
    const projects = [{ name: "app", repo: origin.repo, branch: "main", access: "write" as const, network: [] }];
    const lost = await runnerWorld();
    const first = lost.gov.offer({ agent: { native: "all" }, projects, task: { goal: "FIXTURE write app/a.txt changed\nFIXTURE write app/b.txt new\nFIXTURE fail lost" } });
    await lost.runner.runOnce();
    const point = lost.gov.eventsOf(first.attemptId, "savepoint").at(-1)!;
    const model = await gateway([{ text: "Finished." }]);
    const next = await runnerWorld({ engines: ["pi"] });
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"] }, projects, inheritedStates: [{ attemptId: first.attemptId, commits: point.stateCommits }], store: first.store!,
      model: { gatewayUrl: model.baseUrl, routes: [{ provider: "openai-compatible", route: "main", contextTokens: 200_000, compactAt: 0.7 }] },
      task: { goal: "Finish the change." },
      resume: { from: first.attemptId, seq: 1, at: 0, engine: point.engine, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "## Still required\n| Goal: Finish the change.", calls: [] },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished." });
    expect(next.gov.eventsOf(again.attemptId, "status").map((event) => event.detail)).toContainEqual(expect.stringContaining("with a new session built from the record: the session was saved by fixture, and pi runs now") as string);
    const messages = model.seen[0]!.messages;
    expect(messages.map((message) => message.role)).toEqual(["developer", "user"]);
    const task = textOf(messages[1]);
    expect(task).toContain("Finish the change.");
    expect(task).toContain("# Earlier work on this task");
    expect(task).toContain("## Already changed in the working copy\nM app/a.txt\nA app/b.txt");
    expect(task).toContain("## The record\n## Still required\n| Goal: Finish the change.");
  });
});
