import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeTask, resumeNote } from "../../apps/runner/src/task-text";
import { ECHO_SCRIPT, markerScript, runnerWorld } from "./world";

/** An attempt that ends on purpose, its work unfinished (docs/architecture.md section 8): it saves where it stands and completes `held` with the reason. */
const restart = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"], stateDir: string) => [gov.tool("deploy.restart", { effect: "privileged", script: markerScript(stateDir, "restarted"), inputSchema: { type: "object", properties: { container: { type: "string" } }, required: ["container"] } })];
const echo = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"]) => gov.tool("echo.back", { script: ECHO_SCRIPT, inputSchema: { type: "object" } });
const brain = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"], name: string) => gov.tool(name, { runs: "brain", inputSchema: { type: "object" } });
const sessionOf = (gov: Awaited<ReturnType<typeof runnerWorld>>["gov"], attemptId: string): string => new TextDecoder().decode(gov.blobs.get(gov.eventsOf(attemptId, "savepoint").at(-1)!.session!.digest));

describe("an attempt that waits", () => {
  it("ends at once when nobody approves a call in time: no answer is sent, the session saved holds the open call, and nothing more is called", async () => {
    const { gov, runner, stateDir } = await runnerWorld();
    gov.onToolCall = (request) => ({ callId: request.callId, state: "pending", approvalId: "approval-1" });
    const offer = gov.offer({ tools: [...restart(gov, stateDir), echo(gov)], task: { goal: 'FIXTURE tool deploy.restart {"container": "web"}\nFIXTURE tool echo.back {}\nFIXTURE reply done' } });
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "approval" } });
    expect(done.failure).toBeUndefined();
    // The reply that made the waiting call was used: it counts, though the session ends before anything answers it.
    expect(done.usage.turns).toBe(1);
    expect(done.usage.inputTokens).toBeGreaterThan(0);
    expect(gov.eventsOf(offer.attemptId, "tool.call").map((event) => event.tool)).toEqual(["deploy.restart"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toEqual([]);
    const session = sessionOf(gov, offer.attemptId);
    expect(session).toContain('"type":"call"');
    expect(session).not.toContain('"type":"done"');
  });

  it("does not wait at all for a change still being tried on past work, whose replays may need its slot", async () => {
    const { gov, runner } = await runnerWorld();
    gov.onBrainTool = () => ({ state: "pending", approvalId: "approval-1", evaluating: true });
    const offer = gov.offer({ tools: [gov.tool("workspace.fix", { runs: "brain", effect: "write", inputSchema: { type: "object" } }), brain(gov, "task.note")], task: { goal: 'FIXTURE tool workspace.fix {"files": []}\nFIXTURE tool task.note {"text": "after"}\nFIXTURE reply done' } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "approval" } });
    expect(gov.approvalPolls).toEqual([]);
    expect(gov.brainCalls.map((call) => call.tool)).toEqual(["workspace.fix"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toEqual([]);
  });

  it("ends right after a question to a person, with the call's answer on record", async () => {
    const { gov, runner } = await runnerWorld();
    gov.onBrainTool = () => ({ state: "done", output: { status: "waiting" } });
    const offer = gov.offer({ tools: [brain(gov, "task.ask"), brain(gov, "task.note")], task: { goal: 'FIXTURE tool task.ask {"question": "Which one?"}\nFIXTURE tool task.note {"text": "after"}\nFIXTURE reply done' } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "question" } });
    expect(gov.brainCalls.map((call) => call.tool)).toEqual(["task.ask"]);
    expect(gov.eventsOf(offer.attemptId, "tool.result").map((event) => event.output)).toEqual([{ status: "waiting" }]);
    expect(sessionOf(gov, offer.attemptId)).not.toContain('"type":"done"');
  });

  it("ends right after it registered a wait for something outside Brain", async () => {
    const { gov, runner } = await runnerWorld();
    gov.onBrainTool = () => ({ state: "done", output: { status: "waiting", on: "time" } });
    const offer = gov.offer({ tools: [brain(gov, "task.wait"), brain(gov, "task.note")], task: { goal: 'FIXTURE tool task.wait {"why": "the export", "for": "1h"}\nFIXTURE tool task.note {"text": "after"}\nFIXTURE reply done' } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "wait" } });
    expect(gov.brainCalls.map((call) => call.tool)).toEqual(["task.wait"]);
  });

  it("goes on after a callback wait until the agent has handed out the address, which leaves the attempt nowhere", async () => {
    const { gov, runner } = await runnerWorld();
    const address = "https://brain.example/hooks/wake/a_1.0123456789abcdef";
    gov.onBrainTool = () => ({ state: "done", output: { status: "waiting", on: "callback", callbackUrl: address } });
    const offer = gov.offer({ tools: [brain(gov, "task.wait"), echo(gov)], task: { goal: 'FIXTURE tool task.wait {"why": "the supplier", "callback": true}\nFIXTURE tool echo.back {"to": "the supplier"}\nFIXTURE reply handed over' } });
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "wait" } });
    // It could go on to hand the address out; nothing the attempt reports or saves holds it.
    expect(gov.eventsOf(offer.attemptId, "tool.call").map((event) => event.tool)).toEqual(["task.wait", "echo.back"]);
    expect(JSON.stringify([done, gov.eventsOf(offer.attemptId, "tool.call"), gov.eventsOf(offer.attemptId, "tool.result")])).not.toContain(address);
    expect(sessionOf(gov, offer.attemptId)).not.toContain(address);
  });

  it("gives an engine with no turn boundary a little time once its task waits, then ends it where it is, so its runner is free", async () => {
    const { gov, runner } = await runnerWorld({ fixtureFor: ["opencode"], heldGraceMs: 300, approval: { pollMs: 5, waitMs: 50 } });
    gov.onToolCall = (request) => ({ callId: request.callId, state: "pending", approvalId: "approval-1" });
    const offer = gov.offer({ agent: { engines: ["opencode"] }, tools: [gov.tool("deploy.restart", { effect: "privileged", script: ECHO_SCRIPT, inputSchema: { type: "object" } })], task: { goal: "FIXTURE tool deploy.restart {}\nFIXTURE sleep 30000\nFIXTURE reply never" } });
    const began = Date.now();
    await runner.runOnce();
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "approval" } });
    expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "held" }]);
  });

  it("saves and ends once the session is over when the agent made sub-tasks", async () => {
    const { gov, runner } = await runnerWorld();
    gov.onBrainTool = () => ({ state: "done", output: { id: "t-child" } });
    const offer = gov.offer({ tools: [brain(gov, "task.create")], task: { goal: 'FIXTURE tool task.create {"title": "part"}\nFIXTURE out half.md half\nFIXTURE reply waiting for the part' } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "subtasks" }, result: "waiting for the part" });
    // The files of /out go on with the save point; they are kept as results once the work comes to its end.
    expect(gov.artifacts.filter((artifact) => artifact.kind === "output")).toEqual([]);
    expect(gov.artifacts.some((artifact) => artifact.name === "out/half.md")).toBe(true);
  });
});

