import type { Overview, OverviewWorkspace } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** The Overview: what every workspace the caller belongs to is doing, and never a workspace the caller is not in. */
const clock = testClock();
const restart = 'description = "Restarts one container."\neffect = "privileged"\nneeds = ["bash"]\n[inputs.container]\ntype = "string"\nrequired = true\n';
const plays = {
  signed: 'title = "Signed"\n[[step]]\nid = "write"\nagent = "writer"\napprove = true\ngoal = "Write."\n',
  operate: 'title = "Operate"\n[[step]]\nid = "restart"\nagent = "operator"\ngoal = "Restart."\n',
};
const agents = { writer: {}, planner: {}, operator: { tools: ["deploy.restart"] } };
const microUsd = (n: number) => ({ result: "Written.", usage: { microUsd: n } });
const failing = { outcome: "failed" as const, result: "", failure: { reason: "limit" as const, detail: "Out of turns", infrastructure: false } };

let harness: Harness;
let alpha: { workspaceId: string };
let beta: { workspaceId: string };
let ann: Client;
let bob: Client;
let driver: Driver;
/** How many times the writer ran, by workspace: each run costs 2.5 dollars. */
const writes = new Map<string, number>();

/** A goal started from a Play, run to its first rest and, when `signOff`, signed off by `by`. */
async function goal(by: Client, workspaceId: string, play: string, signOff = false): Promise<string> {
  const { taskId } = await by.command("task.create", { workspaceId, play, inputs: {} });
  await driver.drain();
  if (signOff) await by.command("task.check", { workspaceId, taskId: step(await getTask(by, workspaceId, taskId), "write").id, pass: true });
  return taskId;
}
const day = (offset = 0): string => new Date(clock.now + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  harness = await createHarness({ clock });
  alpha = await makeWorkspace(harness, "Alpha", { agents, tools: { "deploy.restart": restart }, plays, brain: '[limits]\ndaily_spend_usd = 20\n[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\n' });
  beta = await makeWorkspace(harness, "Beta", { agents, tools: { "deploy.restart": restart }, plays });
  ann = await harness.member(alpha.workspaceId, "ann@example.com", "member");
  bob = await harness.member(beta.workspaceId, "bob@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass(), writer: ({ offer }) => { writes.set(offer.workspaceId, (writes.get(offer.workspaceId) ?? 0) + 1); return microUsd(2_500_000); }, planner: () => failing, operator: ({ tool }) => tool("deploy.restart", { container: "db" }).then(() => ({ outcome: "held" as const, result: "Waiting." })) });
});
afterAll(() => harness.close());

