import { randomUUID } from "node:crypto";
import type { BrainToolResponse, JobOffer, JsonValue, Task, ToolCallResponse } from "@brain/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { commitFix } from "../../apps/governor/src/tools/fix";
import { lookupsSettled } from "../../apps/governor/src/tools/lookup";
import { taskOf } from "../../apps/governor/src/tasks/store";
import { enrolRunner, type Driver, type Reply } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Calls with an effect whose end is not known (docs/model.md, "A tool"; docs/architecture.md section 7): recorded as unknown, never made
 * again unasked, settled by repeating an idempotent call, by the tool's check, by Brain or by a person, and nothing of their task goes on
 * to its check or its end meanwhile.
 */
const clock = testClock();
const text = 'type = "string"\nrequired = true\n';
const tool = (effect: string, extra = ""): string => `description = "A tool of the effect tests."\neffect = "${effect}"\n${extra}[inputs.target]\n${text}`;
const tools = {
  "mail.send": tool("write"), "label.set": tool("write", "idempotent = true\n"), "ticket.open": tool("write", 'check = "ticket.find"\ncompensate = "ticket.close"\n'),
  "ticket.find": tool("read", 'secrets = ["tracker"]\n'), "ticket.close": tool("write"), "message.send": `description = "Posts."\neffect = "write"\nruns = "brain"\n[inputs.text]\n${text}`,
};
const standing = ["mail.send", "label.set", "ticket.open", "message.send"].map((name) => `[approvals."${name}"]\ntargets = ["a", "b", "x"]\nper_day = 1000\nuntil = "2099-01-01"\n`).join("");
const one = 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n';
const heal = 'title = "Job"\n[[step]]\nid = "do"\nagent = "worker"\ngoal = "Do the job."\n';

let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
/** What the next requests to Teams do; each post is counted. */
let teams: (post: () => Response) => Promise<Response> = (post) => Promise.resolve(post());
let posts = 0;

const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing was offered");
  await driver.ack(offer);
  return offer;
};
const post = async <T = Record<string, JsonValue>>(offer: JobOffer, route: string, body: object): Promise<T> => {
  const response = await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, ...body }) });
  return (await response.json()) as T;
};
let events = 0;
const send = (offer: JobOffer, body: object): Promise<unknown> => post(offer, "events", { events: [{ ...body, seq: (events += 1), at: events }] });
const callId = (offer: JobOffer, n: number): string => `${offer.attemptId}-f${offer.fence}-call-${n}`;
/** Asks for a call as a runner does, and reports its end when one is given. */
const call = async (offer: JobOffer, n: number, name: string, target: string, end?: "succeeded" | "failed" | "unknown"): Promise<ToolCallResponse> => {
  const id = callId(offer, n);
  await send(offer, { kind: "tool.call", callId: id, tool: name, effect: name === "ticket.find" ? "read" : "write", input: { target } });
  const asked = await post<ToolCallResponse>(offer, "tool-call", { callId: id, tool: name, input: { target } });
  if (end) await send(offer, { kind: "tool.result", callId: id, outcome: end, output: end === "succeeded" ? { ok: true } : { error: "no answer came back" } });
  return asked;
};
/** An `act` attempt run to its end, reporting how its one call went. */
const act = async (offer: JobOffer, outcome: "succeeded" | "failed" | "unknown", output: JsonValue = { ok: true }): Promise<void> => {
  const run = offer.act as NonNullable<typeof offer.act>;
  await send(offer, { kind: "tool.call", callId: run.callId, tool: run.tool, effect: run.approvalId ? "write" : "read", input: run.input });
  const response = await driver.complete(offer, { output: { tool: run.tool, outcome, output } });
  expect(response.status).toBe(200);
};
const done = async (offer: JobOffer, reply: Reply | string = "Done."): Promise<void> => void expect((await driver.complete(offer, reply)).status).toBe(200);
/** Stops Brain and starts it again; people sign in to the new process. */
const restart = async (): Promise<void> => {
  await harness.restart();
  member = await harness.signIn("max@example.com");
};
/** The runner is gone: its lease runs out and the attempt is taken back; any wait for the next try passes. */
const lose = (): void => {
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(2 * 3600_000);
};
const start = async (play = "one"): Promise<string> => (await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play })).taskId)).subtasks[0]?.id as string;
const task = (taskId: string): Promise<Task> => getTask(member, workspaceId, taskId);
const answer = (taskId: string, happened: boolean, findings = ""): Promise<unknown> => member.command("task.check", { workspaceId, taskId, pass: happened, findings });
const idle = async (): Promise<void> => void expect(await driver.claim()).toBeNull();

