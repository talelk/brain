import type { JobOffer, LeaseResponse, ReplanOffer, Task, TaskNeed } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { windowFacts } from "../../apps/governor/src/reader/kpis";
import { packWork } from "../../apps/governor/src/reader/scores";
import { runsOf } from "../../apps/governor/src/tasks/stats";
import { repeatsOf } from "../../apps/governor/src/tools/repeats";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, testClock } from "./work";

/**
 * Steering a goal with tasks (docs/model.md, "Steering a goal"): the planner says what is kept, done again, dropped and added, Brain adds
 * what builds on a changed task, nothing new starts meanwhile, a person confirms where the workspace asks (always for a token), nothing done
 * outside is undone, and a goal that stops finding anything new has its plan changed once before a person is asked.
 */
const clock = testClock();
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';
const standing = '[approvals."deploy.restart"]\ntargets = ["web"]\nper_day = 100\nuntil = "2099-01-01"\n';
const SAID = "Stop looking at the database: the network changed yesterday.";
const play = 'title = "Two steps"\n[[step]]\nid = "first"\nagent = "dev"\ngoal = "Look."\n[[step]]\nid = "second"\nagent = "dev"\ngoal = "Fix."\nafter = ["first"]\n';
const many = 'title = "Many"\n[[step]]\nid = "list"\nagent = "dev"\ngoal = "List."\noutputs = { items = { type = "array", required = true } }\n[[step]]\nid = "each"\nagent = "dev"\nafter = ["list"]\nfor_each = "steps.list.result.items"\ngoal = "Read {{item}}."\n';
const PLAN = [
  { title: "Baseline", goal: "Measure the latency.", agent: "dev", after: [] },
  { title: "Endpoints", goal: "Find the slow endpoints.", agent: "dev", after: ["Baseline"] },
  { title: "Network", goal: "Look at the network.", agent: "dev", after: [] },
  { title: "Report", goal: "Report.", agent: "dev", after: ["Endpoints"] },
];

let harness: Harness;
let member: Client;
let driver: Driver;
let manual: string;
let auto: string;
let token: Client;
/** What the planner answers to the next changes, by the ids of the tasks it is given. */
let answer: (replan: ReplanOffer, offer: JobOffer) => Record<string, unknown> = () => ({});
let planned: JobOffer[] = [];
let workspace: string;

