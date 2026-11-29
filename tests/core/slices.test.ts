import { MAX_SLICES, type JobOffer, type Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { meterUsage } from "../../apps/governor/src/trust/usage";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Waits and slices (docs/model.md, "Long work"): an attempt that waits or has run its time ends on purpose, holding no runner, and the work
 * goes on in another. None of it is a failure, and the agent's limits stand for the whole round.
 */
const clock = testClock();
const DAY = 86_400_000;
const play = (id: string, agent: string, extra = ""): string => `title = "${id}"\n${extra}[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n`;
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';

let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;

const start = async (name: string): Promise<string> => (await member.command("task.create", { workspaceId, play: name })).taskId;
const goal = (taskId: string): Promise<Task> => getTask(member, workspaceId, taskId);
const work = async (taskId: string): Promise<Task> => getTask(member, workspaceId, step(await goal(taskId), "work").id);
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
const row = (attemptId: string) => harness.governor.gov.db.prepare("SELECT tries, state, payload_json AS payload FROM attempts WHERE id=?").get(attemptId) as { tries: number; state: string; payload: string };
/** A save point of the running attempt: a session the next run goes on from. */
async function save(turn: Turn): Promise<void> {
  const ref = await turn.upload("session.jsonl", `{"type":"session","of":"${turn.offer.attemptId}"}\n`, "session");
  await turn.event({ kind: "savepoint", engine: "fixture", session: ref, stateCommits: {}, baseCommits: {}, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 1 } });
}
/** Ends the offered attempt as a slice that used this much, changed something or not. */
const slice = (offer: JobOffer, changed: boolean, usage: { inputTokens?: number; turns?: number } = {}) => driver.complete(offer, { yield: { reason: "slice", changed }, usage });

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done.", asker: () => "Done.", lead: () => "Done." });
  workspaceId = (await makeWorkspace(harness, "Slices", {
    // These slices report tokens by the hundred thousand with nothing to show for them: stagnation is tested in `progress.test.ts`.
    brain: "[limits]\nstagnation_tokens = 0\n",
    agents: { dev: { tools: ["deploy.restart"] }, asker: { tools: ["task.ask"] }, lead: { tools: ["task.create"] } },
    tools: { "deploy.restart": restart },
    plays: { dev: play("dev", "dev"), asker: play("asker", "asker"), lead: play("lead", "lead") },
  })).workspaceId;
  member = await harness.member(workspaceId, "kim@example.com", "member");
});
afterAll(() => harness.close());

describe("a wait that holds no runner", () => {
  it("an approval answered the next day: the attempt has ended, exactly the approved call runs, and the work goes on with its result", async () => {
    const taskId = await start("dev");
    const offer = await claim();
    driver.script({ dev: async (turn) => { await save(turn); await turn.tool("deploy.restart", { container: "web" }); return { yield: { reason: "approval" } }; } });
    await driver.finish(offer);
    const waiting = await work(taskId);
    expect(waiting).toMatchObject({ state: "needs_you", needs: { kind: "approval" } });
    expect(waiting.attempts).toMatchObject([{ state: "held", yield: "approval", failure: null }]);
    // No runner is in use: the queue says so, and gives out nothing.
    expect(await driver.claim()).toBeNull();
    const queue = await member.query("queue", { workspaceId });
    expect(queue.blocked.find((item) => item.taskId === waiting.id)?.wait).toEqual({ kind: "person", need: "approval" });

    clock.advance(DAY);
    sweepAttempts(harness.governor.gov);
    const approval = (await work(taskId)).approvals[0]!;
    expect(approval.state).toBe("pending");
    await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest, reason: "" });
    const act = await claim();
    expect(act).toMatchObject({ kind: "act", act: { tool: "deploy.restart", input: { container: "web" } } });
    await driver.complete(act, { result: "restarted", output: { tool: "deploy.restart", outcome: "succeeded", output: { restarted: true } } });
    const next = await claim();
    expect(next.kind).toBe("work");
    expect(next.attemptId).not.toBe(offer.attemptId);
    expect(next.resume).toMatchObject({ from: offer.attemptId, calls: [{ tool: "deploy.restart", state: "succeeded", output: { restarted: true } }] });
    await driver.complete(next, "Restarted.");
    await driver.drain();
    const done = await work(taskId);
    expect(done.state).toBe("done");
    expect(done.toolCalls.map((call) => [call.tool, call.outcome])).toEqual([["deploy.restart", "succeeded"]]);
    expect(row(next.attemptId).tries).toBe(0);
  });

  it("a question frees the runner at once, and the answer is given to the work that goes on", async () => {
    const taskId = await start("asker");
    const offer = await claim();
    driver.script({ asker: async (turn) => { await save(turn); await turn.brain("task.ask", { question: "Which region?" }); return { yield: { reason: "question" } }; } });
    await driver.finish(offer);
    expect(await work(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "answer", question: "Which region?" } });
    expect(await driver.claim()).toBeNull();
    await member.command("task.answer", { workspaceId, taskId: (await work(taskId)).id, answer: "Europe." });
    const next = await claim();
    expect(next.resume?.calls).toMatchObject([{ tool: "task.ask", state: "succeeded", output: { status: "answered", answer: "Europe." } }]);
    await driver.complete(next, "In Europe.");
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });

  it("sub-tasks free the runner: the task waits for them and goes on with their results", async () => {
    const taskId = await start("lead");
    const offer = await claim();
    driver.script({ lead: async (turn) => { await save(turn); await turn.brain("task.create", { title: "Part", goal: "Do a part.", agent: "dev" }); return { yield: { reason: "subtasks" } }; } });
    driver.script({ dev: () => "The part is done." });
    await driver.finish(offer);
    expect((await work(taskId)).state).toBe("waiting");
    const part = await claim();
    expect(part.agent.name).toBe("dev");
    await driver.complete(part, "The part is done.");
    await driver.step();
    const next = await claim();
    expect(next).toMatchObject({ kind: "work", agent: { name: "lead" }, resume: { from: offer.attemptId } });
    expect(next.context.results).toMatchObject([{ title: "Part", result: "The part is done." }]);
    await driver.complete(next, "All done.");
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });

  it("an attempt that yields completes held, and nothing else", async () => {
    const taskId = await start("dev");
    const offer = await claim();
    expect((await driver.complete(offer, { outcome: "succeeded", result: "x", yield: { reason: "slice" } })).status).toBe(400);
    await driver.complete(offer, "Done.");
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });
});

