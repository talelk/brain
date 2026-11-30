import type { Approval, BrainToolResponse, JsonValue, Task, TaskSummary } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { BRAIN_TOOLS, fail, getTask, makeWorkspace, pass, testClock } from "./work";

/**
 * Learning from success (docs/model.md, "When a goal succeeds"): which goals qualify is decided by code, one learning goal a day at most, it
 * writes only skills and the list of skills of the agent that did the work, and nothing activates until an admin approves.
 */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let seen = 0;

const play = 'title = "Report"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "write"\nagent = "dev"\ngoal = "{{what}}"\n';
const agents = { dev: { native: "all" as const, tools: ["memory.search"] }, mute: {}, planner: {}, distiller: { tools: ["workspace.fix", "memory.search"] } };
const SKILL = "---\nname: weekly-report\ndescription: How the weekly report is put together.\n---\n\n1. Read the log.\n2. Count the failures.\n";
const devFile = (extra: string): string => `description = "The dev."\nengine = ["fixture"]\nnative = "all"\ntools = ["memory.search"]\n${extra}[limits]\nspend_usd = 0\n`;
const skill = (extra = 'skills = ["weekly-report"]\n'): JsonValue[] => [{ path: "skills/weekly-report/SKILL.md", content: SKILL }, { path: "agents/dev/agent.toml", content: devFile(extra) }];
/** Work that reads its way through `calls` native calls. */
const busy = (calls: number) => async (turn: Turn): Promise<Reply> => {
  for (let at = 0; at < calls; at += 1) {
    await turn.event({ kind: "native.call", callId: `n-${at}`, name: "read", input: { path: `logs/${at}.txt` } });
    await turn.event({ kind: "native.result", callId: `n-${at}`, ok: true, output: "line" });
  }
  return { result: "The report is written.", usage: { inputTokens: 1000, turns: 1 } };
};

async function workspace(name: string, brain = ""): Promise<{ workspaceId: string; member: Client }> {
  seen += 1;
  const { workspaceId } = await makeWorkspace(harness, name, { agents, plays: { report: play }, brain });
  return { workspaceId, member: await harness.member(workspaceId, `lea${seen}@example.com`, "member") };
}
const start = async (client: Client, workspaceId: string, what: string): Promise<Task> => getTask(client, workspaceId, (await client.command("task.create", { workspaceId, play: "report", inputs: { what } })).taskId);
const learning = async (client: Client, workspaceId: string): Promise<TaskSummary[]> => (await client.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks.filter((task) => task.learns !== undefined);
const pending = async (workspaceId: string): Promise<Approval[]> => [...(await harness.admin.query("approvals.list", { workspaceId, state: "pending" })).approvals];
const content = async (workspaceId: string, path: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path })).content;
beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => pass(), distiller: () => "Nothing worth keeping.", mute: busy(20) });
});
afterAll(() => harness.close());