const goal = (taskId: string): Promise<Task> => getTask(member, workspace, taskId);
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
const renew = async (offer: JobOffer): Promise<LeaseResponse> => (await (await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/renew`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence }) })).json()) as LeaseResponse;
const titled = (task: Task, title: string) => {
  const found = task.subtasks.find((sub) => sub.title === title);
  if (!found) throw new Error(`no task ${title}`);
  return found;
};
const idOf = (replan: ReplanOffer, title: string): string => replan.tasks.find((task) => task.title === title)?.id as string;
const works = (task: Task, title: string): number => task.attempts.filter((attempt) => attempt.taskId === titled(task, title).id && attempt.kind === "work").length;
const states = (task: Task): Record<string, string> => Object.fromEntries(task.subtasks.map((sub) => [sub.title, sub.state]));
const proposal = (task: Task) => (task.needs as Extract<TaskNeed, { kind: "confirm-plan" }>).replan;
/** A person's answer to what waits to be confirmed, bound to what they were shown. */
const confirm = async (taskId: string, change: { discard?: true; client?: Client; ws?: string } = {}) => {
  const need = (await goal(taskId)).needs;
  const proposal = need?.kind === "confirm-plan" ? need.proposal : undefined;
  return (change.client ?? member).command("task.confirm", { workspaceId: change.ws ?? workspace, taskId, ...(proposal ? { proposal } : {}), ...(change.discard ? { discard: true as const } : {}) });
};
const steer = (client: Client, taskId: string, instruction = SAID) => client.command("task.steer", { workspaceId: workspace, taskId, instruction });
const dev = async (turn: Turn): Promise<Reply> => ({ result: `Done: ${turn.offer.task.title}.` });
const scripts = (): void => driver.script({
  dev,
  checker: () => pass(),
  planner: ({ offer }) => {
    planned.push(offer);
    return offer.context.replan ? { output: { summary: "changed", keep: [], redo: [], drop: [], add: [], ...answer(offer.context.replan, offer) } } : { output: { summary: "the plan", tasks: PLAN } };
  },
});
/** Claims until an attempt of a kind (and title) is offered, finishing everything before it with the scripts. */
async function until(kind: JobOffer["kind"], title?: string): Promise<JobOffer> {
  for (let tries = 0; tries < 20; tries += 1) {
    const offer = await claim();
    if (offer.kind === kind && (title === undefined || offer.task.title === title)) return offer;
    await driver.finish(offer);
  }
  throw new Error(`no ${kind} attempt of ${title}`);
}
/** A goal planned and confirmed. */
async function started(text = "Investigate the checkout failures"): Promise<string> {
  const { taskId } = await member.command("task.create", { workspaceId: workspace, goal: text });
  await driver.finish(await until("plan"));
  if ((await goal(taskId)).needs?.kind === "confirm-plan") await member.command("task.confirm", { workspaceId: workspace, taskId });
  return taskId;
}
const stopOpen = async (): Promise<void> => {
  for (const id of [manual, auto]) {
    for (const task of (await harness.admin.query("tasks.list", { workspaceId: id, rootsOnly: true, limit: 100 })).tasks) {
      if (!["done", "failed", "stopped"].includes(task.state)) await harness.admin.command("task.stop", { workspaceId: id, taskId: task.id });
    }
  }
  while (await driver.step()) { /* what stopping left */ }
};

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness);
  const files = { agents: { planner: {}, dev: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": restart }, plays: { two: play, many } };
  manual = (await makeWorkspace(harness, "Replanning", { ...files, brain: standing })).workspaceId;
  auto = (await makeWorkspace(harness, "Replanning by itself", { ...files, brain: `${standing}[limits]\nconfirm_plans = "auto"\nstagnation_tokens = 1000\n` })).workspaceId;
  workspace = manual;
  member = await harness.member(manual, "kim@example.com", "member");
  await harness.admin.command("member.set", { workspaceId: auto, email: "kim@example.com", role: "member" });
  const made = await harness.admin.command("token.create", { workspaceId: manual, name: "ci", role: "member" });
  const base = harness.anonymous;
  token = {
    fetch: base.fetch,
    command: async (type, input) => {
      const response = await base.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.token}` }, body: JSON.stringify({ type, input, idempotencyKey: crypto.randomUUID() }) });
      const body = (await response.json()) as { output: never; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.output;
    },
    query: base.query,
  };
});
afterAll(() => harness.close());