beforeAll(async () => {
  harness = await createHarness({
    clock,
    fetch: (input) => (String(input).startsWith("https://teams.example.test") ? teams(() => { posts += 1; return new Response(""); }) : Promise.reject(new Error("tests do not reach the network"))),
  });
  ({ workspaceId } = await makeWorkspace(harness, "Effects", { brain: `[teams]\nwebhook = "secret:teams"\n${standing}`, agents: { dev: { tools: ["mail.send", "label.set", "ticket.open", "message.send"] }, worker: {}, "workspace-healer": { tools: ["workspace.fix"] } }, tools, plays: { one, heal } }));
  await harness.admin.command("secret.set", { workspaceId, name: "teams", value: "https://teams.example.test/hook" });
  await harness.admin.command("secret.set", { workspaceId, name: "tracker", value: "tracker-token" });
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterEach(async () => {
  teams = (post) => Promise.resolve(post());
  await harness.admin.command("workspace.stopAll", { workspaceId });
});
afterAll(() => harness.close());

describe("a call reported unknown", () => {
  it("holds the task from its check until a person says, one call at a time; a token cannot answer", async () => {
    const taskId = await start();
    const offer = await claim();
    expect(await call(offer, 1, "mail.send", "a", "unknown")).toMatchObject({ state: "approved", operationId: expect.stringMatching(/^op_[0-9a-f]{32}$/u) as string });
    await call(offer, 2, "mail.send", "b", "unknown");
    await done(offer, "Sent both, I think.");
    // No check is asked and the task is not done: it asks about the first call.
    await idle();
    const asked = await task(taskId);
    expect(asked.toolCalls.map((one) => [one.outcome, one.unknown])).toEqual([["failed", true], ["failed", true]]);
    expect(asked).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", callId: asked.toolCalls[0]?.id, tool: "mail.send" } });
    const token = (await harness.admin.command("token.create", { workspaceId, name: "bot", role: "member" })).token;
    const refused = await harness.anonymous.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ type: "task.check", idempotencyKey: randomUUID(), input: { workspaceId, taskId, pass: true, findings: "" } }) });
    expect(await refused.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    await answer(taskId, true, "Both arrived.");
    expect(await task(taskId)).toMatchObject({ needs: { kind: "reconcile", callId: asked.toolCalls[1]?.id } });
    await idle();
    await answer(taskId, false);
    const check = await claim();
    expect(check.kind).toBe("check");
    expect(check.context.review?.[0]?.toolCalls.map((one) => one.outcome)).toEqual(["succeeded", "failed"]);
    await done(check, { output: { pass: true, score: 1, findings: "Fine." } });
    const settled = await task(taskId);
    expect(settled.state).toBe("done");
    expect(settled.toolCalls[0]).toMatchObject({ outcome: "succeeded", reconciled: { happened: true, by: "person", findings: "Both arrived." } });
    expect(settled.checks.map((one) => one.by.kind)).toEqual(["agent"]);
  });

  it("is refused as the same call again while it is unknown, then answered from the record once, and a second time is a person's to allow", async () => {
    const taskId = await start();
    const first = await claim();
    await call(first, 1, "mail.send", "x", "unknown");
    const refused = await call(first, 2, "mail.send", "x");
    expect(refused).toMatchObject({ state: "rejected", answered: { outcome: "rejected", output: { error: expect.stringContaining("not known") as string } } });
    expect(refused).not.toHaveProperty("operationId");
    await done(first, { outcome: "failed", failure: { reason: "runner", cause: "endpoint", detail: "the model did not answer", infrastructure: true } });
    clock.advance(3600_000);
    await idle();
    expect(await task(taskId)).toMatchObject({ queued: { wait: { kind: "reconcile", tool: "mail.send" } } });
    await answer(taskId, true);
    const retry = await claim();
    expect(retry.task.findings.join("\n")).toContain("Do not make it again");
    expect(await call(retry, 1, "mail.send", "x")).toMatchObject({ state: "rejected", answered: { outcome: "rejected", output: { note: expect.stringContaining("Already done at") as string, replayed: { callId: expect.any(String) as string } } } });
    // Asked once more it is a second effect: a standing approval does not give it.
    expect(await call(retry, 2, "mail.send", "x")).toMatchObject({ state: "pending" });
    const record = await task(taskId);
    expect(record.toolCalls.map((one) => [one.outcome, one.replayed ?? false])).toEqual([["succeeded", false], ["rejected", false], ["rejected", true], ["pending", false]]);
    expect(record.needs).toMatchObject({ kind: "approval" });
  });

  it("answers an effect that succeeded in a run that was lost from the record, with the same input only", async () => {
    await start();
    const first = await claim();
    await call(first, 1, "mail.send", "a", "succeeded");
    lose();
    const second = await claim();
    expect(second.attemptId).toBe(first.attemptId);
    expect(await call(second, 1, "mail.send", "b")).toMatchObject({ state: "approved" });
    expect(await call(second, 2, "mail.send", "a")).toMatchObject({ state: "rejected", answered: { output: { result: { ok: true } } } });
    // A yield cuts nothing: the same effect in a later run of work that went on is the agent's to ask, as any call.
    await call(second, 3, "mail.send", "x", "succeeded");
    await done(second, { yield: { reason: "slice", changed: true } });
    expect(await call(await claim(), 1, "mail.send", "x")).toMatchObject({ state: "approved" });
  });

  it("of an idempotent tool is made again by Brain with the same operation id, which settles it; never settled, a person is asked", async () => {
    const taskId = await start();
    const offer = await claim();
    const first = await call(offer, 1, "label.set", "x", "unknown");
    // The agent may repeat it itself meanwhile: it is the same operation.
    expect(await call(offer, 2, "label.set", "x")).toMatchObject({ state: "approved", operationId: first.operationId });
    await send(offer, { kind: "tool.result", callId: callId(offer, 2), outcome: "unknown", output: { error: "again no answer" } });
    await done(offer);
    for (const outcome of ["unknown", "succeeded"] as const) {
      const repeat = await claim();
      expect(repeat.act).toMatchObject({ callId: `${offer.attemptId}:${callId(offer, 1)}`, tool: "label.set", operationId: first.operationId });
      await act(repeat, outcome);
    }
    const settled = await task(taskId);
    expect(settled.toolCalls.map((one) => [one.outcome, one.reconciled?.by])).toEqual([["succeeded", "repeat"], ["succeeded", "repeat"]]);
    expect((await claim()).kind).toBe("check");
    await harness.admin.command("workspace.stopAll", { workspaceId });
    const again = await start();
    const work = await claim();
    await call(work, 1, "label.set", "x", "unknown");
    await done(work);
    for (const _try of [1, 2]) await act(await claim(), "unknown");
    await idle();
    expect(await task(again)).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool: "label.set" } });
  });

  it("of a tool with a check is settled by it: done, not done and safe to ask again, or a person when it cannot tell", async () => {
    for (const [reply, expected] of [[{ done: true, result: { id: 7 } }, "succeeded"], [{ done: false }, "failed"], [{ done: null }, "unknown"]] as const) {
      const taskId = await start();
      const offer = await claim();
      const asked = await call(offer, 1, "ticket.open", "x", "unknown");
      await done(offer);
      const check = await claim();
      // The check runs with the operation id of the call it asks about; the agent has no such tool, the offer brings it with its secret.
      expect(check.act).toMatchObject({ tool: "ticket.find", input: { target: "x" }, operationId: asked.operationId });
      expect(check.act).not.toHaveProperty("approvalId");
      expect(check.tools.map((one) => one.name)).toContain("ticket.find");
      expect(await post(check, "secret", { name: "tracker", use: { tool: "ticket.find" } })).toEqual({ value: "tracker-token" });
      await act(check, "succeeded", reply);
      const record = await task(taskId);
      expect(record.toolCalls[0]).toMatchObject({ compensate: "ticket.close" });
      if (expected === "unknown") expect(record).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool: "ticket.open" } });
      else expect(record.toolCalls[0]).toMatchObject({ outcome: expected, reconciled: { happened: expected === "succeeded", by: "check", name: "ticket.find" }, ...(expected === "failed" ? { output: { error: expect.stringContaining("safe to ask") as string } } : { output: { result: { id: 7 } } }) });
      await harness.admin.command("workspace.stopAll", { workspaceId });
    }
  });
});