describe("a stopping runner and a restarting Governor", () => {
  it("work a drain gave back is queued at once, with no try used and nothing healed; so is a check", async () => {
    driver.script({ dev: () => ({ outcome: "failed", result: "", failure: { reason: "runner", detail: "lost", infrastructure: true } }) });
    const taskId = await start("dev");
    await driver.step();
    clock.advance(5_000);
    const second = await claim();
    expect(row(second.attemptId).tries).toBe(1);
    await driver.complete(second, { yield: { reason: "drain" } });
    const third = await claim();
    expect(third.attemptId).not.toBe(second.attemptId);
    expect(row(third.attemptId).tries).toBe(1);
    await driver.complete(third, "Done.");
    const check = await claim();
    expect(check.kind).toBe("check");
    await driver.complete(check, { yield: { reason: "drain" } });
    const again = await claim();
    expect(again).toMatchObject({ kind: "check", context: { review: [{ attemptId: third.attemptId }] } });
    await driver.complete(again, pass());
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
    expect((await goal(taskId)).heal).toBeNull();
  });

  it("a drain before anything was saved leaves what an earlier attempt saved to go on from", async () => {
    const taskId = await start("dev");
    const first = await claim();
    driver.script({ dev: async (turn) => { await save(turn); return { yield: { reason: "slice", changed: true } }; } });
    await driver.finish(first);
    const second = await claim();
    await driver.complete(second, { yield: { reason: "drain" } });
    const third = await claim();
    expect(third.resume?.from).toBe(first.attemptId);
    await driver.complete(third, "Done.");
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });

  it("a restart shorter than a lease takes nothing back, however long ago the runner last renewed", async () => {
    const taskId = await start("dev");
    const offer = await claim();
    clock.advance(55_000);
    await harness.restart();
    member = await harness.signIn("kim@example.com");
    clock.advance(30_000);
    sweepAttempts(harness.governor.gov);
    expect(row(offer.attemptId)).toMatchObject({ state: "running", tries: 0 });
    driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done.", asker: () => "Done.", lead: () => "Done." }, { name: "after restart" });
    clock.advance(61_000);
    sweepAttempts(harness.governor.gov);
    expect(row(offer.attemptId).state).toBe("queued");
    clock.advance(5_000);
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });
});