describe("overview", () => {
  it("refuses nobody signed in, and an empty instance has no workspaces, no work and, for an admin, a health strip", async () => {
    await expect(harness.anonymous.query("overview", {})).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const empty = await createHarness();
    try {
      const view = await empty.admin.query("overview", {});
      expect(view).toMatchObject({ workspaces: [], needsYou: [], running: [], health: { runnersOnline: 0, runnersTotal: 0, modelsTotal: 0, auditProblem: null } });
    } finally { empty.close(); }
  });

  it("shows a person only the workspaces they belong to, and the health strip only to an instance admin", async () => {
    await goal(ann, alpha.workspaceId, "signed");
    await goal(bob, beta.workspaceId, "signed");
    const mineA = await ann.query("overview", {});
    const mineB = await bob.query("overview", {});
    expect(mineA.workspaces.map((workspace) => workspace.name)).toEqual(["Alpha"]);
    expect(mineB.workspaces.map((workspace) => workspace.name)).toEqual(["Beta"]);
    expect(mineA.needsYou.map((need) => [need.workspaceId, need.workspaceName, need.workspaceSlug])).toEqual([[alpha.workspaceId, "Alpha", expect.any(String)]]);
    expect(mineB.needsYou.every((need) => need.workspaceId === beta.workspaceId)).toBe(true);
    expect(mineA.health).toBeNull();
    expect((await harness.admin.query("overview", {})).workspaces.map((workspace) => workspace.name)).toEqual(["Alpha", "Beta"]);
    expect((await harness.admin.query("overview", {})).health).toMatchObject({ runnersOnline: 1, runnersTotal: 1, auditProblem: null });
    await harness.admin.command("member.set", { workspaceId: beta.workspaceId, email: "ann@example.com", role: "viewer" });
    expect((await ann.query("overview", {})).workspaces.map((workspace) => [workspace.name, workspace.role])).toEqual([["Alpha", "member"], ["Beta", "viewer"]]);
    await harness.admin.command("member.remove", { workspaceId: beta.workspaceId, userId: (await harness.admin.query("members.list", { workspaceId: beta.workspaceId })).members.find((member) => member.email === "ann@example.com")?.userId ?? "" });
  });

  it("counts what needs a person, what runs, what finished and what failed, with the project names and the spend against the cap", async () => {
    await goal(ann, alpha.workspaceId, "signed", true);
    // A goal typed in words is planned first; when the plan cannot be made the goal fails.
    const failed = (await ann.command("task.create", { workspaceId: alpha.workspaceId, goal: "Plan the year" })).taskId;
    await driver.drain();
    expect(await getTask(ann, alpha.workspaceId, failed)).toMatchObject({ state: "failed" });
    const operate = await goal(ann, alpha.workspaceId, "operate");
    // A started goal that nothing waits for is running, even while it only waits for a runner.
    const { taskId: queued } = await ann.command("task.create", { workspaceId: alpha.workspaceId, play: "signed", inputs: {} });

    const view = await ann.query("overview", {});
    const workspace = view.workspaces[0];
    expect(workspace).toMatchObject({ name: "Alpha", role: "member", projects: ["shop"], doneToday: 1, failedToday: 1, running: 1, spend: { capMicroUsd: 20_000_000 } });
    // The sign-off left from the earlier test and the held call need a person; the queued goal is the one that runs.
    expect(workspace?.needsYou).toBe(2);
    expect(workspace?.spend.todayMicroUsd).toBeGreaterThanOrEqual(2_500_000);
    expect(workspace?.lastActivityAt).toBe(clock.now);
    expect(view.needsYou.map((need) => need.needs?.kind).sort()).toEqual(["approval", "sign-off"]);
    const call = view.needsYou.find((need) => need.needs?.kind === "approval");
    expect(call).toMatchObject({ rootId: operate, goalTitle: "Operate", workspaceName: "Alpha", approval: { tool: "deploy.restart", state: "pending", subject: { input: { container: "db" } } } });
    expect(view.needsYou.find((need) => need.needs?.kind === "sign-off")?.approval).toBeNull();
    expect(queued).not.toBe(operate);
    await ann.command("task.stop", { workspaceId: alpha.workspaceId, taskId: queued });
  });

  it("lists a call as soon as it waits, and the attempts running now with their agent, step and age", async () => {
    let seen: Overview | undefined;
    driver.script({ operator: async ({ tool }) => { await tool("deploy.restart", { container: "web" }); seen = await ann.query("overview", {}); return { outcome: "held" as const, result: "Waiting." }; } });
    await goal(ann, alpha.workspaceId, "operate");
    const view = seen as Overview;
    // While the runner still waits for the answer, the call is already something to approve.
    const waiting = view.needsYou.filter((need) => need.approval?.subject.input && JSON.stringify(need.approval.subject.input).includes("web"));
    expect(waiting).toMatchObject([{ needs: { kind: "approval" }, state: "needs_you", goalTitle: "Operate", workspaceName: "Alpha" }]);
    expect(view.running).toMatchObject([{ agent: "operator", kind: "work", workspaceName: "Alpha", goalTitle: "Operate", stepId: "restart", microUsd: 0, startedAt: clock.now }]);
    expect((await ann.query("overview", {})).running).toEqual([]);
  });

  it("keeps 14 whole days with the day a goal finished and what it cost, cut at midnight UTC, and drops what leaves the window", async () => {
    const before = (writes.get(alpha.workspaceId) ?? 0) * 2_500_000;
    clock.now = Date.UTC(2026, 10, 20, 23, 59, 0);
    await goal(ann, alpha.workspaceId, "signed", true);
    clock.advance(2 * 60_000);
    await goal(ann, alpha.workspaceId, "signed", true);
    expect(day()).toBe("2026-11-21");
    const { days, doneToday, spend } = (await ann.query("overview", {})).workspaces[0] as OverviewWorkspace;
    expect(days).toHaveLength(14);
    expect(days.map((entry) => entry.day)).toEqual(Array.from({ length: 14 }, (_, index) => day(index - 13)));
    expect(days.at(-1)).toEqual({ day: "2026-11-21", done: 1, microUsd: 2_500_000 });
    expect(days.at(-2)).toEqual({ day: "2026-11-20", done: 1, microUsd: 2_500_000 });
    // The first goals of the week (the 16th) are still inside the window and have their own day.
    expect(days.find((entry) => entry.day === "2026-11-16")).toMatchObject({ done: 1, microUsd: before });
    expect(doneToday).toBe(1);
    expect(spend.todayMicroUsd).toBe(2_500_000);
    clock.advance(20 * 86_400_000);
    const later = (await ann.query("overview", {})).workspaces[0];
    expect(later).toMatchObject({ doneToday: 0, failedToday: 0, spend: { todayMicroUsd: 0 } });
    expect(later?.days.every((entry) => entry.done === 0 && entry.microUsd === 0)).toBe(true);
  });

  it("tells what happened to tasks lately and every goal that finished in the last hour, for the workspaces the caller sees, never a count cut by how many tasks there are", async () => {
    const taskId = await goal(ann, alpha.workspaceId, "signed", true);
    const view = await ann.query("overview", {});
    expect(view.goalsDone.map((entry) => entry.id)).toContain(taskId);
    expect(view.events.some((event) => event.taskId === taskId && event.type === "task.done" && event.goal)).toBe(true);
    expect(view.events.map((event) => event.id)).toEqual(view.events.map((event) => event.id).sort((a, b) => b - a));
    expect((view.workspaces.find((workspace) => workspace.id === alpha.workspaceId) as OverviewWorkspace).lastHour.done).toBeGreaterThan(0);
    // The goals themselves are counted apart from their tasks: the goal that finished is one goal, however many tasks it had.
    const hour = (view.workspaces.find((workspace) => workspace.id === alpha.workspaceId) as OverviewWorkspace).lastHour;
    expect(hour.goals.done).toBeGreaterThan(0);
    expect((await bob.query("overview", {})).events.every((event) => event.workspaceId === beta.workspaceId)).toBe(true);
  });
});