describe("a call held for a person and approved while its attempt still runs", () => {
  /** An engine that cannot yield asks, is told the call is held, and goes on; a person approves meanwhile. */
  const held = async (): Promise<{ taskId: string; offer: JobOffer }> => {
    const taskId = await start();
    const offer = await claim();
    expect(await call(offer, 1, "mail.send", "c")).toMatchObject({ state: "pending" });
    await send(offer, { kind: "tool.result", callId: callId(offer, 1), outcome: "held", output: { status: "held" } });
    const [approval] = (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals;
    await member.command("approval.decide", { workspaceId, approvalId: approval?.id as string, decision: "approve", subjectDigest: approval?.subjectDigest as `sha256:${string}` });
    return { taskId, offer };
  };
  const lapsed = { outcome: "failed", output: { error: expect.stringContaining("approved but not made") as string } };

  it("was not made when the attempt is lost, is never made later without being asked again, and the next run is told so", async () => {
    const { taskId, offer } = await held();
    lose();
    expect((await task(taskId)).toolCalls).toMatchObject([lapsed]);
    expect((await task(taskId)).toolCalls[0]).not.toHaveProperty("unknown");
    const again = await claim();
    expect([again.attemptId, again.kind]).toEqual([offer.attemptId, "work"]);
    expect(again.task.findings.join("\n")).toContain("was approved, but the run that asked for it ended before it was made");
    // Asked again it is a new call, and a person's to allow.
    expect(await call(again, 1, "mail.send", "c")).toMatchObject({ state: "pending" });
    await send(again, { kind: "tool.result", callId: callId(again, 1), outcome: "held", output: { status: "held" } });
    await done(again, { outcome: "held" });
    // Only the call of the run that ended to wait stays open: no act is queued for the old one.
    expect((await task(taskId)).attempts.map((one) => one.kind)).toEqual(["work"]);
    await idle();
  });

  it("was not made when the attempt is stopped, or ends any other way than waiting for it", async () => {
    const stopped = await held();
    await member.command("task.stop", { workspaceId, taskId: stopped.taskId });
    expect((await task(stopped.taskId)).toolCalls).toMatchObject([lapsed]);
    await harness.admin.command("workspace.stopAll", { workspaceId });
    const failed = await held();
    await done(failed.offer, { outcome: "failed", failure: { reason: "runner", cause: "endpoint", detail: "the model did not answer", infrastructure: true } });
    expect((await task(failed.taskId)).toolCalls).toMatchObject([lapsed]);
    clock.advance(3600_000);
    expect((await claim()).kind).toBe("work");
    await idle();
  });

  it("is carried out once when the attempt ends to wait", async () => {
    const { taskId, offer } = await held();
    await done(offer, { outcome: "held" });
    const run = await claim();
    expect(run.act).toMatchObject({ tool: "mail.send", input: { target: "c" } });
    await act(run, "succeeded");
    expect((await task(taskId)).toolCalls).toMatchObject([{ outcome: "succeeded" }]);
    expect((await claim()).kind).toBe("work");
  });
});

describe("a repeat that does not succeed", () => {
  it("leaves the call unknown whatever it came to, so that the next way of settling it is tried", async () => {
    const taskId = await start();
    const work = await claim();
    await call(work, 1, "label.set", "x", "unknown");
    await done(work);
    for (const [outcome, error] of [["failed", "a secret of the tool could not be leased"], ["rejected", "the approval could not be read"]] as const) {
      const repeat = await claim();
      expect(repeat.act).toMatchObject({ tool: "label.set" });
      await send(repeat, { kind: "tool.call", callId: repeat.act?.callId, tool: "label.set", effect: "write", input: { target: "x" } });
      await send(repeat, { kind: "tool.result", callId: repeat.act?.callId, outcome, output: { error } });
      expect((await driver.complete(repeat, { output: { tool: "label.set", outcome, output: { error } } })).status).toBe(200);
      expect((await task(taskId)).toolCalls[0]).not.toHaveProperty("reconciled");
    }
    // Both repeats used up, it is a person's to say: the failures settled nothing.
    await idle();
    const asked = await task(taskId);
    expect(asked).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool: "label.set" }, toolCalls: [{ outcome: "failed", unknown: true }] });
    expect(asked.toolCalls[0]).not.toHaveProperty("reconciled");
  });
});

