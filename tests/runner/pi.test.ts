import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NativeLevel, ResumeCall } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { PiEngine } from "../../apps/runner/src/engines/pi";
import type { EngineEvent, EngineSessionSpec, EngineUsage } from "../../apps/runner/src/engines/port";
import { bareRepository, tempDir } from "./git-repo";
import { compactingGateway, type CompactingStep, gateway, LONG_STEPS, NOTE_TOOL, type Seen, smallWindow, type Step, textOf } from "./model-gateway";
import { runnerWorld } from "./world";

/** The Pi adapter against the real Pi library and a scripted model gateway on loopback. */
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

  it("shows the model whole lines of a long file and the line to go on from, so that nothing between two parts is skipped", async () => {
    const lines = Array.from({ length: 1_500 }, (_unused, at) => `line ${at + 1} ${"of the terms ".repeat(3)}`);
    const shown = async (offset?: number): Promise<string> => {
      const { seen } = await run("all", [{ tool: "write", args: { path: "terms.txt", content: `${lines.join("\n")}\n` } }, { tool: "read", args: { path: "terms.txt", ...(offset === undefined ? {} : { offset }) } }, { text: "Read." }]);
      return textOf(seen.at(-1)!.messages.at(-1));
    };
    const read: string[] = [];
    for (let from = 1, parts = 0; parts < 10; parts += 1) {
      const text = await shown(from === 1 ? undefined : from);
      expect(text.length).toBeLessThanOrEqual(16_000);
      const next = /\n\n\[Lines (\d+)-(\d+) are shown\. Use offset=(\d+) to continue\.\]$/u.exec(text);
      read.push(...text.replace(/\n\n\[[^\]]*\]$/u, "").trimEnd().split("\n"));
      if (!next) break;
      expect(Number(next[1])).toBe(from);
      from = Number(next[3]);
    }
    expect(read.map((line) => line.trimEnd())).toEqual(lines.map((line) => line.trimEnd()));
  });

  it("stops a session that keeps calling tools past the agent's turns, with the numbers as the reason", async () => {
    const ran = await run("all", Array.from({ length: 8 }, (_unused, index) => ({ tool: "bash", args: { command: `echo ${index}` } })), { maxTurns: 3 });
    expect(ran.events.at(-1)).toMatchObject({ kind: "stopped", reason: "limit" });
    expect((ran.events.at(-1) as { detail: string }).detail).toMatch(/of 3 turns/u);
    expect(ran.seen.length).toBeLessThanOrEqual(5);
  });

  it("goes on after a reply that was cut in the middle: the answer it then writes is the result, and its limits still hold", async () => {
    const command = (index: number): Step => ({ tool: "bash", args: { command: `echo ${index}` } });
    const [answered, spent] = await Promise.all([
      run("all", [command(0), { cut: "I was say" }, command(1), { text: "Done." }]),
      run("all", [command(0), { cut: "I was say" }, ...Array.from({ length: 10 }, (_unused, index) => command(index + 1))], { maxTokens: 1_000 }),
    ]);
    expect(answered.events.filter((event) => event.kind === "text")).toMatchObject([{ channel: "diagnostic", text: "I was say" }, { channel: "assistant", text: "Done." }]);
    expect(answered.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
    // Past its share of the tokens no tool is offered any more, and past all of them it is stopped for the limit, not for the reply that was cut.
    expect(spent.seen.at(-1)!.tools).toEqual([]);
    expect(spent.events.at(-1)).toMatchObject({ kind: "stopped", reason: "limit" });
  });
});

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

  async function reopen(saved: string, workDir: string, calls: ResumeCall[], used?: EngineUsage) {
    const { baseUrl, seen } = await gateway([{ text: "Done after the interruption." }]);
    const stateDir = tempDir("pi-other");
    mkdirSync(join(stateDir, "pi", "sessions"), { recursive: true });
    const sessionFile = join(stateDir, "pi", "sessions", "resume.jsonl");
    writeFileSync(sessionFile, saved);
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    const events: EngineEvent[] = [];
    await engine.start(spec(baseUrl, stateDir, workDir, { sessionFile, calls, note: "You were interrupted. Go on.", ...(used ? { used } : {}) }), signal);
    for await (const event of engine.events(signal)) events.push(event);
    await engine.dispose();
    return { seen, events, sessionFile };
  }

  const callsNote = (event: EngineEvent): boolean => event.kind === "tool.request";
  /** What an attempt had used by its save point: so many replies of the gateway above. */
  const replies = (turns: number): EngineUsage => ({ inputTokens: 100 * turns, outputTokens: 20 * turns, cachedInputTokens: 0, microUsd: 0, turns });
  const written: Step[] = [{ tool: "bash", args: { command: "echo made > made.txt" } }, { tool: "task_note", args: { text: "made it" } }];

  it("goes on in the same conversation, answers the unfinished call from the record and runs no command again", async () => {
    let engineCallId = "";
    const lost = await cutOff(written, (event) => { if (event.kind === "tool.request") engineCallId = event.engineCallId ?? ""; return callsNote(event); });
    expect(engineCallId).toBe("call_2");
    writeFileSync(join(lost.workDir, "made.txt"), "untouched");
    const again = await reopen(lost.saved, lost.workDir, [{ engineCallId, tool: "task.note", input: { text: "made it" }, state: "unknown", output: null }], replies(2));
    expect(again.seen).toHaveLength(1);
    const messages = again.seen[0]!.messages;
    expect(messages.map((message) => message.role)).toEqual(["developer", "user", "assistant", "tool", "assistant", "tool", "user"]);
    expect(textOf(messages[1])).toBe("Do the scripted work.");
    expect(textOf(messages[5])).toContain("The outcome of this call is unknown: it was started, and whether it happened is not known. Do not call it again until that is resolved");
    expect(textOf(messages[6])).toBe("You were interrupted. Go on.");
    expect(readFileSync(join(lost.workDir, "made.txt"), "utf8")).toBe("untouched");
    // The same attempt counts on from what it had used by its save point, and the session goes on in the file it was given.
    expect(again.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 300, outputTokens: 60, turns: 3 });
    expect(again.events.find((event) => event.kind === "session")).toEqual({ kind: "session", file: "pi/sessions/resume.jsonl" });
    expect(readFileSync(again.sessionFile, "utf8")).toContain("Done after the interruption.");
    expect(again.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
  });

  it("tells the model what the record says of a finished call, and that a command of its own may have run", async () => {
    const finished = await cutOff(written, callsNote);
    const answered = await reopen(finished.saved, finished.workDir, [{ engineCallId: "call_2", tool: "task.note", input: {}, state: "succeeded", output: { id: "note-7" } }]);
    expect(textOf(answered.seen[0]!.messages[5])).toBe('{"id":"note-7"}');
    // Another attempt that goes on in this session starts its own count.
    expect(answered.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 100, outputTokens: 20, turns: 1 });

    // The same attempt, in a session whose first reply another attempt made: that one is not counted again.
    const continued = await reopen(finished.saved, finished.workDir, [], replies(1));
    expect(continued.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 200, outputTokens: 40, turns: 2 });

    const running = await cutOff([{ tool: "bash", args: { command: "sleep 5" } }], (event) => event.kind === "native.call");
    const interrupted = await reopen(running.saved, running.workDir, [], replies(1));
    expect(textOf(interrupted.seen[0]!.messages[3])).toBe("Interrupted: whether this finished is not known. Check its effect before repeating it.");
  });

  it("starts a new session from the whole task, and says so, when the saved one holds no conversation", async () => {
    const header = `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: new Date().toISOString(), cwd: "/work" })}\n`;
    const fresh = await reopen(header, tempDir("pi-work"), [], replies(2));
    expect(fresh.events.some((event) => event.kind === "text" && event.channel === "diagnostic" && event.text.includes("could not be reopened"))).toBe(true);
    expect(fresh.seen[0]!.messages.map((message) => message.role)).toEqual(["developer", "user"]);
    expect(textOf(fresh.seen[0]!.messages[1])).toBe("Do the scripted work.");
    expect(fresh.events.find((event) => event.kind === "session")).not.toEqual({ kind: "session", file: "pi/sessions/resume.jsonl" });
    // The new session of the same attempt counts on from what the attempt had used.
    expect(fresh.events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 300, turns: 3 });
  });
});

