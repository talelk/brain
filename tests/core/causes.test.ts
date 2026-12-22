import type { JobOffer, Task } from "@brain/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { enrolRunner, modelTokenOf, type Driver, type Reply } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** Each kind of failure recovers its own way (docs/model.md, "Recovering from a failure"), as the Governor drives it end to end. */
const clock = testClock();
const one = (agent: string): string => `title = "${agent}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n`;
const failed = (cause: NonNullable<Reply["failure"]>["cause"], detail: string, infrastructure = true): Reply => ({ outcome: "failed", result: "half an answer", failure: { reason: "engine", detail, infrastructure, ...(cause ? { cause } : {}) } });

let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
/** The model server answers nothing at all. */
let away = false;

const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing was offered");
  await driver.ack(offer);
  return offer;
};
const done = async (offer: JobOffer, reply: Reply | string): Promise<void> => void expect((await driver.complete(offer, reply)).status).toBe(200);
const start = async (play = "dev"): Promise<string> => step(await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play })).taskId), "work").id;
const task = (taskId: string): Promise<Task> => getTask(member, workspaceId, taskId);
const heals = async (): Promise<number> => (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks.filter((one) => one.heals).length;

beforeAll(async () => {
  harness = await createHarness({
    clock,
    // The model refuses every call for its rate limit and says when it may be asked again.
    fetch: (input) => (away ? Promise.reject(new TypeError("fetch failed")) : String(input).startsWith("https://model.example") ? Promise.resolve(new Response('{"error":{"message":"rate limited"}}', { status: 429, headers: { "retry-after": "900", "content-type": "application/json" } })) : Promise.reject(new Error("tests do not reach the network"))),
  });
  ({ workspaceId } = await makeWorkspace(harness, "Causes", {
    brain: '[limits]\ndaily_spend_usd = 1\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "m"\ninput_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n',
    agents: { dev: {}, "workspace-healer": {} }, plays: { dev: one("dev") },
  }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done.", "workspace-healer": () => "Looked." });
});
afterEach(async () => {
  await harness.admin.command("workspace.stopAll", { workspaceId });
  clock.advance(86_400_000);
});
afterAll(() => harness.close());

describe("a model's rate limit", () => {
  it("is noted at the gateway, kept in its answer, and waited for at least as long as asked; the queue says why and until when", async () => {
    const taskId = await start();
    const offer = await claim();
    const token = await modelTokenOf(driver, offer);
    const answer = await driver.fetch("/model/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [] }) });
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([429, "900"]);
    const at = clock.now;
    await done(offer, failed("rate-limit", "quota or rate limit: 429"));
    expect((await task(taskId)).queued).toMatchObject({ wait: { kind: "backoff", cause: "rate-limit", until: at + 900_000 } });
    clock.advance(899_000);
    expect(await driver.claim()).toBeNull();
    clock.advance(1_000);
    await done(await claim(), "Done.");
    expect(step(await task((await task(taskId)).rootId), "work").state).toBe("running");
  });
});

describe("a model that cannot be reached", () => {
  it("is waited for without using a try, 100 times in a row, and the queue says so", async () => {
    away = true;
    const taskId = await start();
    for (let outage = 1; outage <= 102; outage += 1) {
      const offer = await claim();
      const token = await modelTokenOf(driver, offer);
      const answer = await driver.fetch("/model/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [] }) });
      expect(answer.status).toBe(502);
      await done(offer, failed("endpoint", "The model main could not be reached"));
      const { wait } = (await task(taskId)).queued!;
      // About four days of it are free; an outage that goes on starts to count, and is not free again.
      expect(wait).toMatchObject({ kind: "backoff", cause: "endpoint", tries: Math.max(0, outage - 100) });
      expect("outage" in wait).toBe(outage <= 100);
      clock.advance(3_600_000);
    }
    away = false;
    await done(await claim(), "Done.");
    expect((await task(taskId)).attempts.filter((one) => one.kind === "work").at(-1)).toMatchObject({ state: "succeeded" });
    expect(await heals()).toBe(0);
  });
});

describe("a daily cap used up in the middle of an attempt", () => {
  it("makes the work wait for the next day: no try used, nothing failed or healed", async () => {
    await start();
    await start();
    const first = await claim();
    const second = await claim();
    await done(first, { result: "Spent the day.", usage: { inputTokens: 2_000_000, microUsd: 2_000_000 } });
    // The check of the first waits too; the second was refused by the gateway in the middle.
    await done(second, failed(undefined, "the model refused: the workspace's daily spend cap is used up", false));
    const work = (await task(second.task.id)).attempts[0];
    expect(work?.failure).toMatchObject({ cause: "budget", limit: { name: "workspace.daily_spend_usd" } });
    expect(await driver.claim()).toBeNull();
    const held = await task(second.task.id);
    expect(held).toMatchObject({ state: "ready", queued: { wait: { kind: "daily-cap", capMicroUsd: 1_000_000, until: expect.any(Number) as number } } });
    expect(await heals()).toBe(0);
    clock.advance(86_400_000);
    await driver.drain();
    expect((await task(second.task.id)).attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "failed"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(harness.governor.gov.db.prepare("SELECT MAX(tries) AS tries FROM attempts WHERE task_id=?").get(second.task.id)).toEqual({ tries: 0 });
  });
});

describe("a daily cap used up by an attempt that left a call unknown", () => {
  it("still waits for the next day once a person has said whether the call happened", async () => {
    await start();
    await start();
    const spender = await claim();
    const offer = await claim();
    const taskId = offer.task.id;
    await done(spender, { result: "Spent the day.", usage: { inputTokens: 2_000_000, microUsd: 2_000_000 } });
    const callId = `${offer.attemptId}-f${offer.fence}-call-1`;
    const events = [{ kind: "tool.call", callId, tool: "mail.send", effect: "write", input: { target: "a" }, seq: 1, at: 1 }, { kind: "tool.result", callId, outcome: "unknown", output: { error: "no answer" }, seq: 2, at: 2 }];
    expect((await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, events }) })).status).toBe(200);
    await done(offer, failed(undefined, "the model refused: the workspace's daily spend cap is used up", false));
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "reconcile" } });
    await member.command("task.check", { workspaceId, taskId, pass: true, findings: "" });
    expect(await task(taskId)).toMatchObject({ state: "ready", queued: { wait: { kind: "daily-cap" } } });
    clock.advance(86_400_000);
    await driver.drain();
    expect((await task(taskId)).attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "failed"], ["work", "succeeded"], ["check", "succeeded"]]);
  });
});