describe("a goal that succeeds at the first try", () => {
  it("with fifteen calls gets one learning goal with the evidence; the same job is learned from once, and a day starts one", async () => {
    const { workspaceId, member } = await workspace("Learning");
    driver.script({ dev: busy(15) });
    const goal = await start(member, workspaceId, "the weekly");
    await driver.drain();
    const [learn, ...others] = await learning(member, workspaceId);
    expect(others).toEqual([]);
    expect(learn).toMatchObject({ title: "Learn: Report: the weekly", agent: "distiller", state: "done", learns: { id: goal.id, title: "Report: the weekly" } });
    const told = await getTask(member, workspaceId, learn!.id);
    for (const evidence of [goal.id, "15 calls", "logs/14.txt", "agents/dev/agent.toml", "dev's skills list"]) expect(told.goal).toContain(evidence);
    expect(told.createdBy).toBe(`learn:${goal.id}`);
    expect((await getTask(member, workspaceId, goal.id)).learned).toEqual({ taskId: learn!.id, state: "done" });

    driver.script({ planner: () => ({ output: { summary: "One.", tasks: [{ title: "Do", goal: "Write it.", agent: "dev", after: [] }] } }) });
    /** A goal the planner plans, run to its end. */
    const planned = async (what: string): Promise<Task> => {
      const { taskId } = await member.command("task.create", { workspaceId, goal: what });
      await driver.drain();
      await member.command("task.confirm", { workspaceId, taskId });
      await driver.drain();
      return getTask(member, workspaceId, taskId);
    };
    // A second one the same day starts none, whatever the job.
    clock.advance(60_000);
    expect(await planned("Put the monthly report together")).toMatchObject({ state: "done", learned: null });

    // The next day a Play that was learned from is the same job whatever its inputs; another job is learned from.
    clock.advance(86_400_000);
    expect(await start(member, workspaceId, "the daily").then(async (task) => { await driver.drain(); return getTask(member, workspaceId, task.id); })).toMatchObject({ state: "done", learned: null });
    expect(await learning(member, workspaceId)).toHaveLength(1);
    expect((await planned("Count the quarterly failures")).learned).not.toBeNull();
    expect(await learning(member, workspaceId)).toHaveLength(2);
  });

  it("is learned from only when nothing had to be corrected, enough was done and learning is on", async () => {
    const quiet = async (name: string, run: (workspaceId: string, member: Client) => Promise<void>, brain = ""): Promise<void> => {
      const { workspaceId, member } = await workspace(name, brain);
      await run(workspaceId, member);
      expect((await getTask(member, workspaceId, (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 10 })).tasks.at(-1)!.id)).state, name).toBe("done");
      expect(await learning(member, workspaceId), name).toEqual([]);
    };
    await quiet("Short", async (workspaceId, member) => { driver.script({ dev: busy(14) }); await start(member, workspaceId, "short"); await driver.drain(); });
    await quiet("Sent back", async (workspaceId, member) => {
      let checks = 0;
      driver.script({ dev: busy(15), checker: () => ((checks += 1) === 1 ? fail("Say more.") : pass()) });
      await start(member, workspaceId, "sent back");
      await driver.drain();
      driver.script({ checker: () => pass() });
    });
    await quiet("Directed", async (workspaceId, member) => {
      driver.script({ dev: busy(15) });
      const goal = await start(member, workspaceId, "directed");
      await member.command("task.steer", { workspaceId, taskId: goal.id, instruction: "Only the failures." });
      await driver.drain();
      for (const need of (await getTask(member, workspaceId, goal.id)).subtasks) if (need.needs?.kind === "confirm-plan") await member.command("task.confirm", { workspaceId, taskId: goal.id });
      await driver.drain();
    });
    // Work whose calls failed, or that was to do something outside and did not, did not go right, whatever its check says.
    await quiet("Failing", async (workspaceId, member) => {
      driver.script({ dev: async (turn) => { for (let at = 0; at < 20; at += 1) { await turn.event({ kind: "native.call", callId: `n-${at}`, name: "bash", input: {} }); await turn.event({ kind: "native.result", callId: `n-${at}`, ok: false, output: "no" }); } return "Nothing worked."; } });
      await start(member, workspaceId, "failing");
      await driver.drain();
    });
    await quiet("Untold", async (workspaceId, member) => {
      await harness.admin.command("file.write", { workspaceId, files: [{ path: "tools/message.send/tool.toml", content: BRAIN_TOOLS["message.send"]! }, { path: "agents/dev/agent.toml", content: devFile("").replace('tools = ["memory.search"]', 'tools = ["memory.search", "message.send"]') }] });
      driver.script({ dev: async (turn) => { await turn.brain("message.send", { text: "Done." }); return busy(20)(turn); } });
      await start(member, workspaceId, "untold");
      await driver.drain();
    });
    await quiet("Off", async (workspaceId, member) => { driver.script({ dev: busy(15) }); await start(member, workspaceId, "off"); await driver.drain(); }, '[learning]\nmode = "off"\n');
    // The platform's own upkeep is not written down, however well it went.
    await quiet("Upkeep", async (workspaceId, member) => {
      await harness.admin.command("file.write", { workspaceId, files: [
        { path: "agents/syncer/agent.toml", content: devFile("").replace("The dev.", "The syncer.") }, { path: "agents/syncer/prompt.md", content: "You are the syncer.\n" },
        { path: "plays/report.toml", content: play.replace('agent = "dev"', 'agent = "syncer"') },
      ] });
      driver.script({ syncer: busy(15) });
      await start(member, workspaceId, "upkeep");
      await driver.drain();
    });
    // An agent that reads no files could not be given the skill.
    await quiet("Mute", async (workspaceId, member) => {
      await harness.admin.command("file.write", { workspaceId, files: [{ path: "plays/report.toml", content: play.replace('agent = "dev"', 'agent = "mute"') }] });
      await start(member, workspaceId, "mute");
      await driver.drain();
    });
  });

  it("is proposed as a skill and the agent's list of skills, tried on the goal, and added once an admin approves", async () => {
    const { workspaceId, member } = await workspace("Proposing");
    const answers: BrainToolResponse[] = [];
    driver.script({
      // With the skill it costs twice as much and gets nothing better.
      dev: async (turn) => (turn.offer.mocks ? { result: "The report is written.", usage: { inputTokens: 2000, turns: 1 } } : busy(16)(turn)),
      distiller: async (turn) => {
        if (turn.offer.act) {
          expect(await turn.post<BrainToolResponse>("brain-tool", { callId: turn.offer.act.callId, tool: turn.offer.act.tool, input: turn.offer.act.input })).toMatchObject({ state: "done" });
          return "Committed.";
        }
        if (turn.offer.task.findings.length > 0) return "Kept.";
        const send = async (files: JsonValue[], more: Record<string, JsonValue> = {}) => answers.push(await turn.brain("workspace.fix", { files, message: "Keep how the report is made", why: "It took 16 calls to find the way.", ...more }));
        await send([{ path: "agents/dev/prompt.md", content: "Do less.\n" }]);
        await send([{ path: "brain.toml", content: 'name = "x"\n' }]);
        await send([{ path: "agents/dev/agent.toml", content: devFile("") }]);
        await send([skill()[0]!, { path: "agents/dev/agent.toml", content: devFile('skills = ["weekly-report"]\n').replace("The dev.", "The best dev.") }]);
        await send([...skill(), { path: "agents/mute/agent.toml", content: devFile("") }]);
        await send([...skill(), { path: "memory/eval-mine.md", content: "---\ntype: Evaluation\ntitle: M\n---\n\n```toml\ndescription = \"d\"\nkind = \"success-cheap\"\nagent = \"dev\"\ngoal = \"g\"\n```\n" }]);
        await send(skill(), { task: "t_x" });
        await send(skill());
        return { outcome: "held", result: "Proposed." };
      },
    });
    const goal = await start(member, workspaceId, "the daily");
    for (let turn = 0; turn < 20 && answers.length < 8; turn += 1) await driver.step();
    expect(answers.map((answer) => answer.state)).toEqual([...Array<string>(7).fill("failed"), "pending"]);
    const said = answers.map((answer) => (answer.state === "failed" ? answer.error : ""));
    expect(said[0]).toContain("only files under skills/<name>/");
    expect(said[1]).toContain("not a file you may change");
    expect(said[2]).toContain("proposes a skill");
    expect(said[3]).toContain('changes only "skills"');
    expect(said[4]).toContain("not a file you may change");
    expect(said[5]).toContain("not a file you may change");
    expect(said[6]).toContain("only for the task that heals");

    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "running", cases: [{ name: "eval-source-task", source: "succeeded", before: { state: "passed", recorded: true, tokens: 1000 } }] });
    // A member is not asked to allow a change of the workspace's files.
    await expect(member.command("approval.decide", { workspaceId, approvalId: approval!.id, decision: "approve", subjectDigest: approval!.subjectDigest })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await driver.drain();
    const [tried] = await pending(workspaceId);
    expect(tried!.evaluation).toMatchObject({ verdict: "regressed", causes: ["cost"] });
    // Nothing activates by itself.
    await expect(content(workspaceId, "skills/weekly-report/SKILL.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await harness.admin.command("approval.decide", { workspaceId, approvalId: tried!.id, decision: "approve", subjectDigest: tried!.subjectDigest, reason: "The first run of a skill reads it." });
    await driver.drain();
    expect(await content(workspaceId, "skills/weekly-report/SKILL.md")).toBe(SKILL);
    expect((await harness.admin.query("workspace.get", { workspaceId })).snapshot.agents["dev"]?.skills).toEqual(["weekly-report"]);
    expect((await harness.admin.query("file.read", { workspaceId, path: "skills/weekly-report/SKILL.md" })).lastCommit?.message).toBe("Keep how the report is made");
    expect((await getTask(member, workspaceId, goal.id)).state).toBe("done");
    expect((await learning(member, workspaceId))[0]!.state).toBe("done");
  });
});