describe("a Pi attempt that is lost", () => {
  it("goes on in the same conversation on another runner, from the save point the first one reported", async () => {
    // The second request to the model is refused, with nothing left to try: the attempt ends there.
    const first = await gateway([{ tool: "task_note", args: { text: "looked" } }, { fail: "the model went away" }]);
    const tool = { name: "task.note", description: "Writes a note.", effect: "write" as const, runs: "brain" as const, inputSchema: { type: "object", properties: { text: { type: "string" } } } };
    const model = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] });
    const offered = (world: Awaited<ReturnType<typeof runnerWorld>>, baseUrl: string) => ({ agent: { engines: ["pi"] }, tools: [world.gov.tool("task.note", tool)], model: model(baseUrl) });
    const lost = await runnerWorld({ engines: ["pi"] });
    const offer = lost.gov.offer(offered(lost, first.baseUrl));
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

describe("a Pi session that is compacted", () => {
  it("is saved at once, and reopens on another runner with the summary in place of what it dropped", async () => {
    const lost = await runnerWorld({ engines: ["pi"] });
    const compactions = (): Array<{ session: { digest: string; bytes: number } }> => lost.gov.eventsOf("attempt-1", "savepoint")
      .filter((point) => point.session !== undefined && new TextDecoder().decode(lost.gov.blobs.get(point.session.digest)).includes('"type":"compaction"')) as never;
    // The request after the compaction is held until the save point it caused has arrived, and then fails: no turn has ended since,
    // no call had an effect and the session has not failed yet, so nothing else could have taken it.
    let savedWhileRunning = 0;
    const waitThenFail = async (): Promise<void> => {
      for (let tries = 0; tries < 200 && compactions().length === 0; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
      savedWhileRunning = compactions().length;
    };
    const first = await compactingGateway([...LONG_STEPS, { fail: waitThenFail }], "SUMMARY-MARKER: two notes were written.");
    const offer = lost.gov.offer({ agent: { engines: ["pi"] }, tools: [lost.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(first.baseUrl), task: { goal: "FIRST-TASK-TEXT" } });
    expect(offer.attemptId).toBe("attempt-1");
    await lost.runner.runOnce();
    expect(first.summaries()).toBeGreaterThan(0);
    expect(savedWhileRunning).toBe(1);
    expect(lost.gov.brainCalls).toHaveLength(3);
    const point = lost.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;

    const second = await gateway([{ text: "Finished." }]);
    const next = await runnerWorld({ engines: ["pi"] });
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"] }, tools: [next.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(second.baseUrl), task: { goal: "FIRST-TASK-TEXT" },
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "three notes were written", calls: [] },
    });
    await next.runner.runOnce();
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished." });
    expect(next.gov.eventsOf(again.attemptId, "text").map((event) => event.text).join("\n")).not.toContain("could not be reopened");
    const sent = second.seen[0]!.messages.map(textOf);
    expect(sent[1]).toContain("SUMMARY-MARKER");
    expect(sent.join("\n")).toContain("LATER-NARRATION");
    expect(sent.join("\n")).not.toContain("EARLY-NARRATION");
    expect(sent.at(-1)).toContain("This session was reopened from where it was last saved");
    expect(next.gov.brainCalls).toEqual([]);
  });

  it("is compacted when it is reopened because it outgrew the model's window, and goes on", async () => {
    const lost = await runnerWorld({ engines: ["pi"] });
    // Long enough to compact, and never past the share of the window that makes Pi compact by itself.
    const refused = await compactingGateway([LONG_STEPS[0]!, LONG_STEPS[1]!, { fail: async () => undefined }], "never asked");
    const offer = lost.gov.offer({ agent: { engines: ["pi"] }, tools: [lost.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(refused.baseUrl), task: { goal: "FIRST-TASK-TEXT" } });
    await lost.runner.runOnce();
    expect(refused.summaries()).toBe(0);
    const point = lost.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    const second = await compactingGateway([{ say: "Finished after compacting." }], "SUMMARY-ON-RESUME");
    const next = await runnerWorld({ engines: ["pi"] });
    for (const [digest, bytes] of lost.gov.blobs) next.gov.blobs.set(digest, bytes);
    const again = next.gov.offer({
      agent: { engines: ["pi"] }, tools: [next.gov.tool("task.note", NOTE_TOOL)], model: smallWindow(second.baseUrl), task: { goal: "FIRST-TASK-TEXT" },
      resume: { from: offer.attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "two notes were written", calls: [], compact: true },
    });
    await next.runner.runOnce();
    expect(second.summaries()).toBeGreaterThan(0);
    expect(next.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Finished after compacting." });
    expect(next.gov.eventsOf(again.attemptId, "text").map((event) => event.text).join("\n")).not.toContain("could not be compacted");
    const compacted = next.gov.eventsOf(again.attemptId, "savepoint").at(-1)?.session;
    expect(new TextDecoder().decode(next.gov.blobs.get(compacted!.digest))).toContain("SUMMARY-ON-RESUME");
  });

  /** One run of the engine on a window of 20,000 tokens, from the session `saved` when there is one, and the session's file as it leaves it. */
  async function runOn(model: Awaited<ReturnType<typeof compactingGateway>>, saved?: { file: string; note: string }, signal = new AbortController().signal) {
    const stateDir = tempDir("pi-state");
    const used: EngineUsage = { inputTokens: 5_000, outputTokens: 50, cachedInputTokens: 0, microUsd: 0, turns: 2 };
    const sessionFile = join(stateDir, "pi", "sessions", "resume.jsonl");
    if (saved) { mkdirSync(join(stateDir, "pi", "sessions"), { recursive: true }); writeFileSync(sessionFile, saved.file); }
    const engine = new PiEngine();
    const events: EngineEvent[] = [];
    await engine.start({
      attemptId: "a1", instructions: "You are a test agent.", task: "THE-WHOLE-TASK", model: { baseUrl: model.baseUrl, token: "attempt-token", name: "main", contextTokens: 20_000, compactAt: 0.7 }, native: "none", outDir: stateDir, stateDir,
      tools: [NOTE_TOOL], limits: { timeoutMs: 60_000, maxTokens: 0, maxMicroUsd: 0, maxTurns: 20 }, ...(saved ? { resume: { sessionFile, calls: [], note: saved.note, used } } : {}),
    }, signal);
    // Read to its end whatever happens to the signal: what is asked of the model after a cancel counts too.
    for await (const event of engine.events(new AbortController().signal)) { events.push(event); if (event.kind === "tool.request") await engine.toolResult(event.callId, '{"id":"note-1"}'); }
    await engine.dispose();
    const named = events.filter((event) => event.kind === "session").at(-1)!.file;
    return { events, used, file: readFileSync(join(stateDir, named), "utf8"), said: events.filter((event) => event.kind === "text").map((event) => event.text).join("\n") };
  }
  const away: CompactingStep = { fail: async () => undefined };
  const noteOf = (tokens: number): string => `NOTE-OF-THE-RECORD ${"word ".repeat((tokens * 4) / 5)}`;
  /** A conversation of 12,000 tokens, under the 14,000 at which Pi compacts by itself, whose next request found the model away. */
  const nearlyFull = async (): Promise<string> => {
    const model = await compactingGateway([LONG_STEPS[0]!, { ...LONG_STEPS[1]!, context: 12_000 }, away], "never asked");
    const { file } = await runOn(model);
    expect(model.summaries()).toBe(0);
    return file;
  };

  it("is compacted before it goes on when the note of what happened since would take it past its share of the window", async () => {
    const file = await nearlyFull();
    const model = await compactingGateway([{ say: "Finished." }], "SUMMARY-ON-RESUME");
    const again = await runOn(model, { file, note: noteOf(3_000) });
    expect(model.summaries()).toBeGreaterThan(0);
    const sent = model.seen[0]!.map(textOf);
    expect(sent.join("\n")).toContain("SUMMARY-ON-RESUME");
    expect(sent.join("\n")).not.toContain("EARLY-NARRATION");
    expect(sent.at(-1)).toContain("NOTE-OF-THE-RECORD");
    expect(again.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
    // What the attempt had used stands, and the summary is counted on top of it.
    expect(again.events.filter((event) => event.kind === "usage").every((event) => event.inputTokens > again.used.inputTokens && event.turns >= again.used.turns)).toBe(true);

    const fits = await compactingGateway([{ say: "Finished." }], "never asked");
    await runOn(fits, { file, note: noteOf(500) });
    expect(fits.summaries()).toBe(0);
    expect(fits.seen[0]!.map(textOf).join("\n")).toContain("EARLY-NARRATION");
  });

  it("goes on as it is when it cannot be compacted and still fits, and else in a new session from the record", async () => {
    const file = await nearlyFull();
    const fits = await compactingGateway([{ say: "Finished." }], undefined);
    const kept = await runOn(fits, { file, note: noteOf(3_000) });
    expect(fits.summaries()).toBeGreaterThan(0);
    expect(fits.seen[0]!.map(textOf).join("\n")).toContain("EARLY-NARRATION");
    expect(kept.said).not.toContain("a new one starts from the record");
    expect(kept.events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });

    const over = await compactingGateway([{ say: "Finished." }], undefined);
    const anew = await runOn(over, { file, note: noteOf(9_000) });
    expect(over.seen).toHaveLength(1);
    expect(over.seen[0]!.map(textOf).slice(1)).toEqual(["THE-WHOLE-TASK"]);
    expect(anew.said).toContain("a new one starts from the record");
  });

  it("is measured by its messages when no reply has said its size since it was compacted", async () => {
    const compacted = await runOn(await compactingGateway([...LONG_STEPS, away], "FIRST-SUMMARY"));
    const once = await compactingGateway([away], "never asked");
    const reopened = await runOn(once, { file: compacted.file, note: noteOf(7_000) });
    expect(once.summaries()).toBe(0);
    const model = await compactingGateway([{ say: "Finished." }], "SECOND-SUMMARY");
    await runOn(model, { file: reopened.file, note: noteOf(7_000) });
    expect(model.summaries()).toBeGreaterThan(0);
    expect(model.seen[0]!.map(textOf).join("\n")).toContain("SECOND-SUMMARY");
  });

  it("asks the model nothing more once it is stopped while it is compacted", async () => {
    const file = await nearlyFull();
    const stop = new AbortController();
    const model = await compactingGateway([{ say: "Finished." }], "too late", () => stop.abort("stopped"));
    const stopped = await runOn(model, { file, note: noteOf(3_000) }, stop.signal);
    expect(model.summaries()).toBe(1);
    expect(model.seen).toEqual([]);
    expect(stopped.said).toBe("");
    expect(stopped.events.at(-1)).toMatchObject({ kind: "stopped", reason: "error" });
  });

  it("reports no compaction when the summary could not be written", async () => {
    const failing = await compactingGateway(LONG_STEPS, undefined);
    const dir = tempDir("pi-state");
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    const events: EngineEvent[] = [];
    await engine.start({
      attemptId: "a1", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl: failing.baseUrl, token: "attempt-token", name: "main", contextTokens: 20_000, compactAt: 0.7 }, native: "none", outDir: dir, stateDir: dir,
      tools: [NOTE_TOOL], limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20 },
    }, signal);
    for await (const event of engine.events(signal)) { events.push(event); if (event.kind === "tool.request") await engine.toolResult(event.callId, '{"id":"note-1"}'); }
    await engine.dispose();
    expect(failing.summaries()).toBeGreaterThan(0);
    expect(events.filter((event) => event.kind === "session")).toEqual([{ kind: "session", file: expect.any(String) as string }]);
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

describe("a Pi attempt that yields", () => {
  const model = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 200_000, compactAt: 0.7 }] });
  const resumeFrom = (world: Awaited<ReturnType<typeof runnerWorld>>, attemptId: string, calls: ResumeCall[]) => {
    const point = world.gov.eventsOf(attemptId, "savepoint").at(-1)!;
    return { from: attemptId, seq: 1, at: 0, engine: "pi", engineVersion: point.engineVersion!, session: point.session!, outputs: point.outputs!, usage: point.usage, handoff: "The record.", calls };
  };

  it("on a call nobody approved in time: the saved session holds the call without a result, and the work that goes on is given the approved one", async () => {
    const first = await gateway([{ tool: "deploy_restart", args: { container: "web" } }, { text: "Not asked for." }]);
    const world = await runnerWorld({ engines: ["pi"] });
    world.gov.onBrainTool = () => ({ state: "pending", approvalId: "approval-1" });
    const tool = world.gov.tool("deploy.restart", { runs: "brain", effect: "privileged", inputSchema: { type: "object", properties: { container: { type: "string" } } } });
    const offer = world.gov.offer({ agent: { engines: ["pi"] }, tools: [tool], model: model(first.baseUrl) });
    await world.runner.runOnce();
    expect(world.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "approval" }, usage: { turns: 1 } });
    expect(world.gov.completions.get(offer.attemptId)!.usage.outputTokens).toBeGreaterThan(0);
    // The model was asked once: the session ended while the call waited, with no answer of any kind in what was saved.
    expect(first.seen).toHaveLength(1);
    const session = new TextDecoder().decode(world.gov.blobs.get(world.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!.session!.digest));
    expect(session).toContain('"toolCall"');
    expect(session).not.toContain('"toolResult"');

    const second = await gateway([{ text: "Restarted." }]);
    const again = world.gov.offer({ agent: { engines: ["pi"] }, tools: [tool], model: model(second.baseUrl), resume: resumeFrom(world, offer.attemptId, [{ engineCallId: "call_1", tool: "deploy.restart", input: { container: "web" }, state: "succeeded", output: { restarted: true } }]) });
    await world.runner.runOnce();
    expect(world.gov.completions.get(again.attemptId)).toMatchObject({ outcome: "succeeded", result: "Restarted." });
    expect(second.seen[0]!.messages.filter((message) => message.role === "tool").map(textOf)).toEqual(['{"restarted":true}']);
    expect(world.gov.brainCalls).toHaveLength(1);
  });

  it("takes words given while it runs before the model is next called, says it did, and goes on when it was about to end", async () => {
    // Two replies that end the work: the first is answered while words wait, so the session goes on to take them.
    const { baseUrl, seen } = await gateway([{ tool: "task_note", args: { text: "one" } }, { text: "Done." }, { text: "Followed." }]);
    const dir = tempDir("pi-steer");
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    const events: EngineEvent[] = [];
    await engine.start({
      attemptId: "a1", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl, token: "attempt-token", name: "main" }, native: "none", outDir: dir, stateDir: dir,
      tools: [{ name: "task.note", description: "Writes a note.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, effect: "read" }], limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20 },
    }, signal);
    for await (const event of engine.events(signal)) {
      events.push(event);
      if (event.kind === "tool.request") { await engine.steer(7, "Look at the network."); await engine.toolResult(event.callId, '{"id":"note-1"}'); }
    }
    await engine.dispose();
    expect(events.filter((event) => event.kind === "heard")).toEqual([{ kind: "heard", id: 7 }]);
    expect(seen[1]!.messages.filter((message) => message.role === "user").map(textOf)).toContain("Look at the network.");
    expect(events.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
  });

  it("asked to at a turn boundary, ends before the model is called again, and goes on in the same conversation", async () => {
    const steps: Step[] = [{ tool: "task_note", args: { text: "one" } }, { tool: "task_note", args: { text: "two" } }, { text: "Not reached." }];
    const { baseUrl, seen } = await gateway(steps);
    const dir = tempDir("pi-state");
    const engine = new PiEngine();
    const signal = new AbortController().signal;
    const events: EngineEvent[] = [];
    await engine.start({
      attemptId: "a1", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl, token: "attempt-token", name: "main" }, native: "none", outDir: dir, stateDir: dir,
      tools: [{ name: "task.note", description: "Writes a note.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, effect: "read" }], limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20 },
    }, signal);
    for await (const event of engine.events(signal)) {
      events.push(event);
      if (event.kind === "tool.request") { await engine.yield(); await engine.toolResult(event.callId, '{"id":"note-1"}'); }
    }
    await engine.dispose();
    expect(events.at(-1)).toEqual({ kind: "stopped", reason: "yielded" });
    expect(seen).toHaveLength(1);
    // One reply was asked for and one is counted: where the session ends is no reply of the model.
    expect(events.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 100, turns: 1 });
    // The answered call is in the session: the session that goes on sends it and does not make it again.
    const file = (events.find((event) => event.kind === "session") as { file: string }).file;
    const after = await gateway([{ text: "Done." }]);
    const next = new PiEngine();
    const stateDir = tempDir("pi-next");
    mkdirSync(join(stateDir, "pi", "sessions"), { recursive: true });
    writeFileSync(join(stateDir, "pi", "sessions", "resume.jsonl"), readFileSync(join(dir, file)));
    await next.start({
      attemptId: "a2", instructions: "You are a test agent.", task: "Do the scripted work.", model: { baseUrl: after.baseUrl, token: "attempt-token", name: "main" }, native: "none", outDir: stateDir, stateDir,
      tools: [], limits: { timeoutMs: 60_000, maxTokens: 100_000, maxMicroUsd: 0, maxTurns: 20 }, resume: { sessionFile: join(stateDir, "pi", "sessions", "resume.jsonl"), calls: [], note: "Go on." },
    }, signal);
    const more: EngineEvent[] = [];
    for await (const event of next.events(signal)) more.push(event);
    await next.dispose();
    expect(more.at(-1)).toEqual({ kind: "stopped", reason: "completed" });
    expect(after.seen[0]!.messages.filter((message) => message.role === "tool").map(textOf)).toEqual(['{"id":"note-1"}']);
    expect(textOf(after.seen[0]!.messages.at(-1))).toBe("Go on.");
    expect(more.filter((event) => event.kind === "usage").at(-1)).toMatchObject({ inputTokens: 100, turns: 1 });
  });
});