describe("an answer that is not the JSON asked for", () => {
  it("is asked for three times in all, then a person looks: passing accepts it as it is", async () => {
    const before = await heals();
    const taskId = await start();
    for (let tried = 0; tried < 3; tried += 1) {
      await done(await claim(), failed("bad-answer", "the agent's final answer is not the required JSON"));
      clock.advance(3600_000);
    }
    expect(await driver.claim()).toBeNull();
    const asked = await task(taskId);
    expect(asked).toMatchObject({ state: "needs_you", needs: { kind: "check", cause: "bad-answer", findings: expect.stringMatching(/3 times[\s\S]*> half an answer/u) as string } });
    expect(asked.attempts).toHaveLength(3);
    expect(await heals()).toBe(before);
    await member.command("task.check", { workspaceId, taskId, pass: true, findings: "" });
    expect(await task(taskId)).toMatchObject({ state: "done", result: "half an answer" });
  });
});

describe("a conversation that outgrew the model's window", () => {
  it("goes on once, compacted, and fails the second time", async () => {
    const before = await heals();
    const taskId = await start();
    const first = await claim();
    await driver.fetch(`/runner/v1/attempts/${first.attemptId}/artifacts?${new URLSearchParams({ fence: String(first.fence), name: "session.jsonl", kind: "session", mediaType: "text/plain" })}`, { method: "POST", body: "s\n" }).then(async (response) => {
      const session = (await response.json()) as { digest: string; bytes: number };
      await driver.fetch(`/runner/v1/attempts/${first.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: first.fence, events: [{ kind: "savepoint", engine: "fixture", session, stateCommits: {}, baseCommits: {}, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 }, seq: 1, at: 1 }] }) });
    });
    await done(first, failed("overflow", "context overflow: the prompt is too long", false));
    const second = await claim();
    expect(second.resume).toMatchObject({ from: first.attemptId, compact: true });
    await done(second, failed("overflow", "context overflow: the prompt is too long", false));
    expect(await task(taskId)).toMatchObject({ state: "failed" });
    expect(await heals()).toBe(before + 1);
  });
});

describe("changes that do not merge", () => {
  it("ask a person when the agent cannot edit them", async () => {
    const before = await heals();
    const taskId = await start();
    await done(await claim(), failed("conflict", "the changes of the tasks this one waits for do not merge in project app: conflict in a.txt", false));
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "check", cause: "conflict", findings: expect.stringContaining("conflict in a.txt") as string } });
    expect(await heals()).toBe(before);
  });
});

describe("a runner lost again and again", () => {
  it("takes the work back at once and keeps counting afresh while the work is saved", async () => {
    await start();
    let offer = await claim();
    for (let lost = 1; lost <= 3; lost += 1) {
      const saved = await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, events: [{ kind: "savepoint", engine: "fixture", stateCommits: {}, baseCommits: {}, usage: { inputTokens: lost, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: lost }, seq: lost, at: 1 }] }) });
      expect(saved.status).toBe(200);
      clock.advance(61_000);
      sweepAttempts(harness.governor.gov);
      offer = await claim();
    }
    expect((harness.governor.gov.db.prepare("SELECT tries FROM attempts WHERE id=?").get(offer.attemptId) as { tries: number }).tries).toBe(1);
  });
});
