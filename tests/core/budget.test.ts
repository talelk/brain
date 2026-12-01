import type { JobOffer, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GOAL_SCOPE } from "../../apps/governor/src/tasks/budget";
import { tick } from "../../apps/governor/src/tasks/tick";
import { meterUsage } from "../../apps/governor/src/trust/usage";
import { enrolRunner, modelTokenOf, type Driver, type Reply } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** The limits of a whole goal (docs/model.md, "The limits of a goal"): its planning, work, retries, sub-tasks, checks and healing together. */
const clock = testClock();
const HOUR = 3_600_000;
const play = (id: string, agent: string, extra = ""): string => `title = "${id}"\n${extra}[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n`;
const two = 'title = "two"\n[[step]]\nid = "left"\nagent = "dev"\ngoal = "Left."\n[[step]]\nid = "right"\nagent = "dev"\ngoal = "Right."\n';
const many = 'title = "many"\n[[step]]\nid = "list"\nagent = "dev"\ngoal = "List."\noutputs = { items = { type = "array", required = true } }\n[[step]]\nid = "each"\nagent = "dev"\nafter = ["list"]\nfor_each = "steps.list.result.items"\ngoal = "Do {{item}}."\n';
const model = (priced: boolean): string => `[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "fixture"\n${priced ? "input_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n" : ""}`;

let harness: Harness;
let driver: Driver;
const scripts = { checker: () => pass(), dev: (): string => "Done.", planner: () => ({ output: { summary: "p", tasks: [{ title: "a", goal: "A.", agent: "dev", after: [] }, { title: "b", goal: "B.", agent: "dev", after: [] }] } }), "workspace-healer": () => "Looked.", lead: () => "Done." };

interface Made { readonly id: string; readonly member: Client; start(name?: string): Promise<string>; goal(taskId: string): Promise<Task>; work(taskId: string, stepId?: string): Promise<Task>; brain(limits: string, priced?: boolean): Promise<void> }
let counter = 0;
async function workspace(limits: string, options: { priced?: boolean; agents?: NonNullable<Parameters<typeof makeWorkspace>[2]>["agents"]; tools?: Record<string, string> } = {}): Promise<Made> {
  const name = `Budget ${++counter}`;
  const files = { agents: { dev: {}, planner: {}, "workspace-healer": {}, lead: { tools: ["task.create"] }, ...options.agents }, plays: { one: play("one", "dev"), two, many, lead: play("lead", "lead") }, brain: `[limits]\n${limits}\n${model(options.priced ?? true)}`, ...(options.tools ? { tools: options.tools } : {}) };
  const id = (await makeWorkspace(harness, name, files)).workspaceId;
  const member = await harness.member(id, `m${counter}@example.com`, "member");
  return {
    id, member,
    start: async (name = "one") => (await member.command("task.create", { workspaceId: id, play: name })).taskId,
    goal: (taskId) => getTask(member, id, taskId),
    work: async (taskId, stepId = "work") => getTask(member, id, step(await getTask(member, id, taskId), stepId).id),
    brain: async (next, priced = true) => {
      await harness.admin.command("file.write", { workspaceId: id, files: [{ path: "brain.toml", content: `name = "${name}"\npacks = ["core"]\n[limits]\n${next}\n${model(priced)}` }] });
    },
  };
}
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
/** What the model gateway would have measured of the attempt's calls. */
const meter = (offer: JobOffer, tokens: number, microUsd = 0): void => meterUsage(harness.governor.gov.db, offer.attemptId, "main", { inputTokens: tokens, outputTokens: 0, cachedInputTokens: 0, microUsd });
const finish = async (offer: JobOffer, reply: Reply | string, tokens = 0, microUsd = 0): Promise<void> => { meter(offer, tokens, microUsd); const response = await driver.complete(offer, reply); if (!response.ok) throw new Error(await response.text()); };
const stopAll = (made: Made): Promise<unknown> => harness.admin.command("workspace.stopAll", { workspaceId: made.id });
const limitFailure: Reply = { outcome: "failed", result: "", failure: { reason: "limit", detail: "the allowance is spent", infrastructure: false } };

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, scripts);
});
afterAll(() => harness.close());