describe("a call whose executor is gone", () => {
  it("is unknown when it was approved, and not made when it could not have started", async () => {
    // Its runner is lost, or its task stopped, or its attempt ends without saying how it went.
    const lost = await start();
    const first = await claim();
    await call(first, 1, "mail.send", "a");
    // An effect reported but never asked for could not have run.
    await send(first, { kind: "tool.call", callId: callId(first, 2), tool: "mail.send", effect: "write", input: { target: "b" } });
    lose();
    expect((await task(lost)).toolCalls.map((one) => [one.unknown ?? false, (one.output as { error: string }).error.startsWith("The call was not made")])).toEqual([[true, false], [false, true]]);
    await harness.admin.command("workspace.stopAll", { workspaceId });
    const unsettled = async (): Promise<number> => (await member.query("health", { workspaceId })).unknownCalls;
    const before = await unsettled();
    const stopped = await start();
    await call(await claim(), 1, "mail.send", "a");
    await member.command("task.stop", { workspaceId, taskId: stopped });
    expect((await task(stopped)).toolCalls).toMatchObject([{ outcome: "failed", unknown: true }]);
    // Health counts what is still to be settled: the call of a task that ended is only on its record.
    expect(await unsettled()).toBe(before);
    const ended = await start();
    const offer = await claim();
    await call(offer, 1, "mail.send", "a");
    await done(offer);
    expect(await task(ended)).toMatchObject({ state: "needs_you", needs: { kind: "reconcile" }, toolCalls: [{ unknown: true }] });
    expect(await unsettled()).toBe(before + 1);
    await answer(ended, true);
    expect(await unsettled()).toBe(before);
  });

  it("of an act that was stopped while it ran is unknown; one never started was not made", async () => {
    const taskId = await start();
    const work = await claim();
    expect(await call(work, 1, "mail.send", "c")).toMatchObject({ state: "pending" });
    await done(work, { outcome: "held" });
    for (const approval of (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals) await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest });
    await claim();
    await member.command("task.stop", { workspaceId, taskId });
    expect((await task(taskId)).toolCalls).toMatchObject([{ outcome: "failed", unknown: true }]);
  });
});

