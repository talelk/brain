import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type { OfferProject, ToolRun } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LauncherRefusal, type Launcher } from "../../apps/runner/src/launcher-client";
import { GovernorError } from "../../apps/runner/src/governor-client";
import { EventSpool } from "../../apps/runner/src/spool";
import { bareRepository, tempDir } from "./git-repo";
import { runnerWorld } from "./world";

/**
 * What the runner reports of a call with an effect (docs/model.md, "A tool"; docs/architecture.md section 7): unknown when it cannot tell
 * whether it happened, answered from the record when the Governor answers, each with its operation id; and the changes that do not merge
 * (section 8), left for an agent that edits files.
 */
const OPERATION = `op_${"a".repeat(32)}`;
const call = (goal: string, tool: string) => ({ task: { goal: `${goal}FIXTURE tool ${tool} {}\nFIXTURE reply %last%` } });

describe("a call with an effect", () => {
  const launched = (behaviour: () => Promise<never> | Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>): Launcher & { runs: ToolRun[] } => {
    const runs: ToolRun[] = [];
    return { runs, health: async () => ({ docker: false, missingImages: [], hostCommands: ["host.do"] }), runTool: async (run) => { runs.push(run); return behaviour(); }, hostCommand: async () => behaviour(), openEngine: async () => { throw new Error("unused"); } };
  };
  const answered = (stdout: string) => async () => ({ exitCode: 0, stdout, stderr: "", timedOut: false });

  it("gets its operation id, and is unknown when it ran out of time, was lost on the way or may have run, but failed when it was refused", async () => {
    const cases: Array<[string, () => Promise<never> | ReturnType<ReturnType<typeof answered>>, string]> = [
      ["done", answered('{"ok": true}'), "succeeded"],
      ["timed out", async () => ({ exitCode: -1, stdout: "", stderr: "", timedOut: true }), "unknown"],
      ["killed", async () => ({ exitCode: 137, stdout: "", stderr: "", timedOut: false }), "unknown"],
      ["lost on the way", async () => { throw new Error("socket hang up"); }, "unknown"],
      ["refused before it ran", async () => { throw new LauncherRefusal("the tool's files are absent (409)", 409); }, "failed"],
      ["its own error", async () => ({ exitCode: 2, stdout: '{"error": "no such ticket"}', stderr: "", timedOut: false }), "failed"],
    ];
    for (const [name, behaviour, outcome] of cases) {
      const launcher = launched(behaviour);
      const { gov, runner } = await runnerWorld({ launcher, unsandboxedForTests: false });
      gov.onToolCall = (request) => ({ callId: request.callId, state: "approved", operationId: OPERATION });
      const offer = gov.offer({ tools: [gov.tool("ticket.open", { effect: "write", script: "#!/bin/sh\n" })], ...call("", "ticket.open") });
      await runner.runOnce();
      expect(gov.eventsOf(offer.attemptId, "tool.result")[0], name).toMatchObject({ outcome });
      expect(launcher.runs[0]?.operationId, name).toBe(OPERATION);
      if (outcome === "unknown") expect(gov.completions.get(offer.attemptId)?.result, name).toContain("Do not make it again");
    }
    // A read has no effect: the same failure is only a failure.
    const { gov, runner } = await runnerWorld({ launcher: launched(async () => { throw new Error("socket hang up"); }), unsandboxedForTests: false });
    const offer = gov.offer({ tools: [gov.tool("ticket.find", { script: "#!/bin/sh\n" })], ...call("", "ticket.find") });
    await runner.runOnce();
    expect(gov.eventsOf(offer.attemptId, "tool.result")[0]).toMatchObject({ outcome: "failed" });
  });

  it("is unknown for a host command that already ran, and failed for one the launcher does not offer", async () => {
    for (const [status, outcome] of [[409, "unknown"], [404, "failed"], [500, "unknown"]] as const) {
      const { gov, runner } = await runnerWorld({ launcher: launched(async () => { throw status === 500 ? new Error("launcher error") : new LauncherRefusal("refused", status); }), unsandboxedForTests: false });
      const offer = gov.offer({ tools: [gov.tool("host.restart", { effect: "privileged", hostCommand: "host.do" })], ...call("", "host.restart") });
      await runner.runOnce();
      expect(gov.eventsOf(offer.attemptId, "tool.result")[0], String(status)).toMatchObject({ outcome });
    }
  });

  it("answered by the Governor from its record is not run, and the agent reads that answer", async () => {
    const launcher = launched(answered('{"ok": true}'));
    const { gov, runner } = await runnerWorld({ launcher, unsandboxedForTests: false });
    gov.onToolCall = (request) => ({ callId: request.callId, state: "rejected", answered: { outcome: "rejected", output: { note: "Already done at noon." } } });
    const offer = gov.offer({ tools: [gov.tool("ticket.open", { effect: "write", script: "#!/bin/sh\n" })], ...call("", "ticket.open") });
    await runner.runOnce();
    expect(launcher.runs).toEqual([]);
    expect(gov.completions.get(offer.attemptId)?.result).toContain("Already done at noon.");
  });

  it("of a check runs in an act with no approval, with the operation id of the call it asks about", async () => {
    const dir = tempDir("check");
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ kind: "act", tools: [gov.tool("ticket.find", { script: `#!/bin/sh\ncat > /dev/null\necho "$BRAIN_OPERATION_ID" > ${join(dir, "op")}\necho '{"done": true}'\n` })], act: { callId: "x~check1", tool: "ticket.find", input: {}, operationId: OPERATION } });
    await runner.runOnce();
    expect(readFileSync(join(dir, "op"), "utf8").trim()).toBe(OPERATION);
    expect(gov.completions.get(offer.attemptId)?.output).toEqual({ tool: "ticket.find", outcome: "succeeded", output: { done: true } });
    // An effect without an approval is never run.
    const unapproved = gov.offer({ kind: "act", tools: [gov.tool("ticket.open", { effect: "write", script: "#!/bin/sh\n" })], act: { callId: "y", tool: "ticket.open", input: {}, operationId: OPERATION } });
    await runner.runOnce();
    expect(gov.completions.get(unapproved.attemptId)?.output).toMatchObject({ outcome: "failed", output: { error: expect.stringContaining("needs its approval") as string } });
  });
});

