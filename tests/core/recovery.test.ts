import type { JobOffer, JsonValue } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, fail, step, testClock } from "./work";

/**
 * What Brain does by itself so that nobody has to retry or work around (docs/model.md, "How work runs" and "When a task fails"): a plan that cannot work is made
 * again, a reviewer that says the same thing twice stops the rounds, a failure of the infrastructure is tried again for hours, and a heal task ends when its task is done.
 */
const clock = testClock();
const inventory = 'description = "Lists what exists."\neffect = "read"\n';
const agents = { hands: { native: "all" as const }, planner: {}, analyst: {}, lister: { tools: ["inventory.list"] }, dev: {}, "workspace-healer": { tools: ["task.ask"] } };
const play = 'title = "Job"\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "Do the job."\nmax_rounds = 3\n';
const chain = 'title = "Chain"\n[[step]]\nid = "make"\nagent = "hands"\ngoal = "Make it."\nmax_rounds = 3\n[[step]]\nid = "use"\nagent = "hands"\ngoal = "Use it."\nafter = ["make"]\n';
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;

const plan = (agent: string, needs: string[] = ["inventory.list"]): JsonValue => ({ summary: "One task.", tasks: [{ title: "List it", goal: "List what exists and report it.", agent, after: [], needs }] });

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Recovery", { agents, tools: { "inventory.list": inventory, "nothing.stale": inventory }, plays: { job: play, chain },
    brain: '[[project]]\nname = "shop"\nrepo = "https://git.example/shop.git"\n' }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("a plan", () => {
  it("that gives a goal naming a tool to an agent without it goes to the agent that has it, and the plan says so", async () => {
    const plans: number[] = [];
    driver.script({ planner: () => { plans.push(1); return { output: plan("analyst") }; }, lister: () => "Listed." });
    const { taskId } = await member.command("task.create", { workspaceId, goal: "Use inventory.list to see what exists" });
    await driver.drain();
    expect(plans).toHaveLength(1);
    const goal = await getTask(member, workspaceId, taskId);
    expect(goal.state).toBe("needs_you");
    expect(goal.needs).toMatchObject({ kind: "confirm-plan" });
    expect(goal.subtasks.map((subtask) => subtask.agent)).toEqual(["lister"]);
    expect(goal.notes.map((note) => note.text).join("\n")).toContain('"List it" goes to lister instead of analyst');
  });

  it("whose task needs a tool no agent has is made again with the reason, and after two more tries fails the goal with the last one", async () => {
    const findingsSeen: string[][] = [];
    driver.script({ planner: ({ offer }) => { findingsSeen.push([...offer.task.findings]); return { output: plan("analyst", ["inventory.list", "nothing.stale"]) }; }, "workspace-healer": () => "no configuration cause" });
    const { taskId } = await member.command("task.create", { workspaceId, goal: "Use inventory.list again" });
    await driver.drain();
    expect(findingsSeen[1]?.[0]).toContain("no one agent has all");
    const goal = await getTask(member, workspaceId, taskId);
    expect([goal.state, goal.result]).toEqual(["failed", expect.stringContaining("The plan could not be used: Task 1 of the plan gives a goal that needs")]);
    expect(goal.attempts.filter((attempt) => attempt.kind === "plan")).toHaveLength(3);
  });
});

describe("a report", () => {
  it("that says it saved a file that was not kept goes back without a reviewer, and passes once the file is kept", async () => {
    let checks = 0;
    let tries = 0;
    driver.script({
      dev: () => { tries += 1; return tries === 1 ? "Saved the report to /work/report.md." : { result: "Saved the report to /out/report.md.", files: { "report.md": "# Report\n" } }; },
      checker: () => { checks += 1; return pass(); },
    });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    const done = step(await getTask(member, workspaceId, goal.id), "do");
    expect(done.state).toBe("done");
    expect(tries).toBe(2);
    expect(checks).toBe(1);
  });

  it("of an agent that cannot write files, which says it saved /out/<name>, is kept by Brain as that file", async () => {
    driver.script({ dev: () => "# Report\nSaved to /out/report.md.", checker: () => pass() });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    expect(step(await getTask(member, workspaceId, goal.id), "do")).toMatchObject({ state: "done", round: 1 });
  });

  it("of a change saved in a project's folder, by its name, goes to the reviewer", async () => {
    let checks = 0;
    driver.script({ dev: () => "Wrote the fix to /work/shop/src/login.ts.", checker: () => { checks += 1; return pass(); } });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    expect(step(await getTask(member, workspaceId, goal.id), "do")).toMatchObject({ state: "done", round: 1 });
    expect(checks).toBe(1);
  });

  it("that starts with BLOCKED goes back with the reason and is never reviewed", async () => {
    let checks = 0;
    driver.script({ dev: () => "BLOCKED: I have no tool to write a file.", checker: () => { checks += 1; return pass(); } });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    expect(step(await getTask(member, workspaceId, goal.id), "do")).toMatchObject({ state: "needs_you", round: 2, needs: { kind: "check", repeated: true, findings: expect.stringContaining("I have no tool to write a file") } });
    expect(checks).toBe(0);
  });
});

