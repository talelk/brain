import type { JobOffer, JsonValue } from "@brain/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * The record of an attempt that is taken back and offered again (docs/architecture.md section 6, "Offered again"): an approval stays bound to
 * the call it was given for, nothing of the new run is dropped or answered from the old one, an approved call whose end is not known is
 * never made again, the work continues from what was pushed, and attempts that wait for their next try hide no other.
 */
const clock = testClock();
const restart = 'description = "Restarts one container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';
const one = 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n';
const sha = (digit: string): string => digit.repeat(40);
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;

const post = async (offer: JobOffer, route: string, body: object): Promise<{ status: number; body: Record<string, JsonValue> }> => {
  const response = await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, ...body }) });
  return { status: response.status, body: (await response.json()) as Record<string, JsonValue> };
};
const ask = (offer: JobOffer, callId: string, container: string) => post(offer, "tool-call", { callId, tool: "deploy.restart", input: { container } });
const brain = (offer: JobOffer, callId: string, tool: string, input: JsonValue) => post(offer, "brain-tool", { callId, tool, input });
const start = async (): Promise<string> => step(await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "one" })).taskId), "work").id;
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing was offered");
  await driver.ack(offer);
  return offer;
};
/** The runner is gone: its lease runs out, the attempt is taken back and its backoff passes. */
const lose = (): void => {
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(2 * 3600_000);
};
/** A person says whether the unknown call of a task happened. */
const answer = async (taskId: string, pass: boolean, findings = ""): Promise<void> => { await member.command("task.check", { workspaceId, taskId, pass, findings }); };
const approve = async (): Promise<void> => {
  for (const approval of (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals) await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest });
};

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Integrity", { brain: '[approvals."deploy.restart"]\ntargets = ["cache"]\nper_day = 1\nuntil = "2030-01-01"\n', agents: { dev: { tools: ["deploy.restart", "memory.search", "task.note"] } }, tools: { "deploy.restart": restart }, plays: { one } }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass() });
});
/** Every test leaves the queue empty and nothing running. */
afterEach(async () => {
  for (const task of (await member.query("tasks.list", { workspaceId })).tasks) if (!["done", "failed", "stopped"].includes(task.state)) await member.command("task.stop", { workspaceId, taskId: task.id });
});
afterAll(() => harness.close());

