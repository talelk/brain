import type { BrainToolResponse } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/** Asking about work (docs/model.md): the Play `ask` is answered from the record of its own workspace only, by read-only tools, for a member. */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
let harness: Harness;
let driver: Driver;

const play = 'title = "Report"\n[[step]]\nid = "write"\nagent = "dev"\ngoal = "Write the report."\n';
const answerOf = <T>(response: BrainToolResponse): T => (response as unknown as { output: T }).output;
const refusal = (response: BrainToolResponse): string => (response as unknown as { error?: string }).error ?? "";
interface Listed { goals: Array<{ id: string; title: string; state: string; result: string; link: string }>; withheld?: number }
interface Read { id: string; result: string; link: string; steps: unknown[]; checks: unknown[] }

async function workspace(name: string): Promise<{ workspaceId: string; slug: string }> {
  return makeWorkspace(harness, name, { packs: ["base"], agents: { dev: {} }, plays: { report: play } });
}
/** Runs a goal of the Play `report` to its end with the result the dev agent gives. */
async function report(workspaceId: string, result: string): Promise<string> {
  driver.script({ dev: () => result });
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
  await driver.drain();
  return taskId;
}
const ask = (client: { command: Harness["admin"]["command"] }, workspaceId: string, question = "What did the reports say?") => client.command("task.create", { workspaceId, play: "ask", inputs: { question } });
/** Runs the `answerer` with `act` as its turn and answers what it returned. */
async function answered(act: (turn: Turn) => Promise<string>): Promise<void> {
  driver.script({ answerer: act });
  await driver.drain();
}

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("asking about work", () => {
  it("answers from the goals of its own workspace, naming each with its address; the asking goal itself and another workspace's goals are never read", async () => {
    const mine = await workspace("Reports");
    const other = await workspace("Elsewhere");
    const first = await report(mine.workspaceId, "The dependency check found two advisories.");
    await report(mine.workspaceId, "The backup check found nothing.");
    const foreign = await report(other.workspaceId, "Another workspace's private finding.");
    const seen: { listed?: Listed; read?: Read; refused?: string; missing?: string; own?: string } = {};
    const { taskId } = await ask(harness.admin, mine.workspaceId);
    await answered(async ({ brain }) => {
      seen.listed = answerOf<Listed>(await brain("goal.list", { query: "dependency advisories" }));
      seen.read = answerOf<Read>(await brain("goal.get", { id: first }));
      seen.refused = refusal(await brain("goal.get", { id: foreign }));
      seen.missing = refusal(await brain("goal.get", { id: "t_doesnotexist" }));
      seen.own = refusal(await brain("goal.get", { id: taskId }));
      return `The dependency check found two advisories ([Report](${seen.read.link})).`;
    });
    expect(seen.listed?.goals.map((goal) => goal.id)).toEqual([first]);
    expect(seen.listed?.goals[0]).toMatchObject({ state: "done", result: "The dependency check found two advisories.", link: `/w/${mine.slug}/tasks/${first}` });
    expect(seen.read).toMatchObject({ id: first, link: `/w/${mine.slug}/tasks/${first}` });
    // A goal of another workspace is refused like one that does not exist: its existence is not told.
    expect(seen.refused).toBe(seen.missing?.replace("t_doesnotexist", foreign));
    expect(seen.refused).toContain("has no goal");
    expect(seen.own).toContain("has no goal");
    const done = await getTask(harness.admin, mine.workspaceId, taskId);
    expect(done.state).toBe("done");
    expect(done.result).toContain(`/w/${mine.slug}/tasks/${first}`);
    // Reading changes nothing and the calls are read calls of the record.
    expect((await getTask(harness.admin, mine.workspaceId, first)).state).toBe("done");
  });

  it("bounds what it answers and takes secrets out before cutting", async () => {
    const { workspaceId } = await workspace("Bounded");
    await harness.admin.command("secret.set", { workspaceId, name: "token", value: "hunter2-very-secret" });
    const long = await report(workspaceId, `Leaked hunter2-very-secret. ${"x".repeat(5000)}`);
    for (let i = 0; i < 3; i += 1) await report(workspaceId, `Report ${i}`);
    let listed: Listed | undefined;
    let read: Read | undefined;
    let limited: Listed | undefined;
    await ask(harness.admin, workspaceId);
    await answered(async ({ brain }) => {
      listed = answerOf<Listed>(await brain("goal.list", { query: "hunter2" }));
      read = answerOf<Read>(await brain("goal.get", { id: long }));
      limited = answerOf<Listed>(await brain("goal.list", { limit: 2 }));
      return "Done.";
    });
    expect(listed?.goals).toEqual([]);
    expect(read?.result).not.toContain("hunter2");
    expect(read?.result).toContain("[secret]");
    expect(read?.result.length).toBeLessThan(3100);
    expect(limited?.goals).toHaveLength(2);
    expect(limited?.goals.every((goal) => goal.id !== long || !goal.result.includes("hunter2"))).toBe(true);
  });

  it("is a member's: a viewer cannot start it, and a person made a viewer after asking has nothing read for them", async () => {
    const { workspaceId } = await workspace("Roles");
    await report(workspaceId, "A result.");
    const viewer = await harness.member(workspaceId, "vera.ask@example.com", "viewer");
    await expect(ask(viewer, workspaceId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const member = await harness.member(workspaceId, "max.ask@example.com", "member");
    await ask(member, workspaceId);
    await harness.admin.command("member.set", { workspaceId, email: "max.ask@example.com", role: "viewer" });
    let said = "";
    await answered(async ({ brain }) => {
      said = refusal(await brain("goal.list", {}));
      return "Nothing could be read.";
    });
    expect(said).toContain("no longer");
  });
  it("leaves out, and counts, a goal that holds more than the models answering the question may be sent", async () => {
    const model = (name: string, data: string): string => `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\n${data ? `data = "${data}"\n` : ""}`;
    const { workspaceId } = await makeWorkspace(harness, "Levels", { packs: ["base"], agents: { dev: {} }, plays: { report: play }, brain: `data = "confidential"\n${model("open", "")}${model("trusted", "confidential")}` });
    const secretGoal = await report(workspaceId, "Confidential figures.");
    // The workspace is lowered to what any model may receive: the goal made under the earlier files still holds more.
    const brain = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: brain.replace('data = "confidential"\n', "") }] });
    const open = await report(workspaceId, "Public figures.");
    let listed: Listed | undefined;
    let refused = "";
    await ask(harness.admin, workspaceId);
    await answered(async ({ brain: call }) => {
      listed = answerOf<Listed>(await call("goal.list", {}));
      refused = refusal(await call("goal.get", { id: secretGoal }));
      return "Read what could be read.";
    });
    expect(listed?.goals.map((goal) => goal.id)).toEqual([open]);
    expect(listed?.withheld).toBe(1);
    expect(refused).toContain("more sensitive data");
  });
});