describe("a slice", () => {
  const steps = (n: number): string => Array.from({ length: n }, (_unused, index) => `FIXTURE sleep 100\nFIXTURE out step-${index}.txt ${index}`).join("\n");

  it("is asked to yield near the end of its time, ends at the next turn boundary and says it changed something", async () => {
    const { gov, runner } = await runnerWorld({ attemptTimeoutMs: 2000 });
    const offer = gov.offer({ task: { goal: `${steps(30)}\nFIXTURE reply done` } });
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "slice", changed: true } });
    expect(done.failure).toBeUndefined();
    expect(done.usage.turns).toBeGreaterThan(0);
    expect(gov.eventsOf(offer.attemptId, "savepoint").length).toBeGreaterThan(0);
  });

  it("says that nothing changed when nothing did", async () => {
    const { gov, runner } = await runnerWorld({ attemptTimeoutMs: 2000 });
    const offer = gov.offer({ task: { goal: `${"FIXTURE sleep 100\n".repeat(30)}FIXTURE reply done` } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "slice", changed: false } });
  });

  it("ends where it is at the end of its time when it moved on, and fails when it did not", async () => {
    const { gov, runner } = await runnerWorld({ attemptTimeoutMs: 500 });
    const moved = gov.offer({ task: { goal: "FIXTURE out a.txt a\nFIXTURE sleep 30000\nFIXTURE reply never" } });
    await runner.runOnce();
    expect(gov.completions.get(moved.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "slice", changed: true } });
    const stuck = gov.offer({ task: { goal: "FIXTURE sleep 30000\nFIXTURE reply never" } });
    await runner.runOnce();
    expect(gov.completions.get(stuck.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "timeout", infrastructure: false } });
  });

  it("takes the goal's active time as its own when that is less, and fails a check that runs out of it as before", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ kind: "check", agent: { name: "checker", limits: { turns: 20, tokens: 200_000, spendMicroUsd: 0, activeMs: 300 } }, task: { goal: "FIXTURE sleep 30000" } });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "timeout" } });
  });
});