describe("the files work kept", () => {
  it("of a task a change of the plan dropped are handed to nobody", async () => {
    let use: JobOffer | undefined;
    driver.script({ hands: ({ offer }) => { if (offer.task.goal === "Make it.") return { result: "Made.", files: { "a.csv": "1" } }; use = offer; return "Used."; }, checker: () => pass() });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "chain" })).taskId);
    while (step(await getTask(member, workspaceId, goal.id), "make").state !== "done") await driver.step();
    harness.governor.gov.db.prepare("UPDATE tasks SET result='skipped' WHERE id=?").run(step(goal, "make").id);
    await driver.drain();
    expect(use?.context.results).toMatchObject([{ result: "skipped" }]);
    expect(use?.context.results[0]?.files).toBeUndefined();
  });

  it("are given back to the next round, and to the task that waits for it", async () => {
    let makes = 0;
    const offers: JobOffer[] = [];
    driver.script({
      hands: ({ offer }) => {
        offers.push(offer);
        if (offer.task.goal !== "Make it.") return "Used.";
        makes += 1;
        return { result: "Made.", files: makes === 1 ? { "data/a.csv": "1", "old.md": "x" } : { "data/a.csv": "2" } };
      },
      checker: ({ offer }) => (offer.task.goal === "Make it." && offer.task.round === 1 ? fail("The second row of the table is wrong.") : pass()),
    });
    await member.command("task.create", { workspaceId, play: "chain" });
    await driver.drain();
    const [first, second, use] = offers;
    expect(first?.kept).toBeUndefined();
    expect(second?.kept?.map((file) => file.name)).toEqual(["data/a.csv", "old.md"]);
    // The task that waits is given what was accepted, not what the round before kept, and its runner may read it.
    expect(use?.context.results).toMatchObject([{ files: [{ name: "data/a.csv", bytes: 1 }] }]);
    expect(use?.kept).toBeUndefined();
    const payload = harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM attempts WHERE id=?").get(use!.attemptId) as { payload: string };
    expect((JSON.parse(payload.payload) as { offered: string[] }).offered).toContain(use!.context.results[0]!.files![0]!.digest);
  });
});

describe("a reviewer", () => {
  it("that says the same thing again stops the rounds, and the person is told why", async () => {
    const wanted = "The report claims six platform calls were made but none appears in the recorded tool calls; invoke each platform tool and show the real output.";
    driver.script({ dev: () => "Done, with a table.", reviewer: () => fail(wanted), checker: () => fail(`${wanted} Also fix the table.`) });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    const done = step(await getTask(member, workspaceId, goal.id), "do");
    // Round 1 failed, round 2 said the same: no round 3 although the step allows three.
    expect(done).toMatchObject({ state: "needs_you", round: 2, needs: { kind: "check", repeated: true } });
  });
});

describe("a failure of the infrastructure", () => {
  it("is tried again with a growing wait for about six hours instead of failing the task", async () => {
    let tries = 0;
    driver.script({ dev: () => { tries += 1; return tries < 8 ? { outcome: "failed" as const, result: "", failure: { reason: "engine" as const, detail: "model endpoint: Connection error.", infrastructure: true } } : "Done at last."; }, checker: () => pass() });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    for (let i = 0; i < 12 && tries < 8; i += 1) { await driver.drain(); clock.advance(3_700_000); await harness.governor.gov.registry; }
    await driver.drain();
    const finished = step(await getTask(member, workspaceId, goal.id), "do");
    expect([tries, finished.state]).toEqual([8, "done"]);
  });
});

describe("a heal task", () => {
  it("ends by itself when the task it heals is done", async () => {
    let healed = false;
    driver.script({
      dev: () => (healed ? "Fine now." : { outcome: "failed" as const, result: "", failure: { reason: "limit" as const, detail: "Out of turns", infrastructure: false } }),
      "workspace-healer": async (turn) => { await turn.brain("task.ask", { question: "Is it the log?" }); return "I asked and wait."; },
    });
    const goal = await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "job" })).taskId);
    await driver.drain();
    const failed = step(await getTask(member, workspaceId, goal.id), "do");
    expect(failed.state).toBe("failed");
    const before = (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 })).tasks.find((task) => task.heals?.id === failed.id);
    expect(before?.state).not.toBe("stopped");
    healed = true;
    await member.command("task.retry", { workspaceId, taskId: failed.id });
    await driver.drain();
    expect(step(await getTask(member, workspaceId, goal.id), "do").state).toBe("done");
    const after = (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 })).tasks.find((task) => task.heals?.id === failed.id);
    expect(after?.state).toBe("stopped");
  });
});
