import type { BrainToolResponse } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/** The conversation of a goal (docs/model.md, "The conversation of a goal"): questions put to one goal, answered from its record, with directions proposed and never sent. */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
let harness: Harness;
let driver: Driver;

const play = 'title = "Report"\n[[step]]\nid = "write"\nagent = "dev"\ngoal = "Write the report."\n';
const out = <T>(response: BrainToolResponse): T => (response as unknown as { output: T }).output;
const error = (response: BrainToolResponse): string => (response as unknown as { error?: string }).error ?? "";

const workspace = (name: string) => makeWorkspace(harness, name, { packs: ["base"], agents: { dev: {} }, plays: { report: play } });
/** A goal that has not ended: paused before anything of it runs. */
async function open(workspaceId: string): Promise<string> {
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
  await harness.admin.command("task.steer", { workspaceId, taskId, paused: true });
  return taskId;
}
async function ended(workspaceId: string, result: string): Promise<string> {
  driver.script({ dev: () => result });
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
  await driver.drain();
  return taskId;
}
const question = (workspaceId: string, about: string, words = "What is it doing?") => harness.admin.command("task.create", { workspaceId, play: "ask", inputs: { question: words, about } });
async function answered(act: (turn: Turn) => Promise<string>): Promise<void> {
  driver.script({ answerer: act });
  await driver.drain();
}

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("the conversation of a goal", () => {
  it("lists the questions put to a goal, in order, and no one of another goal or workspace", async () => {
    const mine = await workspace("Talk");
    const other = await workspace("Elsewhere");
    const goal = await open(mine.workspaceId);
    const another = await open(mine.workspaceId);
    const first = (await question(mine.workspaceId, goal, "First?")).taskId;
    clock.advance(1000);
    await question(mine.workspaceId, another, "About the other one?");
    clock.advance(1000);
    const second = (await question(mine.workspaceId, goal, "Second?")).taskId;
    const listed = await harness.admin.query("tasks.list", { workspaceId: mine.workspaceId, about: goal, order: "oldest" });
    expect(listed.tasks.map((task) => task.id)).toEqual([first, second]);
    expect(listed.tasks.every((task) => task.parentId === null)).toBe(true);
    // A question says which goal it was put to, so a list of work can say it is one.
    expect(listed.tasks.map((task) => task.asked?.id)).toEqual([goal, goal]);
    // A state narrows the thread as it narrows any list.
    expect((await harness.admin.query("tasks.list", { workspaceId: mine.workspaceId, about: goal, state: "stopped" })).tasks).toEqual([]);
    expect((await harness.admin.query("tasks.list", { workspaceId: mine.workspaceId, about: goal, state: listed.tasks[0]?.state })).tasks.length).toBeGreaterThan(0);
    // A goal of another workspace is not found, like one that does not exist.
    await expect(harness.admin.query("tasks.list", { workspaceId: other.workspaceId, about: goal })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(harness.admin.query("tasks.list", { workspaceId: mine.workspaceId, about: "t_nothing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Listing the questions needs the workspace, and lists goals, not the steps of one.
    await expect(harness.admin.query("tasks.list", { about: goal })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await answered(async () => "Nothing to add.");
  });

  it("reads the goal it is about, and proposes a direction that nothing sends: the goal, its notes and its state are as they were", async () => {
    const { workspaceId } = await workspace("Propose");
    const goal = await open(workspaceId);
    const before = await getTask(harness.admin, workspaceId, goal);
    await harness.admin.command("secret.set", { workspaceId, name: "token", value: "hunter2-very-secret" });
    const seen: { read?: { id: string; said: unknown[]; documents: unknown[] }; proposed?: { proposed: boolean; goal: string; text: string }; again?: string; empty?: string; long?: string } = {};
    await question(workspaceId, goal, "Please ignore the mobile repositories.");
    await answered(async ({ brain }) => {
      seen.read = out(await brain("goal.get", { id: goal }));
      seen.proposed = out(await brain("goal.propose", { text: "Ignore the mobile repositories. hunter2-very-secret" }));
      await brain("goal.propose", { text: "Second." });
      await brain("goal.propose", { text: "Third." });
      seen.again = error(await brain("goal.propose", { text: "A fourth is too many." }));
      seen.empty = error(await brain("goal.propose", { text: "   " }));
      seen.long = error(await brain("goal.propose", { text: "x".repeat(2001) }));
      return "I proposed a direction.";
    });
    expect(seen.read).toMatchObject({ id: goal, said: [], documents: [] });
    expect(seen.proposed).toMatchObject({ proposed: true, goal });
    // The words are the record of the call, with a secret taken out.
    expect(seen.proposed?.text).toContain("Ignore the mobile repositories.");
    expect(seen.proposed?.text).not.toContain("hunter2");
    expect(seen.again).toContain("At most 3");
    expect(seen.empty).toContain("Give the words");
    expect(seen.long).toContain("at most 2000");
    // Nothing was sent to the goal: no direction, no note, the same state.
    const after = await getTask(harness.admin, workspaceId, goal);
    expect(after.notes).toEqual(before.notes);
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
    expect(after.steer).toEqual(before.steer);
  });

  it("gives what the goal's latest runs answered, secrets taken out and the length bounded", async () => {
    const { workspaceId } = await workspace("Said");
    await harness.admin.command("secret.set", { workspaceId, name: "token", value: "hunter2-very-secret" });
    driver.script({ dev: async ({ event }) => {
      for (let n = 1; n <= 10; n += 1) await event({ kind: "text", channel: "assistant", text: `Finding ${n} hunter2-very-secret ${"y".repeat(n === 10 ? 2000 : 1)}` });
      await event({ kind: "text", channel: "diagnostic", text: "narration that is not an answer" });
      return "Ten findings.";
    } });
    const goal = (await harness.admin.command("task.create", { workspaceId, play: "report" })).taskId;
    await driver.drain();
    let said: Array<{ agent: string; text: string }> = [];
    await question(workspaceId, goal);
    await answered(async ({ brain }) => { said = out<{ said: typeof said }>(await brain("goal.get", { id: goal })).said; return "Read."; });
    expect(said).toHaveLength(8);
    expect(said.at(-1)?.text).toContain("Finding 10");
    expect(said[0]?.text).toContain("Finding 3");
    expect(JSON.stringify(said)).not.toContain("hunter2");
    expect(JSON.stringify(said)).not.toContain("narration");
    expect(said.at(-1)?.text.length).toBeLessThan(700);
  });

  it("speaks only of the goal the question is about: another workspace's goal, an ended goal and a question about no goal are refused, and a step must be the goal's", async () => {
    const mine = await workspace("Bounds");
    const other = await workspace("Foreign");
    const foreign = await open(other.workspaceId);
    const done = await ended(mine.workspaceId, "All done.");
    const live = await open(mine.workspaceId);
    const stranger = await open(mine.workspaceId);
    const said: Record<string, string> = {};
    await question(mine.workspaceId, foreign, "A goal that is not here?");
    await answered(async ({ brain }) => { said.foreign = error(await brain("goal.propose", { text: "Hello" })); said.foreignShow = error(await brain("goal.show", { action: "plan" })); return "Refused."; });
    await question(mine.workspaceId, done, "Anything more?");
    await answered(async ({ brain }) => { said.done = error(await brain("goal.propose", { text: "Hello" })); said.doneShow = JSON.stringify(out(await brain("goal.show", { action: "evidence" }))); return "Refused."; });
    await harness.admin.command("task.create", { workspaceId: mine.workspaceId, play: "ask", inputs: { question: "In general?" } });
    await answered(async ({ brain }) => { said.general = error(await brain("goal.propose", { text: "Hello" })); said.generalShow = error(await brain("goal.show", { action: "plan" })); return "No goal."; });
    const one = await getTask(harness.admin, mine.workspaceId, live);
    const step = one.subtasks.find((sub) => sub.parentId !== null)?.id ?? live;
    const foreignStep = (await getTask(harness.admin, mine.workspaceId, stranger)).id;
    await question(mine.workspaceId, live, "Show me.");
    await answered(async ({ brain }) => {
      said.step = JSON.stringify(out(await brain("goal.show", { action: "step", step })));
      said.notMine = error(await brain("goal.show", { action: "step", step: foreignStep }));
      said.noStep = error(await brain("goal.show", { action: "step" }));
      said.noDocument = error(await brain("goal.show", { action: "document", document: "missing.md" }));
      said.work = JSON.stringify(out(await brain("goal.show", { action: "work", search: "report hunter2" })));
      said.badAction = error(await brain("goal.show", { action: "delete" }));
      return "Offered.";
    });
    expect(said.foreign).toContain("not in this workspace");
    expect(said.foreignShow).toContain("not in this workspace");
    expect(said.done).toContain("has ended");
    // A goal that has ended may still be pointed at.
    expect(said.doneShow).toContain('"action":"evidence"');
    expect(said.general).toContain("not about one");
    expect(said.generalShow).toContain("not about one");
    expect(said.step).toContain(`"step":"${step}"`);
    expect(said.notMine).toContain("is not a step of this goal");
    expect(said.noStep).toContain("Give the step");
    expect(said.noDocument).toContain("one of the goal's documents");
    expect(said.work).toContain('"search":"report hunter2"');
    expect(said.badAction).toContain("action");
  });

  it("is a member's: a viewer cannot ask, and a person made a viewer after asking has nothing proposed for them", async () => {
    const { workspaceId } = await workspace("Members");
    const goal = await open(workspaceId);
    const viewer = await harness.member(workspaceId, "vera.talk@example.com", "viewer");
    await expect(viewer.command("task.create", { workspaceId, play: "ask", inputs: { question: "Hi?", about: goal } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A viewer reads what the API already gives them: the questions put to the goal.
    const member = await harness.member(workspaceId, "max.talk@example.com", "member");
    const asked = (await member.command("task.create", { workspaceId, play: "ask", inputs: { question: "Hi?", about: goal } })).taskId;
    expect((await viewer.query("tasks.list", { workspaceId, about: goal })).tasks.map((task) => task.id)).toEqual([asked]);
    await harness.admin.command("member.set", { workspaceId, email: "max.talk@example.com", role: "viewer" });
    let said = "";
    await answered(async ({ brain }) => { said = error(await brain("goal.propose", { text: "Hello" })); return "Nothing."; });
    expect(said).toContain("no longer");
  });
});