describe("a runner that is stopping", () => {
  const drainOf = async (goal: string, options: Parameters<typeof runnerWorld>[0] = {}) => {
    const world = await runnerWorld(options);
    const offer = world.gov.offer({ ...(options.fixtureFor ? { agent: { engines: ["opencode"] } } : {}), task: { goal } });
    const drain = new AbortController();
    const running = world.runner.run(drain.signal);
    await expect.poll(() => world.gov.eventsOf(offer.attemptId, "status").some((event) => event.phase === "engine")).toBe(true);
    drain.abort();
    await running;
    return { ...world, offer };
  };

  it("claims nothing more, asks what runs to yield, saves it and completes it held", async () => {
    const { gov, offer, runner } = await drainOf("FIXTURE out a.txt a\nFIXTURE sleep 300\nFIXTURE out b.txt b\nFIXTURE sleep 30000\nFIXTURE reply never");
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "drain" } });
    expect(gov.artifacts.some((artifact) => artifact.name === "out/a.txt")).toBe(true);
    const next = gov.offer();
    expect(await runner.runOnce()).toBe(false);
    expect(gov.acks.has(next.attemptId)).toBe(false);
    await runner.heartbeat();
    expect(gov.heartbeats.at(-1)).toMatchObject({ freeSlots: 0, running: [] });
  });

  it("ends a session that reaches no turn boundary in time where it is, also one of an engine that cannot yield", async () => {
    for (const options of [{ drainMs: 1000 }, { drainMs: 1000, fixtureFor: ["opencode"] }]) {
      const { gov, offer } = await drainOf("FIXTURE out a.txt a\nFIXTURE sleep 30000\nFIXTURE reply never", options);
      expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "drain" } });
      expect(gov.artifacts.some((artifact) => artifact.name === "out/a.txt")).toBe(true);
    }
  });

  it("lets an approved call that is running finish, however long the drain time is, unless it is signalled again", async () => {
    for (const again of [false, true]) {
      const { gov, runner, stateDir } = await runnerWorld({ drainMs: 200 });
      const script = `#!/bin/sh\ncat > /dev/null\ntouch ${join(stateDir, "started")}\nsleep ${again ? 30 : 1}\nprintf '{"done": true}'\n`;
      gov.approvals.set("approval-1", { state: "approved" });
      const offer = gov.offer({ kind: "act", tools: [gov.tool("deploy.restart", { effect: "privileged", script })], act: { callId: "x", approvalId: "approval-1", tool: "deploy.restart", input: {}, operationId: `op_${"0".repeat(32)}` } });
      const drain = new AbortController();
      const now = new AbortController();
      const running = runner.run(drain.signal, now.signal);
      await expect.poll(() => existsSync(join(stateDir, "started"))).toBe(true);
      drain.abort();
      if (again) setTimeout(() => now.abort(), 400);
      await running;
      if (again) expect(gov.completions.has(offer.attemptId)).toBe(false);
      else expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", output: { outcome: "succeeded" } });
    }
  });

  it("does not cut a call with an effect a session is making: the call ends and is reported, and then the session yields", async () => {
    for (const fixtureFor of [[], ["opencode"]]) {
      const { gov, runner, stateDir } = await runnerWorld({ drainMs: 200, fixtureFor });
      const script = `#!/bin/sh\ncat > /dev/null\ntouch ${join(stateDir, "started")}\nsleep 1\nprintf '{"done": true}'\n`;
      const offer = gov.offer({ ...(fixtureFor.length > 0 ? { agent: { engines: fixtureFor } } : {}), tools: [gov.tool("deploy.restart", { effect: "privileged", script })], task: { goal: "FIXTURE tool deploy.restart {}\nFIXTURE sleep 30000\nFIXTURE reply never" } });
      const drain = new AbortController();
      const running = runner.run(drain.signal);
      await expect.poll(() => existsSync(join(stateDir, "started"))).toBe(true);
      drain.abort();
      await running;
      expect(gov.eventsOf(offer.attemptId, "tool.result")).toMatchObject([{ outcome: "succeeded", output: { done: true } }]);
      expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "drain" } });
    }
  });

  it("stops at once on a second signal, and says nothing more of what ran", async () => {
    const world = await runnerWorld({ drainMs: 60_000 });
    const offer = world.gov.offer({ task: { goal: "FIXTURE sleep 30000\nFIXTURE reply never" } });
    const drain = new AbortController();
    const now = new AbortController();
    const running = world.runner.run(drain.signal, now.signal);
    await expect.poll(() => world.gov.eventsOf(offer.attemptId, "status").some((event) => event.phase === "engine")).toBe(true);
    drain.abort();
    now.abort();
    await running;
    expect(world.gov.completions.has(offer.attemptId)).toBe(false);
  });
});

