import type { AckResponse, JobOffer, LeaseResponse, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { directionAuthor } from "../../apps/governor/src/tasks/store";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/**
 * Steering a goal that is under way (docs/model.md, "Steering a goal" and "The queue") in a workspace with no planner, where nothing of a
 * plan changes: a direction is given to the work that runs, which hears it while it runs, or ends and goes on with it from its save point;
 * work that ran past it is run once more. A pause ends the work where it stands and holds it until the goal is resumed. Neither uses a try.
 * Changing a goal's plan is `replan.test.ts`.
 */
const two = 'title = "Two steps"\n[[step]]\nid = "first"\nagent = "dev"\ngoal = "Look."\n[[step]]\nid = "second"\nagent = "dev"\ngoal = "Fix."\nafter = ["first"]\n';
const one = 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n';
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';
const SAID = "The network changed yesterday. Concentrate on that.";

let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;

const start = async (play: string): Promise<string> => (await member.command("task.create", { workspaceId, play })).taskId;
const goal = (taskId: string): Promise<Task> => getTask(member, workspaceId, taskId);
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
const renew = async (offer: JobOffer): Promise<LeaseResponse> => (await (await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/renew`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence }) })).json()) as LeaseResponse;
const steer = (taskId: string, change: { instruction?: string; paused?: boolean }) => member.command("task.steer", { workspaceId, taskId, ...change });
const row = (attemptId: string) => harness.governor.gov.db.prepare("SELECT tries, state FROM attempts WHERE id=?").get(attemptId) as { tries: number; state: string };
/** The latest direction a renewal gives the attempt to hear. */
const given = async (offer: JobOffer): Promise<number> => (await renew(offer)).steer?.at(-1)?.id ?? 0;
const events = (taskId: string): string[] => (harness.governor.gov.db.prepare("SELECT type FROM events WHERE subject=? AND type IN ('task.steered','task.instructed') ORDER BY seq").all(`task:${taskId}`) as Array<{ type: string }>).map((event) => event.type);
/** A save point of the running attempt: a session the next run goes on from. */
async function save(turn: Turn): Promise<void> {
  const ref = await turn.upload("session.jsonl", `{"type":"session","of":"${turn.offer.attemptId}"}\n`, "session");
  await turn.event({ kind: "savepoint", engine: "fixture", session: ref, stateCommits: {}, baseCommits: {}, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 1 } });
}
const stopOpen = async (): Promise<void> => {
  for (const task of (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks) {
    if (!["done", "failed", "stopped"].includes(task.state)) await member.command("task.stop", { workspaceId, taskId: task.id });
  }
};

beforeAll(async () => {
  harness = await createHarness();
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done." });
  workspaceId = (await makeWorkspace(harness, "Steering", { agents: { dev: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": restart }, plays: { two, one } })).workspaceId;
  member = await harness.member(workspaceId, "kim@example.com", "member");
});
afterAll(() => harness.close());

describe("a direction", () => {
  it("is recorded on the goal's board, reaches the running work, which goes on with it in the same round, and keeps what was verified", async () => {
    const taskId = await start("two");
    await driver.step();
    await driver.step();
    expect(step(await goal(taskId), "first").state).toBe("done");
    const running = await claim();
    expect(running.kind).toBe("work");
    expect(await renew(running)).not.toHaveProperty("steer");

    await steer(taskId, { instruction: SAID });
    expect(events(taskId)).toEqual(["task.instructed"]);
    expect((await goal(taskId)).notes.filter((note) => note.direction)).toMatchObject([{ author: "kim", text: SAID, taskId }]);
    // The words themselves, again at every renewal until the attempt ends: the runner gives them to its session once.
    expect(await renew(running)).toMatchObject({ steer: [{ author: "kim", text: SAID }], stop: false });
    expect(await renew(running)).not.toHaveProperty("yield");
    // An engine that cannot take words while it runs ends and goes on with them.
    driver.script({ dev: async (turn) => { await save(turn); return { yield: { reason: "steer" } }; } });
    await driver.finish(running);

    const next = await claim();
    expect(next).toMatchObject({ kind: "work", task: { id: running.task.id, round: running.task.round }, resume: { from: running.attemptId }, context: { directions: [{ author: "kim", text: SAID }] } });
    expect(next.context.notes.map((note) => note.text)).not.toContain(SAID);
    expect(row(next.attemptId).tries).toBe(0);
    // The new run was told: nothing more is asked of it.
    expect(await renew(next)).not.toHaveProperty("steer");
    driver.script({ dev: () => "Done." });
    await driver.finish(next);
    await driver.drain();
    const done = await goal(taskId);
    expect(done.state).toBe("done");
    expect(done.attempts.filter((attempt) => attempt.taskId === step(done, "first").id && attempt.kind === "work")).toHaveLength(1);
  });

  it("a run that ends without having read it is followed by one that has it, and only that one's result is taken", async () => {
    const taskId = await start("one");
    const running = await claim();
    await steer(taskId, { instruction: SAID });
    await driver.finish(running);
    expect(step(await goal(taskId), "work")).toMatchObject({ state: "ready" });
    const next = await claim();
    expect(next).toMatchObject({ kind: "work", context: { directions: [{ text: SAID }] } });
    driver.script({ dev: () => "Followed the direction." });
    await driver.finish(next);
    await driver.drain();
    expect(await goal(taskId)).toMatchObject({ state: "done", result: "Followed the direction." });
    driver.script({ dev: () => "Done." });
  });

  it("a run that took it while it ran keeps its result", async () => {
    const taskId = await start("one");
    const running = await claim();
    await steer(taskId, { instruction: SAID });
    const heard = await given(running);
    driver.script({ dev: () => ({ result: "Followed it as I worked.", heard }) });
    await driver.finish(running);
    await driver.drain();
    expect(await goal(taskId)).toMatchObject({ state: "done", result: "Followed it as I worked." });
    expect((await goal(taskId)).attempts.filter((attempt) => attempt.kind === "work")).toHaveLength(1);
    driver.script({ dev: () => "Done." });
  });

  it("an attempt offered but not yet acknowledged hears it when it is", async () => {
    const taskId = await start("one");
    const offer = (await driver.claim()) as JobOffer;
    await steer(taskId, { instruction: SAID });
    expect(await driver.ack(offer) satisfies AckResponse).toMatchObject({ steer: [{ text: SAID }] });
    await stopOpen();
  });

  it("never ends the run of an approved call", async () => {
    const taskId = await start("one");
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }); return { yield: { reason: "approval" } }; } });
    await driver.step();
    const approval = (await goal(taskId)).approvals[0]!;
    await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest, reason: "" });
    const act = await claim();
    expect(act.kind).toBe("act");
    await steer(taskId, { instruction: SAID });
    await steer(taskId, { paused: true });
    expect(await renew(act)).not.toHaveProperty("yield");
    expect(await renew(act)).not.toHaveProperty("steer");
    await stopOpen();
    driver.script({ dev: () => "Done." });
  });

  it("is given to a goal that has not ended, by a member or a token, never to a sub-task", async () => {
    const taskId = await start("two");
    const sub = step(await goal(taskId), "first").id;
    await expect(steer(sub, { instruction: SAID })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(steer(taskId, { instruction: " " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(steer(taskId, { instruction: "x".repeat(4001) })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const viewer = await harness.member(workspaceId, "vera@example.com", "viewer");
    await expect(viewer.command("task.steer", { workspaceId, taskId, instruction: SAID })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await member.command("task.stop", { workspaceId, taskId });
    await expect(steer(taskId, { instruction: SAID })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(events(taskId)).toEqual([]);
  });
});

describe("a pause", () => {
  it("ends the running work where it stands, holds it while the goal is paused, and lets it go on from there without using a try", async () => {
    const taskId = await start("one");
    const running = await claim();
    await steer(taskId, { paused: true });
    expect(await renew(running)).toMatchObject({ yield: "pause" });
    const paused = await goal(taskId);
    expect(paused).toMatchObject({ paused: true, steer: { paused: true } });
    expect(step(paused, "work").paused).toBe(true);
    expect((await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 1 })).tasks[0]?.paused).toBe(true);
    driver.script({ dev: async (turn) => { await save(turn); return { yield: { reason: "pause" } }; } });
    await driver.finish(running);
    expect(row(running.attemptId).state).toBe("held");
    expect(await driver.claim()).toBeNull();
    expect((await goal(taskId)).queued?.wait).toEqual({ kind: "paused-task" });

    await steer(taskId, { paused: false });
    const next = await claim();
    expect(next).toMatchObject({ kind: "work", resume: { from: running.attemptId } });
    expect(row(next.attemptId).tries).toBe(0);
    expect((await goal(taskId)).paused).toBe(false);
    driver.script({ dev: () => "Done." });
    await driver.finish(next);
    await driver.drain();
    // A goal that ended is not paused, whatever it was told.
    expect(await goal(taskId)).toMatchObject({ state: "done", paused: false });
  });

  it("taken back before the work heard of it, asks nothing; run past, its result stands", async () => {
    const taskId = await start("one");
    const running = await claim();
    await steer(taskId, { paused: true });
    await steer(taskId, { paused: false });
    expect(await renew(running)).not.toHaveProperty("yield");
    await steer(taskId, { paused: true });
    await driver.finish(running);
    expect(step(await goal(taskId), "work").state).not.toBe("ready");
    await steer(taskId, { paused: false }).catch(() => undefined);
    await driver.drain();
    expect((await goal(taskId)).state).toBe("done");
  });

  it("does not stand over a direction: the work that runs past both is run again", async () => {
    const taskId = await start("one");
    const running = await claim();
    await steer(taskId, { instruction: SAID });
    await steer(taskId, { paused: true });
    expect(await renew(running)).toMatchObject({ yield: "pause" });
    await steer(taskId, { paused: false });
    expect(await renew(running)).toMatchObject({ steer: [{ text: SAID }] });
    await driver.finish(running);
    expect(step(await goal(taskId), "work")).toMatchObject({ state: "ready" });
    await stopOpen();
  });
});

describe("a note that is Brain's own", () => {
  it("is never given as a person's direction, however its author is written, and no person writes under its name", async () => {
    const taskId = await start("one");
    harness.governor.gov.db.prepare("INSERT INTO notes(workspace_id, root_id, author, attempt_id, text, created_at_ms) VALUES (?,?,'brain',NULL,'Skipped a step.',0)").run(workspaceId, taskId);
    expect((await goal(taskId)).notes.filter((note) => note.direction)).toEqual([]);
    expect([directionAuthor("brain"), directionAuthor(" BRAIN "), directionAuthor("Brian")]).toEqual(["brain (person)", " BRAIN  (person)", "Brian"]);
    await stopOpen();
  });
});
