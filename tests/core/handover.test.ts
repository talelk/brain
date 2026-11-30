import type { JobOffer, LeaseResponse, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/**
 * Handing work to another agent (docs/model.md): the new agent goes on from the work the task left, in the same round, with its own tools and
 * limits and never in the earlier agent's session; what the goal used stays; an agent lacking what the task needs is refused in words; and
 * `task.get` carries the whole state of the goal.
 */
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';
const play = 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Fix the cart."\n';

let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;

const goal = (taskId: string, view: "summary" | "full" = "full"): Promise<Task> => member.query("task.get", { workspaceId, taskId, view });
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
const renew = async (offer: JobOffer): Promise<LeaseResponse> => (await (await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/renew`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence }) })).json()) as LeaseResponse;
const hand = (goalId: string, taskId: string, agent: string) => member.command("task.edit", { workspaceId, taskId: goalId, changes: [{ op: "change", id: taskId, agent }] });
const start = async (): Promise<{ goalId: string; taskId: string }> => {
  const { taskId } = await member.command("task.create", { workspaceId, play: "one" });
  return { goalId: taskId, taskId: step(await getTask(member, workspaceId, taskId), "work").id };
};
async function save(turn: Turn): Promise<void> {
  const ref = await turn.upload("session.jsonl", `{"type":"session","of":"${turn.offer.attemptId}"}\n`, "session");
  await turn.event({ kind: "savepoint", engine: "fixture", session: ref, stateCommits: {}, baseCommits: {}, usage: { inputTokens: 900, outputTokens: 100, cachedInputTokens: 0, microUsd: 0, turns: 3 } });
}
const stopOpen = async (): Promise<void> => {
  for (const task of (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks) {
    if (!["done", "failed", "stopped"].includes(task.state)) await member.command("task.stop", { workspaceId, taskId: task.id });
  }
  while (await driver.step()) { /* what stopping left */ }
};

beforeAll(async () => {
  harness = await createHarness();
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done.", reader: () => "Done.", second: () => "Done." });
  workspaceId = (await makeWorkspace(harness, "Handing over", {
    agents: { dev: { tools: ["deploy.restart", "task.ask"] }, second: { tools: ["deploy.restart"] }, reader: {}, distiller: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": restart }, plays: { one: play },
    brain: '[approvals."deploy.restart"]\ntargets = ["web", "c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13"]\nper_day = 1000\nuntil = "2099-01-01"\n',
  })).workspaceId;
  member = await harness.member(workspaceId, "kim@example.com", "member");
});
afterAll(() => harness.close());

describe("handing a task to another agent", () => {
  it("refuses in words an agent that lacks what the task needs, and a task that cannot be handed over", async () => {
    // Before it changed anything, any agent may take it over.
    const { goalId, taskId } = await start();
    await claim();
    expect((await goal(taskId)).handover?.agents.filter((agent) => agent.lacks.length === 0).map((agent) => agent.name)).toEqual(expect.arrayContaining(["reader", "second"]) as string[]);
    await expect(hand(goalId, taskId, "reader")).resolves.toEqual({});
    await stopOpen();
    const next = await start();
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }, { restarted: true }); await save(turn); return { yield: { reason: "slice" } }; } });
    await driver.step();
    await expect(hand(next.goalId, next.taskId, "reader")).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining('"work" cannot go to reader: it lacks deploy.restart, which the task needs: deploy.restart (agents that have it: dev, second') as string });
    expect((await goal(next.taskId)).handover?.agents.find((agent) => agent.name === "reader")).toEqual({ name: "reader", lacks: ["deploy.restart"] });
    await expect(hand(next.goalId, next.taskId, "dev")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(hand(next.goalId, next.taskId, "nobody")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(member.command("task.edit", { workspaceId, taskId: next.goalId, changes: [{ op: "change", id: next.taskId, agent: "second", goal: "Other." }] })).rejects.toMatchObject({ code: "CONFLICT" });
    driver.script({ dev: () => "Done." });
    await driver.drain();
    expect((await goal(next.goalId)).state).toBe("done");
    await expect(hand(next.goalId, next.taskId, "second")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("asks the running work to end, then the new agent goes on from the save point, the record and its own limits", async () => {
    const { goalId, taskId } = await start();
    const running = await claim();
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }, { restarted: true }); await save(turn); await hand(goalId, taskId, "second"); expect(await renew(turn.offer)).toMatchObject({ yield: "handoff" }); return { yield: { reason: "handoff" }, usage: { inputTokens: 900, outputTokens: 100, turns: 3 } }; } });
    await driver.finish(running);
    const taken = await claim();
    expect(taken).toMatchObject({ kind: "work", agent: { name: "second" }, task: { id: taskId, round: 1 }, resume: { from: running.attemptId, calls: [{ tool: "deploy.restart", state: "succeeded" }] } });
    expect(taken.resume?.session).toBeUndefined();
    expect(taken.resume?.handoff).toContain('The state of a goal in Brain');
    expect(taken.resume?.handoff).toContain("## The work of this task");
    // The new agent's limits are its own, and what the goal used stays the goal's.
    expect(taken.agent.limits).toMatchObject({ turns: 100, tokens: 2_000_000 });
    expect((harness.governor.gov.db.prepare("SELECT tries FROM attempts WHERE id=?").get(taken.attemptId) as { tries: number }).tries).toBe(0);
    driver.script({ second: () => "Finished by second." });
    await driver.finish(taken);
    await driver.drain();
    const done = await goal(goalId);
    expect(done).toMatchObject({ state: "done", usage: { inputTokens: 900, outputTokens: 100 } });
    expect(step(done, "work").agent).toBe("second");
    expect(done.toolCalls.filter((call) => call.tool === "deploy.restart")).toHaveLength(1);
    expect(done.notes.map((note) => note.text)).toContain('kim handed "work" from dev to second. second goes on from the work dev left.');
  });

  it("does not let the new agent make again, unasked, what the earlier one did outside; Brain's own agents are never offered", async () => {
    const { goalId, taskId } = await start();
    const running = await claim();
    expect((await goal(taskId)).handover?.agents.map((agent) => agent.name)).not.toContain("distiller");
    await expect(hand(goalId, taskId, "distiller")).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("Brain's own agents") as string });
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }, { restarted: true }); await save(turn); await hand(goalId, taskId, "second"); return { yield: { reason: "handoff" } }; } });
    await driver.finish(running);
    const answers: unknown[] = [];
    driver.script({ second: async (turn) => { answers.push(await turn.tool("deploy.restart", { container: "web" }, { restarted: true }), await turn.tool("deploy.restart", { container: "web" }, { restarted: true })); return { yield: { reason: "approval" } }; } });
    await driver.step();
    // Answered from the record once, whatever stands; asked again, a person decides.
    expect(answers).toMatchObject([{ state: "rejected" }, { state: "pending" }]);
    expect((await goal(goalId)).toolCalls.filter((call) => call.outcome === "succeeded")).toHaveLength(1);
    driver.script({ dev: () => "Done.", second: () => "Done." });
    await stopOpen();
  });

  it("says how many more calls changed something outside than it lists, and quotes no secret of the workspace", async () => {
    await harness.admin.command("secret.set", { workspaceId, name: "notes", value: "tok-9f8e7d6c5b4a" });
    const { goalId } = await start();
    driver.script({ dev: async (turn) => { for (let at = 0; at < 14; at += 1) await turn.tool("deploy.restart", { container: `c${at}` }, { token: "tok-9f8e7d6c5b4a" }); return "Done with tok-9f8e7d6c5b4a."; } });
    await driver.drain();
    const { handoff } = await goal(goalId);
    expect(handoff).toContain("done outside, not to be done again: and 2 more calls that changed something outside");
    expect(handoff).toContain("result: Done with [secret].");
    expect(handoff).not.toContain("tok-9f8e");
  });

  it("ignores what the earlier agent's run came to, drops its question, and brings a failed task back", async () => {
    const asked = await start();
    driver.script({ dev: async (turn) => { await turn.brain("task.ask", { question: "Which cart?" }); return { yield: { reason: "question" } }; } });
    await driver.step();
    expect(step(await goal(asked.goalId), "work").needs).toMatchObject({ kind: "answer" });
    await hand(asked.goalId, asked.taskId, "second");
    const taken = await claim();
    expect(taken.agent.name).toBe("second");
    // Nothing was saved to go on from: the state of the goal comes with the offer.
    expect(taken.context.handoff).toMatchObject({ from: "dev", text: expect.stringContaining("The state of a goal in Brain") as string });
    expect(taken.context.answers).toEqual([]);
    await driver.finish(taken);
    await driver.drain();

    const failing = await start();
    driver.script({ dev: () => ({ outcome: "failed", failure: { reason: "engine", detail: "It gave up.", infrastructure: false } }), "second": () => "Done." });
    await driver.drain();
    expect(step(await goal(failing.goalId), "work").state).toBe("failed");
    await hand(failing.goalId, failing.taskId, "second");
    await driver.drain();
    expect((await goal(failing.goalId)).state).toBe("done");

    const late = await start();
    const old = await claim();
    await hand(late.goalId, late.taskId, "second");
    driver.script({ dev: () => "I finished before I heard." });
    await driver.finish(old);
    const after = await claim();
    expect(after.agent.name).toBe("second");
    driver.script({ second: () => "The new agent's result." });
    await driver.finish(after);
    await driver.drain();
    expect(step(await goal(late.goalId), "work")).toMatchObject({ state: "done" });
    expect((await goal(late.taskId)).result).toBe("The new agent's result.");
  });

  it("answers the whole state of the goal in the full view only", async () => {
    const { goalId } = await start();
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }, { restarted: true }); return "The cart total is fixed."; } });
    await driver.drain();
    const full = await goal(goalId);
    expect(full.handoff).toContain("## Objective\n| One step");
    expect(full.handoff).toContain("|    result: The cart total is fixed.");
    expect(full.handoff).toContain("done outside, not to be done again: deploy.restart web");
    expect(full.handoff).toMatch(/Used so far: \d+ runs/u);
    expect((await goal(goalId, "summary")).handoff).toBeNull();
    expect((await goal(step(full, "work").id)).handoff).toBeNull();
  });
});