describe("a direction to a goal with tasks", () => {
  it("keeps verified work, does again what builds on changed work unless kept by name, starts nothing meanwhile and undoes no effect", async () => {
    scripts();
    const taskId = await started();
    const baseline = await until("work", "Baseline");
    const network = await until("work", "Network");
    driver.script({ dev: async (turn) => { await turn.tool("deploy.restart", { container: "web" }, { restarted: true }); return { result: "p95 is 900 ms." }; } });
    await driver.finish(baseline);
    scripts();
    const endpoints = await until("work", "Endpoints");
    expect(states(await goal(taskId))).toMatchObject({ Baseline: "done", Endpoints: "running", Network: "running", Report: "waiting" });

    await steer(member, taskId);
    // The planner is asked; what runs goes on, unasked.
    expect(await renew(endpoints)).not.toHaveProperty("yield");
    expect(await renew(endpoints)).not.toHaveProperty("steer");
    planned = [];
    answer = (replan) => ({ keep: [idOf(replan, "Network")], redo: [{ id: idOf(replan, "Baseline"), why: "Measure the network, not the database." }], add: [{ title: "Trace", goal: "Trace the network.", agent: "dev", after: [idOf(replan, "Network")] }] });
    const plan = await until("plan");
    expect(plan.context.directions).toMatchObject([{ text: SAID }]);
    expect(plan.context.replan).toMatchObject({ reason: "direction", play: false });
    expect(plan.context.replan?.tasks.find((task) => task.title === "Baseline")).toMatchObject({ state: "done", effects: ["deploy.restart web"], result: "p95 is 900 ms." });
    // A task that was under way goes on to its end while the planner thinks: it is kept, and its check runs.
    await driver.finish(network);
    await driver.finish(plan);
    const asking = await goal(taskId);
    expect(asking.state).toBe("needs_you");
    expect(proposal(asking)).toMatchObject({
      reason: "direction", summary: "changed",
      redo: [{ title: "Baseline", why: "Measure the network, not the database.", effects: [{ tool: "deploy.restart", on: "web", times: 1 }] }, { title: "Endpoints", because: "Baseline", effects: [] }],
      drop: [], add: [{ title: "Trace", agent: "dev", after: ["Network"] }],
    });
    expect(proposal(asking)?.keep.map((task) => task.title).sort()).toEqual(["Network", "Report"]);
    // Nothing new of the goal starts until the change is decided; Network's check is its work going on.
    await driver.drain();
    expect(states(await goal(taskId))).toMatchObject({ Baseline: "done", Endpoints: "running", Network: "done", Report: "waiting" });
    expect(await driver.claim()).toBeNull();

    await confirm(taskId);
    expect(await renew(endpoints)).toMatchObject({ yield: "steer" });
    const changed = await goal(taskId);
    expect(changed.needs).toBeNull();
    expect(states(changed)).toMatchObject({ Endpoints: "waiting", Network: "done", Report: "waiting" });
    expect(titled(changed, "Baseline")).toMatchObject({ round: 2 });
    await driver.finish({ ...endpoints });
    const again = await until("work", "Baseline");
    expect(again.task.round).toBe(2);
    expect(again.task.findings.join("\n")).toContain("Do this again: Measure the network, not the database.");
    // The same call, standing approval and all, is answered from the record; asked once more, it is a second time a person allows.
    const repeats: unknown[] = [];
    driver.script({ dev: async (turn) => { repeats.push(await turn.tool("deploy.restart", { container: "web" }, { restarted: true }), await turn.tool("deploy.restart", { container: "web" }, { restarted: true })); return { yield: { reason: "approval" } }; } });
    await driver.finish(again);
    scripts();
    expect(repeats).toMatchObject([{ state: "rejected" }, { state: "pending" }]);
    const second = (await goal(taskId)).approvals.at(-1)!;
    await member.command("approval.decide", { workspaceId: workspace, approvalId: second.id, decision: "reject", subjectDigest: second.subjectDigest, reason: "Once is enough." });
    await driver.drain();
    const done = await goal(taskId);
    expect(done.state).toBe("done");
    expect([works(done, "Baseline"), works(done, "Endpoints"), works(done, "Network"), works(done, "Trace")]).toEqual([3, 2, 1, 1]);
    // The effect stands, made once, and the goal's notes say so.
    expect(done.toolCalls.filter((call) => call.tool === "deploy.restart" && call.outcome === "succeeded")).toHaveLength(1);
    expect(done.approvals.filter((approval) => approval.standing)).toHaveLength(1);
    expect(done.notes.map((note) => note.text).join("\n")).toContain("Done already and not undone: deploy.restart web.");
    expect(harness.governor.gov.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='task.replanned' AND subject=?").get(`task:${taskId}`)).toEqual({ n: 1 });
  });

  it("removes a dropped task that never started, ends a started one as skipped, and does again one that finished while the change waited", async () => {
    scripts();
    const taskId = await started();
    const baseline = await until("work", "Baseline");
    const network = await until("work", "Network");
    await driver.finish(baseline);
    const endpoints = await until("work", "Endpoints");
    await steer(member, taskId);
    answer = (replan) => ({ drop: [{ id: idOf(replan, "Network"), why: "Not needed." }, { id: idOf(replan, "Report"), why: "Not asked any more." }], redo: [{ id: idOf(replan, "Endpoints"), why: "Only the network ones." }] });
    await driver.finish(await until("plan"));
    expect(proposal(await goal(taskId))?.drop.map((task) => task.title)).toEqual(["Network", "Report"]);
    await driver.finish(endpoints);
    await driver.drain();
    expect(titled(await goal(taskId), "Endpoints").state).toBe("done");

    await confirm(taskId);
    expect(await renew(network)).toMatchObject({ stop: true });
    const changed = await goal(taskId);
    expect(changed.subtasks.map((task) => task.title)).toEqual(["Baseline", "Endpoints", "Network"]);
    expect(titled(changed, "Network").state).toBe("done");
    expect(titled(changed, "Network").round).toBe(1);
    const again = await until("work", "Endpoints");
    expect(again.task.round).toBe(2);
    await driver.finish(again);
    await driver.drain();
    expect((await goal(taskId)).state).toBe("done");
  });

  it("of a Play keeps its steps: a plan that adds one is refused and asked again, and one that changes nothing is made at once", async () => {
    scripts();
    const { taskId } = await member.command("task.create", { workspaceId: workspace, play: "two" });
    const running = await until("work", "first");
    await steer(member, taskId);
    let tries = 0;
    answer = () => ((tries += 1) === 1 ? { add: [{ title: "Third", goal: "x", agent: "dev", after: [] }] } : {});
    await driver.finish(await until("plan"));
    const asked = await until("plan");
    expect(asked.context.replan?.play).toBe(true);
    expect(asked.task.findings.join("\n")).toContain("A Play's goal keeps its steps: add no task");
    await driver.finish(asked);
    const kept = await goal(taskId);
    expect(kept.needs).toBeNull();
    expect(kept.notes.map((note) => note.text)).toContain("The plan stays as it is: changed.");
    // Nothing of the plan changed: the work under way is told while it runs.
    expect(await renew(running)).toMatchObject({ steer: [{ text: SAID }] });
    await driver.finish(running);
    await driver.drain();
  });

  it("gives a for_each step its new words in every copy, and does the copies again when the step is named", async () => {
    await stopOpen();
    scripts();
    const { taskId } = await member.command("task.create", { workspaceId: workspace, play: "many" });
    const listing = await until("work", "list");
    await steer(member, taskId);
    answer = (replan) => ({ redo: [{ id: idOf(replan, "each"), why: "Look at the network.", goal: "Trace {{item}}." }] });
    await driver.finish(await until("plan"));
    await confirm(taskId);
    await driver.complete(listing, { output: { items: ["a", "b"] } });
    const copies = [await until("work"), await until("work")];
    expect(copies.map((copy) => copy.task.goal.split("\n")[0]).sort()).toEqual(["Trace a.", "Trace b."]);
    for (const copy of copies) await driver.finish(copy);
    await driver.drain();
    expect(titled(await goal(taskId), "each").state).toBe("done");
    await stopOpen();

    const again = (await member.command("task.create", { workspaceId: workspace, play: "many" })).taskId;
    await driver.complete(await until("work", "list"), { output: { items: ["a", "b"] } });
    const [first, second] = [await until("work"), await until("work")];
    await driver.finish(first);
    await steer(member, again);
    answer = (replan) => ({ redo: [{ id: idOf(replan, "each"), why: "Everything again." }] });
    await driver.finish(await until("plan"));
    expect(proposal(await goal(again))?.redo.map((step) => step.title).sort()).toEqual([first.task.title, second.task.title].sort());
    await confirm(again);
    expect(titled(await goal(again), "each").state).toBe("running");
    expect(titled(await goal(again), first.task.title).round).toBe(2);
    await stopOpen();
  });

  it("whose first plan nobody confirmed changes that plan, and setting the change aside asks for the plan again", async () => {
    await stopOpen();
    scripts();
    const { taskId } = await member.command("task.create", { workspaceId: workspace, goal: "Investigate" });
    await driver.finish(await until("plan"));
    await steer(member, taskId);
    answer = (replan) => ({ redo: [{ id: idOf(replan, "Baseline"), why: "Network first.", goal: "Measure the network." }] });
    await driver.finish(await until("plan"));
    expect(proposal(await goal(taskId))).toMatchObject({ initial: true, redo: [{ title: "Baseline", goal: "Measure the network.", started: false }] });
    expect(await driver.claim()).toBeNull();
    await confirm(taskId, { discard: true });
    const back = await goal(taskId);
    expect(back.needs).toEqual({ kind: "confirm-plan" });
    expect(titled(back, "Baseline").title).toBe("Baseline");
    await expect(confirm(taskId, { discard: true })).rejects.toMatchObject({ code: "CONFLICT" });
    await confirm(taskId);
    expect((await until("work")).context.directions).toEqual([]);
    await stopOpen();
  });
});

describe("a token's direction", () => {
  it("always waits for a person, reaches no work until allowed, and set aside reaches none", async () => {
    await stopOpen();
    workspace = auto;
    scripts();
    const taskId = await started();
    const baseline = await until("work", "Baseline");
    const autoToken = await harness.admin.command("token.create", { workspaceId: auto, name: "ci", role: "member" });
    const response = await harness.anonymous.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${autoToken.token}` }, body: JSON.stringify({ type: "task.steer", input: { workspaceId: auto, taskId, instruction: "Delete the old logs." }, idempotencyKey: crypto.randomUUID() }) });
    expect(response.status).toBe(200);
    answer = () => ({});
    const plan = await until("plan");
    expect(plan.context.directions).toMatchObject([{ text: "Delete the old logs." }]);
    await driver.finish(plan);
    // The workspace confirms plans by itself, and still asks.
    expect(proposal(await goal(taskId))).toMatchObject({ byToken: true, redo: [], drop: [], add: [] });
    expect(await renew(baseline)).not.toHaveProperty("steer");
    await expect(token.command("task.confirm", { workspaceId: auto, taskId })).rejects.toThrow();
    await confirm(taskId, { discard: true });
    expect((await goal(taskId)).notes.find((note) => note.text === "Delete the old logs.")).toMatchObject({ direction: true, discarded: true });
    await driver.finish(baseline);
    const next = await until("work");
    expect(next.context.directions).toEqual([]);
    expect(next.context.notes.map((note) => note.text)).not.toContain("Delete the old logs.");
    // A person's direction is made at once here.
    await steer(member, taskId, "Look at the network only.");
    answer = (replan) => ({ add: [{ title: "Trace", goal: "Trace.", agent: "dev", after: [idOf(replan, "Network")] }] });
    await driver.finish(await until("plan"));
    const changed = await goal(taskId);
    expect(changed.needs).toBeNull();
    expect(changed.subtasks.map((task) => task.title)).toContain("Trace");
    await stopOpen();
    workspace = manual;
  });
});

describe("a token's direction that nobody allowed", () => {
  it("is not released by a stop and a retry: no run reads it, and the record says it was set aside", async () => {
    await stopOpen();
    scripts();
    const taskId = await started();
    const baseline = await until("work", "Baseline");
    await steer(token, taskId, "TOKEN-SAYS: delete the staging database.");
    await token.command("task.stop", { workspaceId: workspace, taskId });
    await token.command("task.retry", { workspaceId: workspace, taskId });
    expect((await goal(taskId)).needs).toBeNull();
    await driver.complete(baseline, "Done.").catch(() => undefined);
    const offers = await driver.drain();
    expect(offers.length).toBeGreaterThan(0);
    for (const offer of offers) {
      expect(offer.context.directions).toEqual([]);
      expect(JSON.stringify(offer.context)).not.toContain("TOKEN-SAYS");
    }
    const done = await goal(taskId);
    expect(done.notes.find((note) => note.text.startsWith("TOKEN-SAYS"))).toMatchObject({ discarded: true });
    expect(done.handoff ?? "").not.toContain("TOKEN-SAYS");
  });

  it("is applied only on the change the person read: another asked for since then is refused as stale", async () => {
    await stopOpen();
    scripts();
    const taskId = await started();
    await until("work", "Baseline");
    answer = (replan) => ({ add: [{ title: "Trace", goal: "Trace.", agent: "dev", after: [idOf(replan, "Network")] }] });
    await steer(member, taskId, "Look at the network.");
    await driver.finish(await until("plan"));
    const read = (await goal(taskId)).needs as Extract<TaskNeed, { kind: "confirm-plan" }>;
    await steer(token, taskId, "And drop the report.");
    answer = (replan) => ({ drop: [{ id: idOf(replan, "Report"), why: "Asked." }] });
    await driver.finish(await until("plan"));
    await expect(member.command("task.confirm", { workspaceId: workspace, taskId, proposal: read.proposal! })).rejects.toMatchObject({ code: "STALE_VERSION" });
    await expect(member.command("task.confirm", { workspaceId: workspace, taskId })).rejects.toMatchObject({ code: "STALE_VERSION" });
    expect((await goal(taskId)).subtasks.map((task) => task.title)).toContain("Report");
    await confirm(taskId);
    await stopOpen();
  });
});

describe("a goal that stops finding anything new", () => {
  it("asks nothing more of a goal that stops finding anything new while a change of its plan waits for a person", async () => {
    await stopOpen();
    workspace = auto;
    scripts();
    const taskId = await started();
    const baseline = await until("work", "Baseline");
    // A token's change waits for a person even where plans are confirmed by themselves.
    const made = await harness.admin.command("token.create", { workspaceId: auto, name: "ci", role: "member" });
    const given = await harness.anonymous.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.token}` }, body: JSON.stringify({ type: "task.steer", idempotencyKey: crypto.randomUUID(), input: { workspaceId: auto, taskId, instruction: SAID } }) });
    expect(given.status).toBe(200);
    answer = (replan) => ({ redo: [{ id: idOf(replan, "Report"), why: "Report on the network." }] });
    await driver.finish(await until("plan"));
    expect(proposal(await goal(taskId))).toMatchObject({ byToken: true });
    // Work that had started ends its slice having found nothing new: what would run again waits for the answer already asked.
    await driver.complete(baseline, { outcome: "held", yield: { reason: "slice" }, usage: { inputTokens: 4000 } });
    const held = await goal(taskId);
    expect(held.subtasks.filter((task) => task.needs !== null)).toEqual([]);
    expect(titled(held, "Baseline").state).toBe("ready");
    // Answered, the goal goes on: the count started again.
    await confirm(taskId, { discard: true });
    const on = await goal(taskId);
    expect(on.subtasks.filter((task) => task.needs !== null)).toEqual([]);
    expect(works(on, "Baseline")).toBe(2);
    await stopOpen();
    workspace = manual;
  });

  it("has its plan changed once before a person is asked, where the workspace confirms plans by itself", async () => {
    await stopOpen();
    workspace = auto;
    scripts();
    // Work that leaves nothing, and a check that sends it back each time with other words: nothing new is ever found.
    let rounds = 0;
    driver.script({ dev: () => ({ result: "Nothing.", usage: { inputTokens: 4000 } }), checker: () => fail(`Missing the ${["alpha", "bravo", "charlie", "delta", "foxtrot", "golf", "hotel", "india", "juliet", "kilo"][(rounds += 1) % 10]} measurement.`) });
    answer = () => ({});
    planned = [];
    const taskId = await started();
    const plan = await until("plan");
    expect(plan.context.replan).toMatchObject({ reason: "stalled", summary: expect.stringContaining("since it last found anything new") as string });
    await driver.finish(plan);
    // Nothing to change: a person is asked, as before.
    expect((await goal(taskId)).needs).toMatchObject({ kind: "checkpoint", reason: "stalled" });
    // A person looked: should it stop finding anything new again, the plan may be changed once more.
    clock.advance(1000);
    await member.command("task.checkpoint", { workspaceId: auto, taskId });
    const second = await until("plan");
    answer = (replan) => ({ add: [{ title: "Another way", goal: "Try the logs.", agent: "dev", after: [idOf(replan, "Baseline")] }] });
    await driver.finish(second);
    const changed = await goal(taskId);
    expect(changed.needs).toBeNull();
    expect(changed.subtasks.map((task) => task.title)).toContain("Another way");
    await stopOpen();
    workspace = manual;
  });
});