describe("an attempt that is offered again", () => {
  it("never has an approval given for one call cover another", async () => {
    const taskId = await start();
    const first = await claim();
    expect((await ask(first, "call-1", "staging")).body).toMatchObject({ state: "pending" });
    await approve();
    expect((await ask(first, "call-1", "staging")).body).toMatchObject({ state: "approved" });
    lose();
    // The approved call was not heard of again: whether it happened is a person's to say before the work goes on.
    await answer(taskId, false);
    const second = await claim();
    expect([second.attemptId, second.fence]).toEqual([first.attemptId, first.fence + 1]);
    expect(await ask(second, "call-1", "PRODUCTION-DB")).toMatchObject({ status: 409, body: { error: { code: "CONFLICT" } } });
    expect(await brain(second, "call-1", "memory.search", { query: "anything" })).toMatchObject({ status: 409 });
    expect((await ask(second, "call-2", "PRODUCTION-DB")).body).toMatchObject({ state: "pending" });
    const record = await getTask(member, workspaceId, taskId);
    expect(record.approvals.map((approval) => [approval.state, approval.subject.input])).toEqual(expect.arrayContaining([["approved", { container: "staging" }], ["pending", { container: "PRODUCTION-DB" }]]));
  });

  it("numbers its events on from the last one the Governor holds, and none is dropped in silence", async () => {
    const taskId = await start();
    const first = await claim();
    const text = (seq: number, words: string) => ({ events: [{ kind: "text", channel: "assistant", text: words, seq, at: seq }] });
    await post(first, "events", text(1, "one"));
    await post(first, "events", text(2, "two"));
    lose();
    const second = (await driver.claim()) as JobOffer;
    expect((await driver.ack(second)).lastSeq).toBe(2);
    // A batch sent again, because its answer was lost, changes nothing; another event under a number that is taken is refused.
    expect((await post(second, "events", text(2, "two"))).body).toEqual({ through: 2 });
    expect(await post(second, "events", text(1, "again"))).toMatchObject({ status: 409, body: { error: { code: "CONFLICT" } } });
    expect((await post(second, "events", text(3, "three"))).body).toEqual({ through: 3 });
    const attempt = (await getTask(member, workspaceId, taskId)).attempts[0];
    const { events } = await member.query("task.events", { workspaceId, taskId, attemptId: attempt?.id ?? "" });
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it("gets no answer of an earlier call from a Brain-run tool", async () => {
    const taskId = await start();
    const first = await claim();
    expect((await brain(first, "call-1", "memory.search", { query: "release" })).body).toMatchObject({ state: "done" });
    lose();
    const second = await claim();
    expect(await brain(second, "call-1", "task.note", { text: "Written once." })).toMatchObject({ status: 409, body: { error: { code: "CONFLICT" } } });
    expect(await brain(second, "call-1", "memory.search", { query: "something else" })).toMatchObject({ status: 409 });
    expect((await brain(second, "call-2", "task.note", { text: "Written once." })).body).toMatchObject({ state: "done" });
    expect((await getTask(member, workspaceId, taskId)).notes.map((note) => note.text)).toEqual(["Written once."]);
  });

  it("links a file once however often its upload is sent", async () => {
    const taskId = await start();
    const offer = await claim();
    const upload = async (content: string) => driver.fetch(`/runner/v1/attempts/${offer.attemptId}/artifacts?${new URLSearchParams({ fence: String(offer.fence), name: "report.md", kind: "output", mediaType: "text/markdown" })}`, { method: "POST", body: content });
    for (const content of ["one", "one", "two", "one"]) expect((await upload(content)).status).toBe(200);
    expect((await getTask(member, workspaceId, taskId)).artifacts.map((artifact) => artifact.bytes)).toEqual([3, 3, 3]);
  });

  it("takes the whole input of a call whose event, cut to size, came first", async () => {
    const taskId = await start();
    const offer = await claim();
    const input = { text: "n".repeat(300_000) };
    const whole = JSON.stringify(input);
    await post(offer, "events", { events: [{ kind: "tool.call", callId: "call-1", tool: "task.note", effect: "read", input: { cut: true, characters: whole.length, start: whole.slice(0, 256 * 1024) }, seq: 1, at: 1 }] });
    expect((await brain(offer, "call-1", "task.note", input)).body).toMatchObject({ state: "done" });
    expect((await getTask(member, workspaceId, taskId)).toolCalls[0]?.input).toEqual(input);
  });

  it("starts from the commits it pushed, not from the base commit, and so does the next attempt of its task", async () => {
    await start();
    const first = await claim();
    expect(first.inheritedStates).toEqual([]);
    await post(first, "tool-call", { callId: "call-1", tool: "deploy.restart", input: { container: "web" }, stateCommits: { shop: sha("a") } });
    lose();
    const second = await claim();
    expect(second.inheritedStates).toEqual([{ attemptId: first.attemptId, commits: { shop: sha("a") } }]);
    // It fails for an infrastructure reason: the retry, an attempt of its own, continues from the same commits.
    await driver.complete(second, { outcome: "failed", failure: { reason: "runner", detail: "the disk is full", infrastructure: true } });
    clock.advance(2 * 3600_000);
    const third = await claim();
    expect(third.attemptId).not.toBe(first.attemptId);
    expect(third.inheritedStates.map((state) => state.commits)).toEqual([{ shop: sha("a") }]);
  });

  it("does not bring back a change an attempt that ended had taken out", async () => {
    await start();
    const first = await claim();
    await post(first, "tool-call", { callId: "call-1", tool: "deploy.restart", input: { container: "web" }, stateCommits: { shop: sha("b") } });
    // It ends with nothing left to push: the tree is the base commit's again. It failed no check, so the round goes on with another attempt.
    await driver.complete(first, { outcome: "held", result: "Waiting.", stateCommits: {} });
    await approve();
    const act = await claim();
    expect(act.kind).toBe("act");
    expect(act.inheritedStates).toEqual([]);
  });
});

describe("an approved call", () => {
  const held = async (container = "db"): Promise<string> => {
    const taskId = await start();
    const work = await claim();
    expect((await ask(work, "call-1", container)).body).toMatchObject({ state: "pending" });
    await driver.complete(work, { outcome: "held", result: "The restart waits for a person." });
    await approve();
    return taskId;
  };

  it("that a runner never acknowledged is offered again: nothing ran", async () => {
    await held();
    const offered = (await driver.claim()) as JobOffer;
    expect(offered.kind).toBe("act");
    lose();
    const again = await claim();
    expect([again.attemptId, again.kind, again.act?.input]).toEqual([offered.attemptId, "act", { container: "db" }]);
  });

  it("whose runner is lost while it runs is never made again unasked: it is unknown, the work waits until a person says whether it happened, and the agent is told", async () => {
    // The day's one use of the standing approval is taken, so a person is asked for this one.
    const other = await start();
    expect((await ask(await claim(), "call-1", "cache")).body).toMatchObject({ state: "approved" });
    await member.command("task.stop", { workspaceId, taskId: other });
    const taskId = await held("cache");
    const act = await claim();
    expect(act.kind).toBe("act");
    lose();
    expect(await driver.claim()).toBeNull();
    const record = await getTask(member, workspaceId, taskId);
    expect(record.attempts.filter((attempt) => attempt.kind === "act").map((attempt) => attempt.state)).toEqual(["failed"]);
    expect(record.toolCalls).toMatchObject([{ tool: "deploy.restart", outcome: "failed", unknown: true, output: { unknown: true, error: expect.stringContaining("not known") as string } }]);
    expect(record.needs).toEqual({ kind: "reconcile", callId: record.toolCalls[0]?.id, tool: "deploy.restart", since: expect.any(Number) as number });
    await answer(taskId, false, "The container still shows its old start time.");
    const next = await claim();
    expect(next.kind).toBe("work");
    expect(next.task.findings.join("\n")).toMatch(/did not happen.*old start time/su);
    expect((await getTask(member, workspaceId, taskId)).toolCalls[0]).toMatchObject({ outcome: "failed", reconciled: { happened: false, by: "person", name: expect.any(String) as string } });
    // It did not happen, so asking for it again is a new call with a new approval, which what stands may give.
    clock.advance(86_400_000);
    sweepAttempts(harness.governor.gov);
    clock.advance(2 * 3600_000);
    expect((await ask(await claim(), "call-2", "cache")).body).toMatchObject({ state: "approved" });
  });

  it("is not offered again when its runner is removed", async () => {
    const taskId = await held();
    await claim();
    await harness.admin.command("runner.remove", { runnerId: driver.runnerId });
    driver = await enrolRunner(harness, { checker: () => pass() });
    expect((await driver.claim())?.kind ?? "none").not.toBe("act");
    expect((await getTask(member, workspaceId, taskId)).toolCalls).toMatchObject([{ outcome: "failed", output: { unknown: true } }]);
  });
});

describe("attempts that wait for their next try", () => {
  it("hide no attempt that is ready, are listed in the queue and are not counted as waiting for a runner", async () => {
    const parkedTask = await start();
    const { db } = harness.governor.gov;
    const template = db.prepare("SELECT * FROM attempts WHERE task_id=?").get(parkedTask) as { id: string; workspace_id: string };
    db.prepare("UPDATE attempts SET available_at_ms=?, tries=3 WHERE id=?").run(clock.nowMs() + 86_400_000, template.id);
    const insert = db.prepare("INSERT INTO attempts(id, workspace_id, task_id, kind, agent, state, tries, available_at_ms, created_at_ms) VALUES (?,?,?,'work','dev','queued',1,?,?)");
    db.transaction(() => { for (let n = 0; n < 5_001; n++) insert.run(`a_parked${n}`, workspaceId, parkedTask, clock.nowMs() + 3600_000 + n, 1); })();
    const readyTask = await start();
    const overview = await member.query("overview", {});
    expect(overview.workspaces.find((workspace) => workspace.id === workspaceId)?.attemptsWaiting).toBe(1);
    const queue = await member.query("queue", { workspaceId });
    expect(queue.waiting[0]).toMatchObject({ taskId: readyTask, rank: 1 });
    expect(queue.waiting.filter((item) => item.wait.kind === "backoff").length).toBeGreaterThan(0);
    // The task page of a parked task says when it is next tried, however many others are parked before it.
    expect((await getTask(member, workspaceId, parkedTask)).queued).toMatchObject({ wait: { kind: "backoff" } });
    process.env["BRAIN_METRICS_TOKEN"] = "scrape";
    try {
      clock.advance(30_000);
      const text = await (await harness.anonymous.fetch("/metrics", { headers: { authorization: "Bearer scrape" } })).text();
      expect(text).toContain("brain_oldest_queued_seconds 30\n");
    } finally {
      delete process.env["BRAIN_METRICS_TOKEN"];
    }
    expect((await claim()).task.id).toBe(readyTask);
    db.prepare("DELETE FROM attempts WHERE id LIKE 'a_parked%'").run();
  });
});