describe("a call Brain carries out", () => {
  const message = { callId: "post-1", tool: "message.send", input: { text: "x" } };

  it("is unknown when the other side may have taken it, and failed when it refused it", async () => {
    for (const [status, state] of [[502, "unknown"], [400, "failed"]] as const) {
      await start();
      const offer = await claim();
      teams = () => Promise.resolve(new Response("", { status }));
      expect(await post<BrainToolResponse>(offer, "brain-tool", message)).toMatchObject({ state });
      await harness.admin.command("workspace.stopAll", { workspaceId });
    }
  });

  it("cut off by a stop of Brain is never carried out again: a person is asked, and the work goes on with their answer", async () => {
    const taskId = await start();
    const offer = await claim();
    const before = posts;
    let fail = (): void => undefined;
    const arrived = new Promise<void>((here) => { teams = (made) => new Promise((_done, reject) => { made(); fail = () => reject(new Error("the process is gone")); here(); }); });
    const cut = post(offer, "brain-tool", message);
    await arrived;
    await restart();
    teams = (made) => Promise.resolve(made());
    fail();
    await cut.catch(() => undefined);
    expect(await post<BrainToolResponse>(offer, "brain-tool", message)).toMatchObject({ state: "unknown" });
    await done(offer);
    expect(posts).toBe(before + 1);
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool: "message.send" } });
    await answer(taskId, true);
    expect((await claim()).kind).toBe("check");
  });

  it("is looked up by Brain for a change of the workspace's files: taken up when its commit is there, else not made", async () => {
    for (const committed of [true, false]) {
      driver.script({ worker: () => ({ outcome: "failed", result: "", failure: { reason: "limit", detail: "Out of turns", infrastructure: false } }) });
      const failedTask = await start("heal");
      await driver.step();
      const healer = await claim();
      expect(healer.agent.name).toBe("workspace-healer");
      const input = { task: failedTask, files: [{ path: "agents/worker/prompt.md", content: `Read in pieces (${committed}).\n` }], message: "Read in pieces", why: "It ran out of turns." };
      const request = { callId: "fix-1", tool: "workspace.fix", input };
      expect(await post<BrainToolResponse>(healer, "brain-tool", request)).toMatchObject({ state: "pending" });
      const [approval] = (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals;
      // Approval waits for the proposal to be tried on past work; a person who stops that leaves it unverified.
      await member.command("task.stop", { workspaceId, taskId: approval?.id as string });
      await harness.admin.command("approval.decide", { workspaceId, approvalId: approval?.id as string, decision: "approve", subjectDigest: approval?.subjectDigest as `sha256:${string}` });
      const healTask = healer.task.id;
      const rowId = (await task(healTask)).toolCalls[0]?.id as string;
      // Brain stops while it carries the call out: with the commit made, or before it.
      if (committed) await commitFix(harness.governor.gov, taskOf(harness.governor.gov.db, healTask), input, approval?.subject.baseCommit);
      harness.governor.gov.db.prepare("UPDATE tool_calls SET output_json=json_object('executing', 1) WHERE id=?").run(rowId);
      await restart();
      // The attempt that was running goes on; once it ends, Brain looks.
      await done(healer, "The fix was proposed.");
      await lookupsSettled(harness.governor.gov);
      const found = (await task(healTask)).toolCalls[0];
      expect(found).toMatchObject({ outcome: committed ? "succeeded" : "failed", reconciled: { happened: committed, by: "brain" } });
      expect((await harness.admin.query("file.read", { workspaceId, path: "agents/worker/prompt.md" })).content === `Read in pieces (${committed}).\n`).toBe(committed);
      // The fix that was found runs the failed task again.
      expect((await task(failedTask)).state).toBe(committed ? "ready" : "failed");
      await harness.admin.command("workspace.stopAll", { workspaceId });
    }
  });
});