describe("a goal's token limit", () => {
  it("gives each attempt a share, holds what runs, and asks a person once it is used up; a retry never resets it", async () => {
    const made = await workspace("goal_tokens = 100000");
    const taskId = await made.start("two");
    const first = await claim();
    const second = await claim();
    // Two attempts waited: each is given half. Nothing is left for a third while they run.
    expect([first.agent.limits.tokens, second.agent.limits.tokens]).toEqual([50_000, 50_000]);
    await finish(first, "Left.", 45_000);
    const check = await driver.claim();
    // 100000 less the 45000 used and the 50000 held leaves less than the floor: the check waits for the attempt that runs.
    expect(check).toBeNull();
    const waits = (await made.member.query("queue", { workspaceId: made.id })).waiting.map((item) => item.wait);
    expect(waits).toMatchObject([{ kind: "goal-budget", limit: "goal.tokens", value: 100_000, used: 45_000 }]);
    await finish(second, "Right.", 40_000);
    // 15000 left: less than the floor of 20000, so the goal is held for a person, whatever waits (here the checks).
    const held = (await made.goal(taskId)).subtasks.filter((task) => task.needs?.kind === "checkpoint");
    expect(held).toHaveLength(1);
    expect(held[0]?.needs).toMatchObject({ reason: "budget", limit: "goal.tokens", value: 100_000, used: 85_000, until: null });
    expect((await made.goal(taskId)).budget).toEqual({ limits: [{ name: "goal.tokens", value: 100_000, used: 85_000 }] });
    expect(await driver.claim()).toBeNull();
    const taskHeld = held[0]!.id;
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: taskHeld })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: taskHeld, raise: { spendUsd: 1 } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: taskHeld, raise: { activeMinutes: 10 } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Too small a raise is refused whole: nothing is recorded.
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: taskHeld, raise: { tokens: 1000 } })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await made.goal(taskId)).budget?.limits[0]?.value).toBe(100_000);
    await made.member.command("task.checkpoint", { workspaceId: made.id, taskId: taskHeld, raise: { tokens: 100_000 } });
    expect((await made.goal(taskId)).budget).toEqual({ limits: [{ name: "goal.tokens", value: 200_000, used: 85_000 }] });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("is held at the gateway per attempt, and an attempt its share ended goes on instead of failing", async () => {
    const made = await workspace("goal_tokens = 60000");
    const taskId = await made.start();
    const offer = await claim();
    expect(offer.agent.limits.tokens).toBe(60_000);
    const token = await modelTokenOf(driver, offer);
    meter(offer, 60_000);
    const refused = await harness.anonymous.fetch("/model/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
    expect(refused.status).toBe(403);
    await driver.complete(offer, limitFailure);
    const work = await made.work(taskId);
    expect(work).toMatchObject({ state: "needs_you", needs: { reason: "budget", limit: "goal.tokens" } });
    expect(work.attempts[0]?.failure?.limit).toEqual({ name: "goal.tokens", value: 60_000, used: 60_000 });
    expect(work.heal).toBeNull();
    // Usage is the goal's: retrying after a stop does not give it back.
    await made.member.command("task.stop", { workspaceId: made.id, taskId });
    await made.member.command("task.retry", { workspaceId: made.id, taskId });
    expect(await driver.claim()).toBeNull();
    expect((await made.work(taskId)).needs).toMatchObject({ reason: "budget" });
    // A limit raised in brain.toml lets the goal go on by itself.
    await made.brain("goal_tokens = 400000");
    tick(harness.governor.gov);
    expect((await made.work(taskId)).state).toBe("running");
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("counts a goal's healing against it", async () => {
    const made = await workspace("goal_tokens = 100000\nconfirm_plans = \"auto\"");
    const taskId = await made.start();
    const offer = await claim();
    await finish(offer, { outcome: "failed", result: "", failure: { reason: "setup", detail: "the project would not build", infrastructure: false } }, 90_000);
    const failed = await made.work(taskId);
    expect(failed.state).toBe("failed");
    expect(failed.heal).not.toBeNull();
    expect(await driver.claim()).toBeNull();
    const heal = await made.goal(failed.heal!.taskId);
    expect(heal).toMatchObject({ state: "needs_you", needs: { reason: "budget", used: 90_000 }, budget: { limits: [{ name: "goal.tokens", used: 90_000 }] } });
    await made.member.command("task.checkpoint", { workspaceId: made.id, taskId: heal.id, raise: { tokens: 100_000 } });
    expect((await claim()).agent.name).toBe("workspace-healer");
    await stopAll(made);
  });

  it("is mandatory where money cannot bound: an agent with no token limit, and a goal that limits money, may call a model with no price", async () => {
    const made = await workspace("goal_spend_usd = 5", { priced: false, agents: { dev: { uncapped: true } } });
    const taskId = await made.start();
    const offer = await claim();
    expect(offer.agent.limits.tokens).toBe(2_000_000);
    expect((await made.goal(taskId)).budget?.limits.map((limit) => [limit.name, limit.value])).toEqual([["goal.spend_usd", 5], ["goal.tokens", 5_000_000]]);
    await stopAll(made);
  });
});

describe("a goal's money limit", () => {
  it("is reserved at the claim, so attempts claimed together cannot pass it, and only an admin raises it", async () => {
    const made = await workspace("goal_spend_usd = 0.1");
    const taskId = await made.start("two");
    const first = await claim();
    const second = await claim();
    expect([first.agent.limits.spendMicroUsd, second.agent.limits.spendMicroUsd]).toEqual([50_000, 50_000]);
    await finish(first, "Left.", 100, 50_000);
    await finish(second, "Right.", 100, 50_000);
    expect(await driver.claim()).toBeNull();
    const held = (await made.goal(taskId)).subtasks.find((task) => task.needs?.kind === "checkpoint")!;
    expect(held.needs).toMatchObject({ limit: "goal.spend_usd", value: 0.1, used: 0.1 });
    await harness.admin.command("task.checkpoint", { workspaceId: made.id, taskId: held.id, raise: { spendUsd: 1 } });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("holds a whole share of the day for each attempt of an agent with no spend limit, when the day does not divide by what waits", async () => {
    // 20 dollars over 11 attempts that wait is not a whole number of millionths, and a cap of 1.000003 has no whole tenth.
    for (const [cap, share] of [[20, 1_818_181], [1.000003, 90_909]] as const) {
      const made = await workspace(`daily_spend_usd = ${cap}`, { agents: { dev: { uncapped: true } } });
      for (let at = 0; at < 11; at += 1) await made.start();
      const offer = await claim();
      expect(harness.governor.gov.db.prepare("SELECT reserved_micro_usd AS held FROM usage WHERE attempt_id=?").get(offer.attemptId)).toEqual({ held: share });
      await stopAll(made);
    }
  });

  it("takes the stricter of brain.toml and the Play's [budget]", async () => {
    const made = await workspace("goal_tokens = 500000");
    await harness.admin.command("file.write", { workspaceId: made.id, files: [{ path: "plays/strict.toml", content: play("strict", "dev", '[budget]\ngoal_tokens = 70000\ngoal_active_time = "2h"\n') }] });
    const taskId = await made.start("strict");
    const offer = await claim();
    expect(offer.agent.limits).toMatchObject({ tokens: 70_000, activeMs: 2 * HOUR });
    expect((await made.goal(taskId)).budget?.limits.map((limit) => [limit.name, limit.value])).toEqual([["goal.tokens", 70_000], ["goal.active_time", 2 * HOUR]]);
    await stopAll(made);
  });
});

describe("a goal's time limits", () => {
  it("count the time attempts ran and not the time they waited, and cut what runs past the limit", async () => {
    const made = await workspace('goal_active_time = "1h"');
    const taskId = await made.start();
    const first = await claim();
    expect(first.agent.limits.activeMs).toBe(HOUR);
    clock.advance(HOUR / 3);
    await driver.heartbeat([first.attemptId]);
    await driver.complete(first, { yield: { reason: "slice", changed: true } });
    // Hours in the queue are none of it.
    clock.advance(5 * HOUR);
    const second = await claim();
    expect(second.agent.limits.activeMs).toBe(HOUR - HOUR / 3);
    expect((await made.goal(taskId)).budget).toEqual({ limits: [{ name: "goal.active_time", value: HOUR, used: HOUR / 3 }] });
    clock.advance(HOUR);
    tick(harness.governor.gov);
    const work = await made.work(taskId);
    expect(work.attempts.at(-1)).toMatchObject({ id: second.attemptId, state: "stopped", failure: { reason: "limit", limit: { name: "goal.active_time" } } });
    expect(work).toMatchObject({ state: "needs_you", needs: { reason: "budget", limit: "goal.active_time" } });
    // Its runner is told to stop.
    expect(await driver.heartbeat([second.attemptId])).toEqual({ stop: [second.attemptId] });
    await harness.admin.command("task.checkpoint", { workspaceId: made.id, taskId: work.id, raise: { activeMinutes: 60 } });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("an attempt cut while it waited for an approval leaves no task waiting on a call that expired with it", async () => {
    const made = await workspace('goal_active_time = "1h"', { agents: { dev: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": 'description = "Restarts."\neffect = "privileged"\n' } });
    const taskId = await made.start();
    const offer = await claim();
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", {}); clock.advance(2 * HOUR); await driver.heartbeat([turn.offer.attemptId]); tick(harness.governor.gov); return "never taken"; } });
    await expect(driver.finish(offer)).rejects.toThrow("409");
    driver.script({ dev: () => "Done." });
    const work = await made.work(taskId);
    expect(work).toMatchObject({ state: "needs_you", needs: { reason: "budget" } });
    expect(work.approvals.map((approval) => approval.state)).toEqual(["expired"]);
    await stopAll(made);
  });

  it("an attempt cut during an effect goes on to the limit's checkpoint once a person has said whether it happened", async () => {
    const made = await workspace('goal_active_time = "1h"', { agents: { dev: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": 'description = "Restarts."\neffect = "privileged"\n' } });
    await harness.admin.command("file.write", { workspaceId: made.id, files: [{ path: "brain.toml", content: `name = "Budget ${counter}"\npacks = ["core"]\n[limits]\ngoal_active_time = "1h"\n[approvals."deploy.restart"]\ntargets = ["web"]\nper_day = 10\nuntil = "2099-01-01"\n${model(true)}` }] });
    driver.script({ dev: () => "Done." });
    // The tool takes no input, so no standing approval covers it: a person approves while the attempt runs.
    const taskId = await made.start();
    const offer = await claim();
    const asked = await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/tool-call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, callId: "call-1", tool: "deploy.restart", input: {} }) });
    expect(asked.status).toBe(200);
    const [approval] = (await made.member.query("approvals.list", { workspaceId: made.id, state: "pending" })).approvals;
    await made.member.command("approval.decide", { workspaceId: made.id, approvalId: approval!.id, decision: "approve", subjectDigest: approval!.subjectDigest });
    clock.advance(2 * HOUR);
    await driver.heartbeat([offer.attemptId]);
    tick(harness.governor.gov);
    const cut = await made.work(taskId);
    expect(cut).toMatchObject({ state: "needs_you", needs: { kind: "reconcile" } });
    await made.member.command("task.check", { workspaceId: made.id, taskId: cut.id, pass: true, findings: "" });
    const held = await made.work(taskId);
    expect(held).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget", limit: "goal.active_time" } });
    await made.member.command("task.checkpoint", { workspaceId: made.id, taskId: held.id, raise: { activeMinutes: 120 } });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("counts the turns an attempt it cut had taken, as its latest save point says", async () => {
    const made = await workspace('goal_active_time = "1h"', { agents: { dev: {} } });
    await harness.admin.command("file.write", { workspaceId: made.id, files: [{ path: "agents/dev/agent.toml", content: 'description = "The dev."\nengine = ["fixture"]\nnative = "none"\ntools = []\n[limits]\nturns = 100\n' }] });
    const taskId = await made.start();
    const offer = await claim();
    const point = { kind: "savepoint", engine: "fixture", baseCommits: {}, stateCommits: {}, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 90 }, seq: 1, at: 1 };
    const saved = await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, events: [point] }) });
    expect(saved.status).toBe(200);
    clock.advance(2 * HOUR);
    await driver.heartbeat([offer.attemptId]);
    tick(harness.governor.gov);
    const held = await made.work(taskId);
    await made.member.command("task.checkpoint", { workspaceId: made.id, taskId: held.id, raise: { activeMinutes: 120 } });
    expect((await claim()).agent.limits.turns).toBe(10);
    await stopAll(made);
  });

  it("bounds the tokens of a goal limited in money when any model that may answer one of its agents has no price", async () => {
    const local = '[[model]]\nname = "local"\nprovider = "openai-compatible"\nurl = "https://local.example/v1"\nmodel = "local"\n';
    for (const named of ['model = "local"\n', ""]) {
      const made = await workspace("goal_spend_usd = 1");
      await harness.admin.command("file.write", { workspaceId: made.id, files: [
        { path: "brain.toml", content: `name = "Budget ${counter}"\npacks = ["core"]\n[limits]\ngoal_spend_usd = 1\n${model(true)}${local}` },
        { path: "agents/dev/agent.toml", content: `description = "The dev."\nengine = ["fixture"]\nnative = "none"\ntools = []\n${named}[limits]\ntokens = 0\n` },
      ] });
      const taskId = await made.start();
      // Named, or only tried when the priced one refuses: the agent and the goal are both bounded in tokens.
      expect((await claim()).agent.limits.tokens).toBe(2_000_000);
      expect((await made.goal(taskId)).budget?.limits.map((limit) => limit.name)).toEqual(["goal.spend_usd", "goal.tokens"]);
      await stopAll(made);
    }
  });

  it("an elapsed limit holds the goal whatever it is doing", async () => {
    const made = await workspace('goal_elapsed_time = "1d"');
    const taskId = await made.start();
    const offer = await claim();
    clock.advance(25 * HOUR);
    tick(harness.governor.gov);
    const work = await made.work(taskId);
    expect(work).toMatchObject({ state: "needs_you", needs: { reason: "budget", limit: "goal.elapsed_time" } });
    expect(work.attempts.find((attempt) => attempt.id === offer.attemptId)?.state).toBe("stopped");
    await harness.admin.command("task.checkpoint", { workspaceId: made.id, taskId: work.id, raise: { elapsedHours: 48 } });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it.each<[string, string]>([["removed", ""], ["raised", '[budget]\ngoal_elapsed_time = "7d"\n']])("an elapsed limit a goal's Play declared when it began still comes due once the file's was %s", async (_name, after) => {
    const made = await workspace("");
    const write = (extra: string) => harness.admin.command("file.write", { workspaceId: made.id, files: [{ path: "plays/one.toml", content: play("one", "dev", extra) }] });
    await write('[budget]\ngoal_elapsed_time = "1h"\n');
    const taskId = await made.start();
    await write(after);
    // The timer has looked at the change; nothing then changes the goal itself while its work waits.
    tick(harness.governor.gov);
    clock.advance(2 * HOUR);
    tick(harness.governor.gov);
    expect(await made.work(taskId)).toMatchObject({ state: "needs_you", needs: { reason: "budget", limit: "goal.elapsed_time" } });
    await stopAll(made);
  });
});

describe("the daily cap", () => {
  it("holds money for an agent with no spend limit, so attempts started together cannot pass the cap unseen", async () => {
    const made = await workspace("daily_spend_usd = 0.1");
    await made.start("two");
    await made.start();
    const first = await claim();
    const second = await claim();
    expect((await made.member.query("overview", { workspaceId: made.id })).workspaces[0]!.spend.todayMicroUsd).toBe(100_000);
    expect(await driver.claim()).toBeNull();
    // An attempt taken back holds nothing while it waits.
    clock.advance(61_000);
    const { sweepAttempts } = await import("../../apps/governor/src/attempts/routes");
    sweepAttempts(harness.governor.gov);
    expect((await made.member.query("overview", { workspaceId: made.id })).workspaces[0]!.spend.todayMicroUsd).toBe(0);
    expect(first.attemptId).not.toBe(second.attemptId);
    await stopAll(made);
  });
});

describe("how many sub-tasks, and how deep", () => {
  it("a plan with more tasks than the goal may have is refused and made again", async () => {
    const made = await workspace("max_subtasks = 1\nconfirm_plans = \"auto\"");
    const taskId = (await made.member.command("task.create", { workspaceId: made.id, goal: "Ship it." })).taskId;
    await driver.step();
    const again = await claim();
    expect(again.kind).toBe("plan");
    expect(again.task.findings.at(-1)).toContain("at most 1 sub-tasks");
    await finish(again, { output: { summary: "s", tasks: [{ title: "a", goal: "A.", agent: "dev", after: [] }] } });
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
  });

  it("refuses task.create past the count or the depth, in words", async () => {
    const made = await workspace("max_subtasks = 2\nmax_depth = 1");
    const taskId = await made.start("lead");
    const offer = await claim();
    // The step is a sub-task at depth 1: nothing may go under it.
    const answers: string[] = [];
    driver.script({ lead: async (turn) => { const answer = await turn.brain("task.create", { title: "x", goal: "X.", agent: "dev" }); answers.push(answer.state === "failed" ? answer.error : answer.state); return "Done."; } });
    await driver.finish(offer);
    expect(answers[0]).toContain("at most 1 levels");
    await driver.drain();
    expect((await made.goal(taskId)).state).toBe("done");
    await made.brain("max_subtasks = 2");
    const second = await made.start("lead");
    answers.length = 0;
    driver.script({ lead: async (turn) => { for (const title of ["x", "y"]) { const answer = await turn.brain("task.create", { title, goal: "X.", agent: "dev" }); answers.push(answer.state === "failed" ? answer.error : answer.state); } return "Done."; } });
    await driver.step();
    expect(answers).toEqual(["done", expect.stringContaining("at most 2 sub-tasks")]);
    expect((await made.goal(second)).subtasks).toHaveLength(2);
    driver.script({ lead: () => "Done." });
    await driver.drain();
  });

  it("holds a for_each that would pass the count until a person raised it, and refuses a Play and an edit past it", async () => {
    const made = await workspace("max_subtasks = 4");
    const taskId = await made.start("many");
    await finish(await claim(), { output: { items: ["a", "b", "c"] } });
    await driver.drain();
    const each = step(await made.goal(taskId), "each");
    expect(each).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget", limit: "goal.max_subtasks", value: 4, used: 5 } });
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: each.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(made.member.command("task.checkpoint", { workspaceId: made.id, taskId: each.id, raise: { tokens: 5 } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await made.brain("max_subtasks = 5");
    await made.member.command("task.checkpoint", { workspaceId: made.id, taskId: each.id });
    await driver.drain();
    // The workspace's file changed, but a task already made runs on its own snapshot: the cap is the workspace's as it is now.
    expect((await made.goal(taskId)).state).toBe("done");
    await made.brain("max_subtasks = 1");
    await expect(made.start("two")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const planned = (await made.member.command("task.create", { workspaceId: made.id, goal: "Plan it." })).taskId;
    driver.script({ planner: () => ({ output: { summary: "s", tasks: [{ title: "a", goal: "A.", agent: "dev", after: [] }] } }) });
    await driver.step();
    await expect(made.member.command("task.edit", { workspaceId: made.id, taskId: planned, changes: [{ op: "add", title: "more", goal: "More.", agent: "dev", after: [] }] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await stopAll(made);
  });
});

describe("what a goal's limits cost to read", () => {
  it("finds the goals that look into another by the index on what started them", () => {
    const plan = harness.governor.gov.db.prepare(`EXPLAIN QUERY PLAN ${GOAL_SCOPE} SELECT id FROM goals`).all('["t"]') as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join("\n")).toContain("tasks_created_by");
  });
});
