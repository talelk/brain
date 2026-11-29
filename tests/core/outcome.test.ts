import type { JobOffer, JsonValue } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/** The outcome of a goal (docs/model.md, "What done means"): who says it, who reads it, and the check of the whole goal against it. */
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
let planOnly: string;

const play = `title = "Diagnose"
[inputs.system]
type = "string"
required = true
[outcome]
acceptance = ["The slow transactions of {{system}} are named", "A baseline is measured"]
constraints = ["Read only access to {{system}}"]
deliverables = ["/out/diagnosis.md"]
[[step]]
id = "look"
agent = "analyst"
goal = "Look at {{system}}."
`;
const agents = { planner: {}, analyst: { native: "all" as const } };

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Outcomes", { agents, plays: { diagnose: play, plain: 'title = "Plain"\n[[step]]\nid = "do"\nagent = "analyst"\ngoal = "Do it."\n', capped: 'title = "Capped"\n[budget]\ngoal_tokens = 20000\n[outcome]\nacceptance = ["It is named"]\n[[step]]\nid = "do"\nagent = "analyst"\ngoal = "Do it."\n' } }));
  ({ workspaceId: planOnly } = await makeWorkspace(harness, "Unplanned", { packs: [], agents: { analyst: {}, checker: {} }, plays: { diagnose: play } }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness);
});
afterAll(() => harness.close());

const report: Reply = { result: "Wrote the diagnosis.", files: { "diagnosis.md": "# Diagnosis" } };
const answer = (statuses: Readonly<Record<string, "met" | "unmet" | "unknown" | "na">>, passed = true, findings = "judged"): Reply =>
  ({ output: { pass: passed, score: 0.9, findings, criteria: Object.entries(statuses).map(([id, status]) => ({ id, status, evidence: `evidence for ${id}` })), uncertainty: ["The sample is small"] } as unknown as JsonValue });
/** A checker that passes each task, and answers a check of the goal with these. */
const checker = (...goal: Reply[]) => { let at = 0; return (turn: Turn): Reply => (turn.offer.task.goalCheck ? (goal[Math.min(at++, goal.length - 1)] as Reply) : pass()); };
const planned = (title: string): Reply => ({ output: { summary: "plan", tasks: [{ title, goal: `${title} it.`, agent: "analyst", after: [] }] } });
const start = async (name = "diagnose"): Promise<string> => (await member.command("task.create", { workspaceId, play: name, inputs: name === "diagnose" ? { system: "Sage" } : {} })).taskId;
const task = (taskId: string) => getTask(member, workspaceId, taskId);
const stop = (taskId: string) => member.command("task.stop", { workspaceId, taskId }).catch(() => undefined);
const shape = (offers: readonly JobOffer[]): string[] => offers.map((offer) => (offer.task.goalCheck ? "goal-check" : offer.task.followUp ? "follow-up" : offer.kind));