describe("overview.goals, what Home shows (docs/model.md, \"Where things are in the app\")", () => {
  const mixed = 'title = "Mixed"\n[[step]]\nid = "write"\nagent = "writer"\ngoal = "Write."\n'
    + '[[step]]\nid = "never"\nagent = "writer"\nafter = ["write"]\nwhen = \'steps.write.result == "nothing"\'\ngoal = "Never."\n'
    + '[[step]]\nid = "sign"\nagent = "writer"\nafter = ["never"]\napprove = true\ngoal = "Write the end."\n';
  let own: Harness;
  let home: { workspaceId: string };
  let away: { workspaceId: string };
  let cara: Client;
  let dan: Client;
  let runner: Driver;
  const goalsOf = async (client: Client, workspaceId?: string) => (await client.query("overview", workspaceId ? { workspaceId } : {})).goals;
  const goalOf = async (taskId: string) => (await goalsOf(cara)).find((entry) => entry.taskId === taskId);
  const start = async (play: string): Promise<string> => (await cara.command("task.create", { workspaceId: home.workspaceId, play, inputs: {} })).taskId;

  beforeAll(async () => {
    own = await createHarness({ clock });
    const files = { agents: { writer: {} }, plays: { mixed, signed: plays.signed }, brain: '[healing]\nmode = "off"\n' };
    home = await makeWorkspace(own, "Home", files);
    away = await makeWorkspace(own, "Away", files);
    cara = await own.member(home.workspaceId, "cara@example.com", "member");
    dan = await own.member(away.workspaceId, "dan@example.com", "member");
    runner = await enrolRunner(own, { checker: () => pass(), writer: () => ({ result: "## Summary\n\nThe **report** is written." }) });
  });
  afterAll(() => own.close());

  it("counts as verified only a step a check of its current round passed, never a skipped or an earlier round's one, and says what the goal needs or came to", async () => {
    const taskId = await start("mixed");
    await runner.drain();
    const task = await getTask(cara, home.workspaceId, taskId);
    const asking = await goalOf(taskId);
    expect(asking).toMatchObject({ title: "Mixed", workspaceId: home.workspaceId, state: "needs_you", paused: false, steps: { total: 3, done: 2, verified: 1 }, links: ["verified", "done", "needs_you"] });
    expect(asking?.doing).toEqual({ kind: "needs", taskId: step(task, "sign").id, need: { kind: "sign-off" }, mine: true });
    await cara.command("task.check", { workspaceId: home.workspaceId, taskId: step(task, "sign").id, pass: true });
    await runner.drain();
    expect(await goalOf(taskId)).toMatchObject({ state: "done", steps: { total: 3, done: 3, verified: 2 }, doing: { kind: "result", text: "The report is written." } });
    own.governor.gov.db.prepare("UPDATE tasks SET round = round + 1 WHERE id = ?").run(step(task, "write").id);
    expect((await goalOf(taskId))?.steps).toEqual({ total: 3, done: 3, verified: 1 });
  });

  it("holds twelve goals at most: those that wait for a person first, then those under way, then those that ended in the last two days", async () => {
    const ended = await start("signed");
    await runner.drain();
    const signing = (await getTask(cara, home.workspaceId, ended)).subtasks[0]?.id ?? "";
    await cara.command("task.check", { workspaceId: home.workspaceId, taskId: signing, pass: true });
    clock.advance(1000);
    expect((await goalsOf(cara)).find((entry) => entry.taskId === ended)).toMatchObject({ state: "done" });
    const waiting: string[] = [];
    for (let at = 0; at < 3; at += 1) { waiting.push(await start("signed")); await runner.drain(); clock.advance(1000); }
    const queued: string[] = [];
    for (let at = 0; at < 12; at += 1) { queued.push(await start("signed")); clock.advance(1000); }
    const shown = await goalsOf(cara);
    expect(shown).toHaveLength(12);
    expect(shown.slice(0, 3).map((entry) => entry.taskId)).toEqual([...waiting].reverse());
    // Queued behind one another, each says why it has not started and none reads running.
    expect(shown.slice(3).every((entry) => queued.includes(entry.taskId) && entry.state !== "running" && entry.doing?.kind === "queued")).toBe(true);
    await cara.command("task.steer", { workspaceId: home.workspaceId, taskId: queued.at(-1) as string, paused: true });
    expect((await goalOf(queued.at(-1) as string))?.paused).toBe(true);
    for (const taskId of queued) await cara.command("task.stop", { workspaceId: home.workspaceId, taskId });
    // What ended follows what waits, newest first; after two days only what still waits is left.
    expect((await goalsOf(cara)).map((entry) => entry.state)).toEqual([...Array(3).fill("needs_you"), ...Array(9).fill("stopped")]);
    clock.advance(49 * 3_600_000);
    expect((await goalsOf(cara)).map((entry) => entry.taskId).sort()).toEqual([...waiting].sort());
  });

  it("shows a person the goals of their own workspaces, a public one's only when it alone is asked for, and refuses one they cannot see", async () => {
    const { taskId } = await dan.command("task.create", { workspaceId: away.workspaceId, play: "signed", inputs: {} });
    expect((await goalsOf(cara)).some((entry) => entry.workspaceId === away.workspaceId)).toBe(false);
    await expect(cara.query("overview", { workspaceId: away.workspaceId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await own.admin.command("file.write", { workspaceId: away.workspaceId, files: [{ path: "brain.toml", content: (await own.admin.query("file.read", { workspaceId: away.workspaceId, path: "brain.toml" })).content.replace('name = "Away"\n', 'name = "Away"\nvisibility = "public"\n') }] });
    expect((await goalsOf(cara)).some((entry) => entry.workspaceId === away.workspaceId)).toBe(false);
    const only = await cara.query("overview", { workspaceId: away.workspaceId });
    expect(only.goals.map((entry) => entry.taskId)).toEqual([taskId]);
    expect(only.workspaces.map((workspace) => workspace.name)).toEqual(["Away"]);
    expect(only.health).toBeNull();
    expect((await goalsOf(dan)).map((entry) => entry.taskId)).toEqual([taskId]);
  });

  it("says of each card whether its decision is the caller's, however many wait beyond the fifty it names", async () => {
    const many: string[] = [];
    for (let at = 0; at < 55; at += 1) { many.push(await start("signed")); clock.advance(10); }
    await runner.drain();
    const read = await cara.query("overview", {});
    expect([read.needsYou.length, read.workspaces.find((workspace) => workspace.id === home.workspaceId)!.needsYou >= 55]).toEqual([50, true]);
    expect(read.goals).toHaveLength(12);
    expect(read.goals.every((goal) => goal.doing?.kind === "needs" && goal.doing.mine)).toBe(true);
    for (const taskId of many) await cara.command("task.stop", { workspaceId: home.workspaceId, taskId });
  });

});