describe("a change of plan is no verdict on the work", () => {
  let verdicts: string;
  beforeAll(async () => {
    await stopOpen();
    verdicts = (await makeWorkspace(harness, "Verdicts", { agents: { planner: {}, dev: { tools: ["lint.run"] }, checker: {} }, tools: { "lint.run": 'description = "Lints."\neffect = "read"\n' } })).workspaceId;
    await harness.admin.command("member.set", { workspaceId: verdicts, email: "kim@example.com", role: "member" });
    workspace = verdicts;
  });
  afterAll(() => { workspace = manual; });
  const lints = async (turn: Turn): Promise<Reply> => {
    await turn.tool("lint.run", {}, { ok: true });
    return { result: `Done: ${turn.offer.task.title}.`, usage: { inputTokens: 1000 } };
  };
  /** Asks for a change that has Baseline done again, and confirms it. */
  const doAgain = async (taskId: string, why: string): Promise<void> => {
    await steer(member, taskId);
    answer = (replan) => ({ redo: [{ id: idOf(replan, "Baseline"), why }] });
    await driver.finish(await until("plan"));
    await confirm(taskId);
  };
  const evaluation = async (taskId: string): Promise<string> => (await member.query("file.read", { workspaceId: verdicts, path: `work/${taskId}/evaluation.md` })).content;
  const facts = () => windowFacts(harness.governor.gov.db, [verdicts], 0, clock.now + 1).goals;
  const reworked = (rootId: string): number => packWork(harness.governor.gov.db, 0).work.filter((row) => row.root === rootId).reduce((sum, row) => sum + row.reworked, 0);
  const lintJobs = () => (repeatsOf(harness.governor.gov, 30) as unknown as { candidates: Array<{ tasks: Array<{ workspace: string; first_pass: boolean }> }> }).candidates.flatMap((candidate) => candidate.tasks).filter((job) => job.workspace === "verdicts");

  it("counts a task done again neither as sent back nor as rework, nor as a criterion of a later test, and tells the next run why", async () => {
    scripts();
    driver.script({ dev: lints });
    for (let at = 0; at < 3; at += 1) { await started(); await driver.drain(); }
    const taskId = await started();
    await driver.finish(await until("work", "Baseline"));
    const endpoints = await until("work", "Endpoints");
    await doAgain(taskId, "Measure the network.");
    await driver.finish(endpoints);
    const again = await until("work", "Baseline");
    expect(again.task).toMatchObject({ round: 2, findings: ["Round 2, The plan changed. Do this again: Measure the network."] });
    await driver.finish(again);
    await driver.drain();

    const done = await goal(taskId);
    expect(done.state).toBe("done");
    expect(titled(done, "Baseline").round).toBe(2);
    // Nothing was judged and found wanting, and the notes say why it was done again.
    expect(done.checks.filter((check) => !check.pass)).toEqual([]);
    expect(done.notes.map((note) => note.text).join("\n")).toContain("Done again: Baseline (Measure the network); Endpoints (it builds on \"Baseline\", which changed).");
    for (const draft of [await evaluation(taskId), await evaluation(titled(done, "Baseline").id)]) {
      expect(draft).not.toContain('kind = "rejected"');
      expect(draft).not.toContain("sent back before");
      expect(draft).not.toContain("The plan changed");
    }
    expect(facts().map((one) => one.sentBack)).toEqual([false, false, false, false]);
    expect(reworked(taskId)).toBe(0);
    expect(runsOf(harness.governor.gov.db, verdicts, "dev", clock.now).filter((run) => run.accepted === false)).toEqual([]);
    const jobs = lintJobs();
    expect(jobs.length).toBeGreaterThanOrEqual(4);
    expect(jobs.every((job) => job.first_pass)).toBe(true);
  });

  it("still counts work a check and then a person send back", async () => {
    scripts();
    let refusals = 0;
    driver.script({ dev: lints, checker: ({ offer }) => (offer.task.title === "Baseline" && refusals < 3 ? fail(["The figures are missing.", "No source is named anywhere.", "It measures another service."][refusals++]!) : pass()) });
    const taskId = await started();
    await driver.drain();
    const stuck = titled(await goal(taskId), "Baseline");
    expect(stuck.needs).toMatchObject({ kind: "check" });
    await member.command("task.check", { workspaceId: verdicts, taskId: stuck.id, pass: false, findings: "Use the numbers of last week." });
    const offer = await until("work", "Baseline");
    expect(offer.task.findings.at(-1)).toContain("Use the numbers of last week.");
    await driver.finish(offer);
    await driver.drain();
    expect((await goal(taskId)).state).toBe("done");
    expect(await evaluation(taskId)).toContain('kind = "rejected"');
    expect(await evaluation(taskId)).toContain("This was sent back before and holds no more: Use the numbers of last week.");
    expect(facts().filter((one) => one.sentBack)).toHaveLength(1);
    expect(reworked(taskId)).toBeGreaterThan(0);
  });

  it("does not take findings of work since done again for findings that come back", async () => {
    scripts();
    const same = "The report does not name the source of any of its figures.";
    const verdictsOfBaseline = [fail(same), pass(), fail(same)];
    driver.script({ dev: lints, checker: ({ offer }) => (offer.task.title === "Baseline" ? verdictsOfBaseline.shift() ?? pass() : pass()) });
    const taskId = await started();
    await driver.finish(await until("work", "Baseline"));
    await driver.finish(await until("check", "Baseline"));
    await driver.finish(await until("work", "Baseline"));
    const endpoints = await until("work", "Endpoints");
    await doAgain(taskId, "Measure the network.");
    await driver.finish(endpoints);
    await driver.finish(await until("work", "Baseline"));
    await driver.finish(await until("check", "Baseline"));
    // Another round, not a person: the same words were said of other work.
    expect(titled(await goal(taskId), "Baseline")).toMatchObject({ state: "ready", round: 4, needs: null });
    await stopOpen();
  });
});