describe("who says what done means", () => {
  it("a Play's [outcome], its inputs filled in, and every attempt is given it", async () => {
    driver.script({ analyst: () => report, checker: checker(answer({ c1: "met", c2: "na" })) });
    const taskId = await start();
    expect((await task(taskId)).outcome).toMatchObject({
      acceptance: [{ id: "c1", text: "The slow transactions of Sage are named", state: "unchecked" }, { id: "c2", text: "A baseline is measured", state: "unchecked" }],
      constraints: ["Read only access to Sage"], deliverables: [{ path: "diagnosis.md", file: null }], waived: false,
    });
    const offers = await driver.drain();
    expect(shape(offers)).toEqual(["work", "check", "goal-check"]);
    for (const offer of offers) expect(offer.context.outcome?.constraints).toEqual(["Read only access to Sage"]);
    const goalCheck = offers[2] as JobOffer;
    expect(goalCheck).toMatchObject({ agent: { name: "checker" }, context: { verification: [{ kind: "file", name: "diagnosis.md", pass: true }] } });
    expect(goalCheck.context.review?.map((entry) => [entry.agent, entry.files.map((file) => file.name)])).toEqual([["analyst", ["diagnosis.md"]]]);
    const done = await task(taskId);
    expect(done).toMatchObject({ state: "done", result: "Wrote the diagnosis." });
    expect(done.waived).toBeUndefined();
    expect(done.outcome).toMatchObject({ acceptance: [{ state: "met", evidence: "evidence for c1" }, { state: "na" }], deliverables: [{ path: "diagnosis.md", file: { name: "diagnosis.md" } }], uncertainty: ["The sample is small"] });
    expect(done.checks.filter((check) => check.taskId === taskId).map((check) => [check.by.id, check.pass])).toEqual([["checker", true]]);
  });

  it("the planner, where nobody else said; a person's words stand over the planner's", async () => {
    const outcome = { acceptance: ["Login works"], constraints: ["No downtime"], deliverables: [] };
    driver.script({ planner: () => ({ output: { summary: "s", outcome, tasks: [{ title: "Fix", goal: "Fix it.", agent: "analyst", after: [] }] } }), analyst: () => "Fixed.", checker: checker(answer({ c1: "met" })) });
    const { taskId } = await member.command("task.create", { workspaceId, goal: "Fix the login" });
    await driver.drain();
    expect((await task(taskId)).outcome?.acceptance).toMatchObject([{ id: "c1", text: "Login works", state: "unchecked" }]);
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "confirm-plan" } });
    await stop(taskId);

    const mine = await member.command("task.create", { workspaceId, goal: "Fix the login", outcome: { acceptance: ["My own criterion"] } });
    const [plan] = await driver.drain();
    expect(plan?.context.outcome?.acceptance).toEqual([{ id: "c1", text: "My own criterion" }]);
    expect((await task(mine.taskId)).outcome?.acceptance.map((criterion) => criterion.text)).toEqual(["My own criterion"]);
    await stop(mine.taskId);
  });

  it("refuses a plan with more than twelve criteria, and a person's too", async () => {
    const many = Array.from({ length: 13 }, (_, at) => `criterion ${at}`);
    let plans = 0;
    driver.script({ planner: () => ({ output: { summary: "s", ...((plans += 1) === 1 ? { outcome: { acceptance: many } } : {}), tasks: [{ title: "Fix", goal: "Fix it.", agent: "analyst", after: [] }] } }) });
    const { taskId } = await member.command("task.create", { workspaceId, goal: "Fix everything" });
    const offers = await driver.drain();
    expect(offers).toHaveLength(2);
    expect(offers[1]?.task.findings.join()).toContain("at most 12 criteria");
    expect((await task(taskId)).outcome).toBeNull();
    await expect(member.command("task.create", { workspaceId, goal: "Fix", outcome: { acceptance: many } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await stop(taskId);
  });

  it("a person changes it while the goal has not ended, and takes it away", async () => {
    const taskId = await start("plain");
    await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: { acceptance: ["One", "One", "Two"], deliverables: ["./out/a.csv"] } }] });
    expect((await task(taskId)).outcome).toMatchObject({ acceptance: [{ id: "c1", text: "One" }, { id: "c2", text: "Two" }], deliverables: [{ path: "a.csv" }] });
    const sub = step(await task(taskId), "do");
    await expect(member.command("task.edit", { workspaceId, taskId: sub.id, changes: [{ op: "outcome", outcome: { acceptance: ["x"] } }] })).rejects.toMatchObject({ code: "CONFLICT" });
    await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: {} }] });
    expect((await task(taskId)).outcome).toBeNull();
    driver.script({ analyst: () => "Done.", checker: checker() });
    expect(shape(await driver.drain())).toEqual(["work", "check"]);
    expect((await task(taskId)).state).toBe("done");
    await expect(member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: { acceptance: ["x"] } }] })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("with constraints alone there is nothing more to check", async () => {
    driver.script({ analyst: () => "Done.", checker: checker() });
    const { taskId } = await member.command("task.create", { workspaceId, play: "plain", outcome: { constraints: ["No restart"] } });
    expect(shape(await driver.drain())).toEqual(["work", "check"]);
    expect((await task(taskId)).state).toBe("done");
  });
});