describe("a person's steering", () => {
  const steps = Array.from({ length: 40 }, (_unused, index) => `FIXTURE sleep 100\nFIXTURE out step-${index}.txt ${index}`).join("\n");

  it("is heard when the lease is renewed: the session ends at its next turn boundary, saved, and says why", async () => {
    const { gov, runner } = await runnerWorld({ renewEveryMs: 50, savepointEveryMs: 0 });
    const offer = gov.offer({ task: { goal: `${steps}\nFIXTURE reply done` } });
    setTimeout(() => { gov.asked = "steer"; }, 400);
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "steer" } });
    expect(done.failure).toBeUndefined();
    expect(done.result).not.toContain("done");
    expect(sessionOf(gov, offer.attemptId)).not.toContain('"text":"done"');
    expect(gov.artifacts.some((artifact) => artifact.name === "out/step-0.txt")).toBe(true);
    expect(gov.artifacts.some((artifact) => artifact.name === "out/step-39.txt")).toBe(false);
  });

  it("ends the session of an engine with no turn boundary where it is, and lets a call with an effect finish first", async () => {
    const { gov, runner, stateDir } = await runnerWorld({ renewEveryMs: 50, savepointEveryMs: 0, fixtureFor: ["opencode"] });
    const offer = gov.offer({ agent: { engines: ["opencode"] }, tools: [gov.tool("deploy.restart", { effect: "privileged", script: `${markerScript(stateDir, "restarted")}`, inputSchema: { type: "object" } })], task: { goal: "FIXTURE tool deploy.restart {}\nFIXTURE sleep 30000\nFIXTURE reply never" } });
    setTimeout(() => { gov.asked = "pause"; }, 400);
    const began = Date.now();
    await runner.runOnce();
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "held", yield: { reason: "pause" } });
    expect(existsSync(join(stateDir, "restarted"))).toBe(true);
  });

  it("gives a direction to a session that takes words while it runs, once, and says which it took", async () => {
    const { gov, runner } = await runnerWorld({ renewEveryMs: 30 });
    const offer = gov.offer({ task: { goal: `${"FIXTURE sleep 100\n".repeat(12)}FIXTURE reply never heard` } });
    setTimeout(() => { gov.directions = [{ id: 4, author: "kim", text: "FIXTURE reply followed the direction" }]; }, 200);
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "succeeded", result: "followed the direction", heard: 4 });
    expect(gov.eventsOf(offer.attemptId, "text").filter((event) => event.text.startsWith("heard:"))).toHaveLength(1);
  });

  it("ends the session of an engine that takes no words while it runs, to go on with them", async () => {
    const { gov, runner } = await runnerWorld({ renewEveryMs: 50, savepointEveryMs: 0, fixtureFor: ["opencode"] });
    const offer = gov.offer({ agent: { engines: ["opencode"] }, task: { goal: "FIXTURE out a.txt a\nFIXTURE sleep 30000\nFIXTURE reply never" } });
    setTimeout(() => { gov.directions = [{ id: 4, author: "kim", text: "Look at the network." }]; }, 300);
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId)!;
    expect(done).toMatchObject({ outcome: "held", yield: { reason: "steer" } });
    expect(done.heard).toBeUndefined();
  });

  it("tells the next run what was said, above the shared notes, in a new session and in a reopened one", async () => {
    const { gov } = await runnerWorld();
    const said = { directions: [{ author: "kim", text: "Stop at the database.", at: 1 }, { author: "kim", text: "Look at the network.", at: 2 }], notes: [{ author: "dev", text: "The database is fine.", at: 1 }] };
    const offer = gov.offer({ context: said });
    for (const text of [composeTask(offer, { out: "/out" }), resumeNote(offer, { out: "/out" }, { changed: [], missing: [] })]) {
      expect(text).toContain("# Directions from people (newest wins)");
      expect(text).toContain("- kim: Stop at the database.\n- kim: Look at the network.");
      expect(text.indexOf("# Directions from people")).toBeLessThan(text.indexOf("# Shared notes"));
    }
    expect(composeTask(gov.offer({}), { out: "/out" })).not.toContain("# Directions");
  });

  it("is never asked of an approved call, which runs to its end", async () => {
    const { gov, runner, stateDir } = await runnerWorld({ renewEveryMs: 20 });
    gov.asked = "steer";
    const offer = gov.offer({ kind: "act", tools: [gov.tool("deploy.restart", { effect: "privileged", script: markerScript(stateDir, "restarted"), inputSchema: { type: "object" } })], act: { callId: "call-1", approvalId: "approval-1", tool: "deploy.restart", input: {}, operationId: `op_${"0".repeat(32)}` } });
    gov.approvals.set("approval-1", { state: "approved" });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded" });
    expect(existsSync(join(stateDir, "restarted"))).toBe(true);
  });
});