describe("slices", () => {
  it("go on in new attempts that count as one round: no check between them, and the agent's limits are what the round has left", async () => {
    const taskId = await start("dev");
    const first = await claim();
    const whole = first.agent.limits;
    await slice(first, true, { inputTokens: 600_000, turns: 40 });
    const second = await claim();
    expect(second.kind).toBe("work");
    expect(second.task.round).toBe(1);
    expect(second.agent.limits).toMatchObject({ tokens: whole.tokens - 600_000, turns: whole.turns - 40 });
    await slice(second, true, { inputTokens: 400_000, turns: 10 });
    const third = await claim();
    expect(third.agent.limits).toMatchObject({ tokens: whole.tokens - 1_000_000, turns: whole.turns - 50 });
    await driver.complete(third, "Done.");
    await driver.drain();
    expect((await work(taskId)).state).toBe("done");
  });

  it("fail the task with the limit named once the round has used all its agent may", async () => {
    const taskId = await start("dev");
    const first = await claim();
    await slice(first, true, { turns: first.agent.limits.turns });
    const failed = await work(taskId);
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed.attempts.at(-1)?.failure?.limit).toMatchObject({ name: "agent.turns", value: first.agent.limits.turns, agent: "dev" });
    // It counts with the limits in Insights.
    const insights = await member.query("insights", { workspaceId, days: 7, timeZone: "UTC" });
    expect(insights.failures.map((failure) => failure.bucket)).toEqual(["limits"]);
    // A person who tries it again starts the round's count afresh.
    await member.command("task.retry", { workspaceId, taskId: failed.id });
    expect((await claim()).agent.limits.turns).toBe(first.agent.limits.turns);
    await member.command("task.stop", { workspaceId, taskId });
  });

  it("stop for a person after two that moved nothing on, and count again from where they let the work go on", async () => {
    const taskId = await start("dev");
    await slice(await claim(), false);
    await slice(await claim(), false);
    const stalled = await work(taskId);
    expect(stalled).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "stalled", until: null } });
    expect(await driver.claim()).toBeNull();
    // It never stops by itself, however long nobody answers.
    clock.advance(30 * DAY);
    await member.command("task.steer", { workspaceId, taskId, priority: "high" });
    expect((await work(taskId)).state).toBe("needs_you");
    await member.command("task.checkpoint", { workspaceId, taskId: stalled.id });
    await slice(await claim(), false);
    await slice(await claim(), true);
    await slice(await claim(), false);
    expect((await work(taskId)).state).toBe("ready");
    await slice(await claim(), false);
    expect((await work(taskId)).state).toBe("needs_you");
    await member.command("task.stop", { workspaceId, taskId });
  });

  it("count a call that succeeded and was not made in the slice before as progress", async () => {
    const taskId = await start("dev");
    const calls = async (command: string): Promise<void> => {
      const offer = await claim();
      driver.script({ dev: async (turn) => { await turn.event({ kind: "native.call", callId: "n1", name: "bash", input: { command } }); await turn.event({ kind: "native.result", callId: "n1", ok: true, output: "" }); return { yield: { reason: "slice", changed: false } }; } });
      await driver.finish(offer);
    };
    await calls("ls");
    await calls("cat a");
    await calls("cat b");
    expect((await work(taskId)).state).toBe("ready");
    await calls("cat b");
    await calls("cat b");
    expect((await work(taskId)).needs).toMatchObject({ reason: "stalled" });
    await member.command("task.stop", { workspaceId, taskId });
  });

  it(`are at most ${MAX_SLICES} in a round, also when the last one left a call unknown`, async () => {
    const unbounded = (await makeWorkspace(harness, "Endless", { agents: { dev: { uncapped: true, tools: ["deploy.restart"] } }, tools: { "deploy.restart": restart }, plays: { dev: play("dev", "dev") }, brain: '[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "fixture"\ninput_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n' })).workspaceId;
    const taskId = (await harness.admin.command("task.create", { workspaceId: unbounded, play: "dev" })).taskId;
    for (let n = 1; n < MAX_SLICES; n += 1) await slice(await claim(), true);
    const last = await claim();
    const callId = `${last.attemptId}-f${last.fence}-call-1`;
    await driver.fetch(`/runner/v1/attempts/${last.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: last.fence, events: [
      { kind: "tool.call", callId, tool: "deploy.restart", effect: "privileged", input: { container: "web" }, seq: 1, at: 1 }, { kind: "tool.result", callId, outcome: "unknown", output: { error: "no answer" }, seq: 2, at: 2 },
    ] }) });
    await slice(last, true);
    const current = async (): Promise<Task> => getTask(harness.admin, unbounded, step(await getTask(harness.admin, unbounded, taskId), "work").id);
    const asked = await current();
    expect(asked).toMatchObject({ state: "needs_you", needs: { kind: "reconcile" } });
    await harness.admin.command("task.check", { workspaceId: unbounded, taskId: asked.id, pass: true, findings: "" });
    const task = await current();
    expect(task.state).toBe("failed");
    expect(task.attempts.filter((attempt) => attempt.kind === "work")).toHaveLength(MAX_SLICES);
    expect(task.attempts.at(-1)?.failure?.limit).toEqual({ name: "slices", value: MAX_SLICES, used: MAX_SLICES });
    expect(await driver.claim().then((offer) => offer?.agent.name ?? null)).not.toBe("dev");
  }, 30_000);

  it("keep their model token for as long as they run, however long that is", async () => {
    const taskId = await start("dev");
    const offer = await claim();
    const token = ((await (await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/model-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence }) })).json()) as { token: string }).token;
    const call = () => harness.anonymous.fetch("/model/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" }).then((response) => response.status);
    clock.advance(30 * DAY);
    // Not refused as a token: the model of the test does not answer.
    expect(await call()).not.toBe(401);
    meterUsage(harness.governor.gov.db, offer.attemptId, "main", { inputTokens: offer.agent.limits.tokens, outputTokens: 0, cachedInputTokens: 0, microUsd: 0 });
    // The gateway holds the agent's token limit for every agent.
    expect(await call()).toBe(403);
    // The runner's session ran out in that month: it says hello again, and completes.
    await driver.heartbeat([offer.attemptId]);
    expect((await driver.complete(offer, "Done.")).status).toBe(200);
    expect(await call()).toBe(401);
    await member.command("task.stop", { workspaceId, taskId });
  });
});