describe("the check of a whole goal", () => {
  it("finds a deliverable missing by itself, has the planner add tasks that start from what was done, and checks again", async () => {
    let tries = 0;
    driver.script({ analyst: () => ((tries += 1) === 1 ? "Looked, kept nothing." : report), planner: () => planned("Write"), checker: checker(answer({ c1: "met", c2: "met" })) });
    const taskId = await start();
    const first = await driver.drain();
    // No model was asked about the missing file: code saw it, and the planner was told.
    expect(shape(first)).toEqual(["work", "check", "follow-up"]);
    expect(first[2]?.task.findings.join()).toContain("the file diagnosis.md was not kept");
    expect(first[2]?.context.results.map((result) => result.title)).toEqual(["look"]);
    const waiting = await task(taskId);
    expect(waiting).toMatchObject({ state: "needs_you", needs: { kind: "confirm-plan" }, round: 2 });
    await member.command("task.confirm", { workspaceId, taskId });
    const second = await driver.drain();
    expect(shape(second)).toEqual(["work", "check", "goal-check"]);
    expect(second[0]?.context.results.map((result) => result.title)).toEqual(["look"]);
    const done = await task(taskId);
    expect(done.state).toBe("done");
    expect(done.subtasks.map((sub) => [sub.title, sub.waitsFor.length])).toEqual([["look", 0], ["Write", 1]]);
    expect(done.checks.filter((check) => check.taskId === taskId).map((check) => [check.by.id, check.pass])).toEqual([["brain", false], ["checker", true]]);
  });

  it("fails a pass with an unmet criterion, and a person may accept the goal once its rounds are used up, which is recorded as waived", async () => {
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content.replace("[[model]]", '[limits]\nconfirm_plans = "auto"\n[[model]]') }] });
    let found = 0;
    driver.script({ analyst: () => report, planner: () => planned(`Measure ${(found += 1)}`), checker: checker(answer({ c1: "met", c2: "unmet" }, true, "first look"), answer({ c1: "met", c2: "unknown" }, false, "second finds no baseline either, nothing measured at all"), answer({ c1: "met", c2: "unmet" }, false, "third: still the same gap in another way")) });
    const taskId = await start();
    const offers = await driver.drain();
    expect(shape(offers)).toEqual(["work", "check", "goal-check", "follow-up", "work", "check", "goal-check", "follow-up", "work", "check", "goal-check"]);
    expect(offers[3]?.task.findings.join()).toContain("Not met: A baseline is measured");
    const stuck = await task(taskId);
    expect(stuck).toMatchObject({ state: "needs_you", needs: { kind: "check" }, round: 3 });
    expect(stuck.checks.filter((check) => check.taskId === taskId).map((check) => check.pass)).toEqual([false, false, false]);
    expect(stuck.outcome?.acceptance.map((criterion) => criterion.state)).toEqual(["met", "unmet"]);

    await member.command("task.check", { workspaceId, taskId, pass: true, findings: "Good enough for today." });
    const done = await task(taskId);
    expect(done.state).toBe("done");
    expect(done.outcome).toMatchObject({ waived: true, acceptance: [{ state: "met" }, { state: "waived" }] });
    // Done, not verified: the record says so on the goal's page and wherever goals are listed.
    expect(done.waived).toBe(true);
    expect((await member.query("tasks.list", { workspaceId, rootsOnly: true })).tasks.find((one) => one.id === taskId)).toMatchObject({ state: "done", waived: true });
    expect((await member.query("overview", { workspaceId })).goals.find((one) => one.taskId === taskId)).toMatchObject({ state: "done", waived: true });
    const events = await harness.admin.query("task.get", { workspaceId, taskId });
    expect(events.checks.at(-1)).toMatchObject({ by: { kind: "person" }, pass: true });
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true });
  });

  it("asks a person at once when it finds the same thing again; sent back, it plans for their findings", async () => {
    let plans = 0;
    driver.script({ analyst: () => report, planner: () => planned(`Again ${(plans += 1)}`), checker: checker(answer({ c1: "met", c2: "unmet" }, false, "no baseline was measured for any of the slow transactions")) });
    const taskId = await start();
    expect(shape(await driver.drain())).toEqual(["work", "check", "goal-check", "follow-up", "work", "check", "goal-check"]);
    expect(await task(taskId)).toMatchObject({ needs: { kind: "check", repeated: true } });
    await member.command("task.check", { workspaceId, taskId, pass: false, findings: "Measure with the production trace." });
    const more = await driver.step();
    expect(more).toMatchObject({ kind: "plan", task: { followUp: true } });
    expect(more?.task.findings.join()).toContain("Measure with the production trace.");
    await stop(taskId);
  });

  it("checks again when what done means is changed while a person is asked", async () => {
    driver.script({ analyst: () => report, planner: () => ({ outcome: "failed", result: "", failure: { reason: "engine", detail: "no plan", infrastructure: false } }), checker: checker(answer({ c1: "met", c2: "unmet" }, false), answer({ c1: "met" })) });
    const taskId = await start();
    await driver.drain();
    // The planner could add nothing: the goal is never failed for that, a person looks.
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "check", findings: expect.stringContaining("No task was added") as string } });
    await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: { acceptance: ["The slow transactions of Sage are named"] } }] });
    const offers = await driver.drain();
    expect(shape(offers)).toEqual(["goal-check"]);
    expect(offers[0]?.context.outcome?.acceptance).toHaveLength(1);
    expect(await task(taskId)).toMatchObject({ state: "done", outcome: { waived: false, acceptance: [{ state: "met" }] } });
  });

  it("records what a person waives also where the round after the failed check planned nothing", async () => {
    driver.script({ analyst: () => report, planner: () => ({ outcome: "failed", result: "", failure: { reason: "engine", detail: "no plan", infrastructure: false } }), checker: checker(answer({ c1: "met", c2: "unmet" }, false)) });
    const taskId = await start();
    await driver.drain();
    expect(await task(taskId)).toMatchObject({ round: 2, needs: { kind: "check" } });
    await member.command("task.check", { workspaceId, taskId, pass: true });
    expect(await task(taskId)).toMatchObject({ state: "done", waived: true, outcome: { waived: true, acceptance: [{ state: "met" }, { state: "waived" }] } });
  });

  it("is waived when a person accepts a goal whose check never gave an answer", async () => {
    driver.script({ analyst: () => report, checker: checker({ result: "I could not tell." }) });
    const taskId = await start();
    await driver.drain();
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "check", findings: expect.stringContaining("could not be read") as string } });
    await member.command("task.check", { workspaceId, taskId, pass: true });
    const done = await task(taskId);
    expect(done).toMatchObject({ state: "done", waived: true, outcome: { waived: true, acceptance: [{ state: "waived" }, { state: "waived" }] } });
    expect(done.proof?.summary).toMatchObject({ verified: false, waived: true, criteria: { met: 0, total: 2 } });
  });

  it("goes on when what done means is changed while its check is held at a checkpoint", async () => {
    driver.script({ analyst: () => report, checker: (turn) => (turn.offer.task.goalCheck ? answer({ c1: "met" }) : { ...(pass() as { output: JsonValue }), usage: { inputTokens: 30_000 } }) });
    const taskId = await start("capped");
    await driver.drain();
    expect(await task(taskId)).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget" } });
    await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: { acceptance: ["The cause is named"] } }] });
    await member.command("task.checkpoint", { workspaceId, taskId, raise: { tokens: 100_000 } });
    expect(shape(await driver.drain())).toEqual(["goal-check"]);
    expect(await task(taskId)).toMatchObject({ state: "done", outcome: { acceptance: [{ text: "The cause is named", state: "met" }] } });
  });

  it("is stopped and made again when what done means changes while it runs", async () => {
    driver.script({ analyst: () => report, checker: checker(answer({ c1: "met" })) });
    const taskId = await start();
    await driver.step();
    await driver.step();
    const old = (await driver.claim()) as JobOffer;
    expect(old.task.goalCheck).toBe(true);
    await driver.ack(old);
    await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "outcome", outcome: { acceptance: ["The cause is named"] } }] });
    expect((await driver.heartbeat([old.attemptId])).stop).toEqual([old.attemptId]);
    await expect(driver.complete(old, answer({ c1: "met", c2: "met" }))).resolves.toMatchObject({ ok: false });
    const [again] = await driver.drain();
    expect(again?.context.outcome?.acceptance).toEqual([{ id: "c1", text: "The cause is named" }]);
    expect(await task(taskId)).toMatchObject({ state: "done", outcome: { acceptance: [{ text: "The cause is named", state: "met" }] } });
  });

  it("with deliverables alone is Brain's check and calls no model", async () => {
    driver.script({ analyst: () => report, checker: checker() });
    const { taskId } = await member.command("task.create", { workspaceId, play: "plain", outcome: { deliverables: ["diagnosis.md"] } });
    expect(shape(await driver.drain())).toEqual(["work", "check"]);
    const done = await task(taskId);
    expect(done.state).toBe("done");
    expect(done.checks.filter((check) => check.taskId === taskId)).toMatchObject([{ by: { id: "brain" }, pass: true, verification: [{ kind: "file", name: "diagnosis.md", pass: true }] }]);
  });

  it("is a person's where no agent can check it, and fails nothing where no planner can add to it", async () => {
    await harness.admin.command("file.write", { workspaceId: planOnly, files: [{ path: "agents/checker/agent.toml", content: 'description = "c"\nengine = ["fixture"]\n' }] }).catch(() => undefined);
    const taskId = (await harness.admin.command("task.create", { workspaceId: planOnly, play: "diagnose", inputs: { system: "Sage" } })).taskId;
    driver.script({ analyst: () => "Nothing kept.", checker: checker() });
    await driver.drain();
    expect(await getTask(harness.admin, planOnly, taskId)).toMatchObject({ state: "needs_you", needs: { kind: "check", findings: expect.stringContaining("no planner") as string } });
    await expect(harness.admin.command("task.check", { workspaceId: planOnly, taskId, pass: false, findings: "More." })).rejects.toMatchObject({ code: "CONFLICT" });
    await harness.admin.command("task.check", { workspaceId: planOnly, taskId, pass: true });
    expect(await getTask(harness.admin, planOnly, taskId)).toMatchObject({ state: "done", outcome: { waived: true } });
  });
});