describe("a task a person tries again", () => {
  it("asks about the call its stop left unknown before the work runs again", async () => {
    const taskId = await start();
    await call(await claim(), 1, "mail.send", "a");
    await member.command("task.stop", { workspaceId, taskId });
    await member.command("task.retry", { workspaceId, taskId: (await task(taskId)).rootId });
    await idle();
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool: "mail.send" } });
    await answer(taskId, false);
    expect(await task(taskId)).toMatchObject({ state: "ready" });
    expect((await claim()).kind).toBe("work");
  });
});

describe("a goal", () => {
  it("is not done while a call of one of its tasks is unknown", async () => {
    const taskId = await start();
    const offer = await claim();
    await call(offer, 1, "mail.send", "a", "unknown");
    await done(offer);
    const rootId = (await task(taskId)).rootId;
    expect(await task(rootId)).toMatchObject({ state: "running", waitingForYou: 1 });
    await answer(taskId, false);
    await done(await claim(), { output: { pass: true, score: 1, findings: "Fine." } });
    expect((await task(rootId)).state).toBe("done");
    expect(step(await task(rootId), "work").state).toBe("done");
  });
});

describe("a tool file", () => {
  it("names a read check with the same inputs and a tool to undo with, and no repeat where a call runs once", async () => {
    const write = (path: string, content: string): Promise<unknown> => harness.admin.command("file.write", { workspaceId, files: [{ path, content }, ...(content.includes("host_command") ? [] : [{ path: path.replace("tool.toml", "run.sh"), content: "#!/bin/sh\ncat\n" }])] });
    const refused = async (content: string, said: string): Promise<void> => {
      await expect(write("tools/probe.run/tool.toml", content)).rejects.toMatchObject({ problems: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining(said) as string })]) as unknown });
    };
    await refused(tool("write", 'check = "nothing.here"\n'), 'the check tool "nothing.here" does not exist');
    await refused(tool("write", 'check = "ticket.close"\n'), "must be a read tool");
    await refused(tool("write", 'check = "message.send"\n'), "must be a read tool");
    await refused(`description = "x"\neffect = "write"\ncheck = "ticket.find"\n[inputs.number]\n${text}`, "must take the same inputs");
    await refused(tool("write", 'compensate = "nothing.here"\n'), "compensate names another tool");
    await refused(tool("read", "idempotent = true\n"), "a read tool changes nothing");
    await refused(`description = "x"\neffect = "privileged"\nhost_command = "x.y"\nidempotent = true\n[inputs.target]\n${text}`, "runs once");
    await refused(`description = "x"\neffect = "write"\nruns = "brain"\nidempotent = true\n[inputs.target]\n${text}`, "Brain settles the calls");
    await expect(write("tools/probe.run/tool.toml", tool("write", 'check = "ticket.find"\n'))).resolves.toBeDefined();
  });
});