describe("an MCP tool whose server answers badly", () => {
  let server: Server;
  let url = "";
  let host = "";
  let fails = 500;
  beforeAll(async () => {
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      request.on("end", () => {
        const message = JSON.parse(raw || "{}") as { id?: number; method?: string };
        if (message.method === "initialize") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25" } }));
        if (message.method !== "tools/call") return void response.writeHead(202).end();
        response.writeHead(fails).end("no");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    url = `http://${host}/mcp`;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });

  it("cannot say a change was not made once it was sent to it, and says it was not when it never was", async () => {
    for (const [status, target, outcome] of [[500, "server", "unknown"], [400, "server", "failed"], [0, "nowhere", "failed"]] as const) {
      fails = status;
      const { gov, runner } = await runnerWorld();
      const at = target === "nowhere" ? "http://127.0.0.1:1/mcp" : url;
      const offer = gov.offer({ tools: [gov.tool("tickets.create", { effect: "write", mcp: { url: at, tool: "create" }, network: [host] })], ...call("", "tickets.create") });
      await runner.runOnce();
      expect(gov.eventsOf(offer.attemptId, "tool.result")[0], `${target} ${status}`).toMatchObject({ outcome });
    }
  });
});

describe("events the Governor refuses", () => {
  it("are given up one by one, and never hold back the ones after them; a result not delivered keeps the attempt from completing", async () => {
    const taken: number[] = [];
    const spool = new EventSpool(async (events) => {
      if (events.some((event) => event.kind === "savepoint")) throw new GovernorError("events", 400, "INVALID_INPUT", "A save point names only what its attempt uploaded");
      taken.push(...events.map((event) => event.seq));
      return { through: events.at(-1)?.seq ?? 0 };
    });
    spool.push({ kind: "status", phase: "setup", detail: "one" });
    spool.push({ kind: "savepoint", engine: "fixture", stateCommits: {}, baseCommits: {}, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 } });
    spool.push({ kind: "status", phase: "engine", detail: "two" });
    await spool.drain();
    expect(taken).toEqual([1, 3]);
    expect([spool.refused, spool.undelivered]).toEqual([1, false]);
    const away = new EventSpool(async () => { throw new GovernorError("events", 503, undefined, ""); });
    away.push({ kind: "tool.result", callId: "c", outcome: "succeeded", output: null });
    await expect(away.drain(async () => undefined)).rejects.toThrow("503");
    expect(away.undelivered).toBe(true);
    // A completion over a result the Governor never heard of would say the call did not happen: nothing is completed.
    const { gov, runner } = await runnerWorld();
    gov.eventsDown = true;
    const offer = gov.offer({ tools: [gov.tool("echo.back", { script: "#!/bin/sh\ncat\n" })], task: { goal: "FIXTURE tool echo.back {}\nFIXTURE reply ok" } });
    await runner.runOnce();
    expect(gov.completions.has(offer.attemptId)).toBe(false);
  });
});

describe("changes that do not merge", () => {
  const project = (repo: string): OfferProject => ({ name: "app", repo, branch: "main", access: "write", network: [] });

  it("are left with their markers for an agent that edits files, which is told to resolve them first, and the work built on them merges", async () => {
    const { gov, runner } = await runnerWorld();
    const origin = bareRepository({ "a.txt": "one\n" });
    const stateOf = async (goal: string, inherited: Array<{ attemptId: string; commits: Readonly<Record<string, string>> }> = []) => {
      const offer = gov.offer({ agent: { native: "all" }, projects: [project(origin.repo)], inheritedStates: inherited, task: { goal } });
      await runner.runOnce();
      return { offer, done: gov.completions.get(offer.attemptId)!, state: { attemptId: offer.attemptId, commits: gov.completions.get(offer.attemptId)!.stateCommits } };
    };
    const left = await stateOf("FIXTURE write app/a.txt left\\n");
    const right = await stateOf("FIXTURE write app/a.txt right\\n");
    const resolved = await stateOf("FIXTURE read app/a.txt\nFIXTURE write app/a.txt both\\n\nFIXTURE reply %last%", [left.state, right.state]);
    expect(resolved.done.outcome).toBe("succeeded");
    expect(gov.eventsOf(resolved.offer.attemptId, "native.result")[0]?.output).toMatch(/<<<<<<<[\s\S]*left[\s\S]*=======[\s\S]*right[\s\S]*>>>>>>>/u);
    expect(gov.eventsOf(resolved.offer.attemptId, "status").map((event) => event.detail)).toContain("the changes this task starts from conflict in app/a.txt: the agent resolves them first");
    // What comes after starts from the resolved state, though it is also given the two that conflicted.
    const after = await stateOf("FIXTURE read app/a.txt\nFIXTURE reply %last%", [left.state, right.state, resolved.state]);
    expect(after.done).toMatchObject({ outcome: "succeeded", result: "both\n" });
  });

  it("fail the attempt of an agent that cannot edit them, as a conflict", async () => {
    const { gov, runner } = await runnerWorld();
    const origin = bareRepository({ "a.txt": "one\n" });
    const stateOf = async (content: string) => { const offer = gov.offer({ agent: { native: "all" }, projects: [project(origin.repo)], task: { goal: `FIXTURE write app/a.txt ${content}\\n` } }); await runner.runOnce(); return { attemptId: offer.attemptId, commits: gov.completions.get(offer.attemptId)!.stateCommits }; };
    const offer = gov.offer({ agent: { native: "read" }, projects: [project(origin.repo)], inheritedStates: [await stateOf("left"), await stateOf("right")] });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "setup", cause: "conflict", infrastructure: false } });
  });
});
