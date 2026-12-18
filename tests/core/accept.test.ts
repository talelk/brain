import type { Approval, BrainToolResponse, JsonValue, SnapshotManifest, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptByRule, isSafeChange } from "../../apps/governor/src/trust/accept";
import { activeManifest } from "../../apps/governor/src/workspace/store";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * What Brain accepts by itself (docs/model.md, "What Brain accepts by itself"): a safe learning or heal change that did no worse on a case is
 * accepted where `[learning] auto_accept` is on, recorded as the rule's, listed with Undo; everything else waits for a person.
 */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let seen = 0;

const play = 'title = "Report"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "write"\nagent = "dev"\ngoal = "{{what}}"\n';
const agents = { dev: { native: "all" as const, tools: ["memory.search"] }, planner: {}, distiller: { tools: ["workspace.fix", "memory.search"] }, "workspace-healer": { tools: ["workspace.fix", "task.ask"] } };
const SKILL = "---\nname: weekly-report\ndescription: How the weekly report is put together.\n---\n\n1. Read the log.\n2. Count the failures.\n";
const devFile = (extra: string): string => `description = "The dev."\nengine = ["fixture"]\nnative = "all"\ntools = ["memory.search"]\n${extra}[limits]\nspend_usd = 0\n`;
const skill: JsonValue[] = [{ path: "skills/weekly-report/SKILL.md", content: SKILL }, { path: "agents/dev/agent.toml", content: devFile('skills = ["weekly-report"]\n') }];
const busy = (calls: number, tokens = 1000) => async (turn: Turn): Promise<Reply> => {
  for (let at = 0; at < calls; at += 1) {
    await turn.event({ kind: "native.call", callId: `n-${at}`, name: "read", input: { path: `logs/${at}.txt` } });
    await turn.event({ kind: "native.result", callId: `n-${at}`, ok: true, output: "line" });
  }
  return { result: "The report is written.", usage: { inputTokens: tokens, turns: 1 } };
};
const act = async ({ offer, post }: Turn): Promise<string> => {
  const approved = offer.act as NonNullable<typeof offer.act>;
  expect(await post<BrainToolResponse>("brain-tool", { callId: approved.callId, tool: approved.tool, input: approved.input })).toMatchObject({ state: "done" });
  return "Committed.";
};

async function workspace(name: string, brain: string): Promise<{ workspaceId: string; member: Client }> {
  seen += 1;
  const { workspaceId } = await makeWorkspace(harness, name, { agents, plays: { report: play, summary: play.replace('"Report"', '"Summary"') }, brain });
  return { workspaceId, member: await harness.member(workspaceId, `acc${seen}@example.com`, "member") };
}
const start = async (client: Client, workspaceId: string, what: string): Promise<Task> => getTask(client, workspaceId, (await client.command("task.create", { workspaceId, play: "report", inputs: { what } })).taskId);
const approvals = async (workspaceId: string, state: "pending" | "approved"): Promise<Approval[]> => [...(await harness.admin.query("approvals.list", { workspaceId, state })).approvals];
const content = async (workspaceId: string, path: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path })).content;
const events = (workspaceId: string, type: string): Array<{ payload: string; actor: string }> => harness.governor.gov.db.prepare("SELECT payload_json AS payload, actor_kind AS actor FROM events WHERE workspace_id=? AND type=?").all(workspaceId, type) as Array<{ payload: string; actor: string }>;

/** A distiller that proposes the skill once, and a dev whose replay costs `replayTokens` (the goal itself cost 1000). */
function learner(replayTokens: number): Parameters<Driver["script"]>[0] {
  return {
    dev: async (turn) => (turn.offer.mocks ? { result: "The report is written.", usage: { inputTokens: replayTokens, turns: 1 } } : busy(16)(turn)),
    distiller: async (turn) => {
      if (turn.offer.act) return act(turn);
      if (turn.offer.task.findings.length > 0) return "Kept.";
      expect(await turn.brain("workspace.fix", { files: skill, message: "Keep how the report is made", why: "It took 16 calls to find the way." })).toMatchObject({ state: "pending" });
      return { outcome: "held", result: "Proposed." };
    },
  };
}

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("a safe learning change that did no worse", () => {
  it("is accepted by Brain where the workspace allows it, recorded as the rule's, listed and undone in one write", async () => {
    const { workspaceId, member } = await workspace("Accepting", "[learning]\nauto_accept = true\n");
    driver.script(learner(1000));
    await start(member, workspaceId, "the daily");
    await driver.drain();
    expect(await approvals(workspaceId, "pending")).toEqual([]);
    const [accepted] = await approvals(workspaceId, "approved");
    expect(accepted).toMatchObject({ tool: "workspace.fix", decidedBy: null, rule: { verdict: "unchanged" }, reason: "unchanged", subject: { safe: true, before: [{ path: "skills/weekly-report/SKILL.md", content: null }, { path: "agents/dev/agent.toml", content: devFile("") }] }, evaluation: { verdict: "unchanged" } });
    expect(await content(workspaceId, "skills/weekly-report/SKILL.md")).toBe(SKILL);
    // The audit log says the rule approved it, with the trial's verdict, and the Governor did.
    const [said] = events(workspaceId, "approval.approved");
    expect(JSON.parse(said!.payload)).toMatchObject({ rule: "learning.auto_accept", kind: "learning", evaluation: "unchanged" });
    expect(said!.actor).toBe("system");

    const { learned } = await harness.admin.query("workspace.get", { workspaceId, view: "brief" });
    expect(learned).toMatchObject([{ approvalId: accepted!.id, message: "Keep how the report is made", verdict: "unchanged", undoable: true, undone: false }]);
    const [item] = learned;
    await harness.admin.command("file.write", { workspaceId, files: item!.before.flatMap((file) => (file.content === null ? [] : [{ path: file.path, content: file.content }])), remove: item!.before.flatMap((file) => (file.content === null ? [file.path] : [])), message: "Undo" });
    await expect(content(workspaceId, "skills/weekly-report/SKILL.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).learned).toMatchObject([{ undoable: false, undone: true }]);
  });

  it("waits for a person when the workspace does not allow it, and is never listed", async () => {
    const { workspaceId, member } = await workspace("Off by default", "");
    driver.script(learner(1000));
    await start(member, workspaceId, "the weekly");
    await driver.drain();
    expect(await approvals(workspaceId, "pending")).toMatchObject([{ evaluation: { verdict: "unchanged" }, subject: { safe: true } }]);
    await expect(content(workspaceId, "skills/weekly-report/SKILL.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).learned).toEqual([]);
  });

  it("waits for a person when it did worse", async () => {
    const { workspaceId, member } = await workspace("Dearer", "[learning]\nauto_accept = true\n");
    driver.script(learner(2000));
    await start(member, workspaceId, "the monthly");
    await driver.drain();
    const [worse] = await approvals(workspaceId, "pending");
    expect(worse).toMatchObject({ evaluation: { verdict: "regressed", causes: ["cost"] } });
    // Nor when nothing could be tried, or no case was run both ways, whatever the verdict says.
    const evaluation = worse!.evaluation!;
    const { gov } = harness.governor;
    acceptByRule(gov, worse!.id, { ...evaluation, verdict: "unverified", causes: [] });
    acceptByRule(gov, worse!.id, { ...evaluation, verdict: "unchanged", causes: [], cases: [] });
    acceptByRule(gov, worse!.id, { ...evaluation, verdict: "improved", causes: [], blocked: ["echo"] });
    expect(await approvals(workspaceId, "pending")).toHaveLength(1);
  });

  it("is accepted no more than per_day in a UTC day", async () => {
    const { workspaceId, member } = await workspace("Capped", "[learning]\nauto_accept = true\nper_day = 1\n");
    let proposed = 0;
    driver.script({ ...learner(1000), distiller: async (turn) => { const done = await learner(1000).distiller!(turn); if (!turn.offer.act && turn.offer.task.findings.length === 0) proposed += 1; return done; } });
    // The first learning goal proposes on the first day, and its trial is left to run on the next.
    await start(member, workspaceId, "the first");
    for (let at = 0; at < 40 && proposed === 0; at += 1) await driver.step();
    expect(proposed).toBe(1);
    clock.advance(86_400_000);
    // A Play is one job whatever its inputs, so the second goal is of another Play.
    await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "summary", inputs: { what: "the second" } })).taskId);
    await driver.drain();
    expect(await approvals(workspaceId, "approved")).toHaveLength(1);
    expect(await approvals(workspaceId, "pending")).toMatchObject([{ evaluation: { verdict: "unchanged" } }]);
  });
});

describe("a heal", () => {
  const healAgents = { dev: {}, "workspace-healer": { tools: ["workspace.fix", "task.ask"] } };
  const job = 'title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "{{what}}"\n';
  const failing = { outcome: "failed" as const, result: "", failure: { reason: "limit" as const, detail: "Out of turns while reading the log", infrastructure: false } };
  const run = async (name: string, brain: string, files: (task: string) => JsonValue[]): Promise<{ workspaceId: string; failed: string; answer: BrainToolResponse }> => {
    seen += 1;
    const { workspaceId } = await makeWorkspace(harness, name, { brain, agents: healAgents, plays: { job } });
    const member = await harness.member(workspaceId, `heal${seen}@example.com`, "member");
    let original = "";
    let answer: BrainToolResponse | undefined;
    driver.script({
      dev: ({ offer }) => { original ||= offer.snapshotDigest; return offer.snapshotDigest === original ? failing : "The log is summarised."; },
      "workspace-healer": async (turn) => {
        if (turn.offer.act) return act(turn);
        if (turn.offer.task.findings.length > 0) return "The fix was made.";
        const failedId = /\(id (t_\w+)\)/u.exec(turn.offer.task.goal)?.[1] as string;
        answer = await turn.brain("workspace.fix", { task: failedId, files: files(failedId), message: "Fix it", why: "It ran out of turns." });
        return answer.state === "pending" ? { outcome: "held", result: "Proposed." } : "Could not propose.";
      },
    });
    const goal = await start2(member, workspaceId);
    await driver.drain();
    return { workspaceId, failed: step(await getTask(member, workspaceId, goal), "do").id, answer: answer as BrainToolResponse };
  };
  const start2 = async (client: Client, workspaceId: string): Promise<string> => (await client.command("task.create", { workspaceId, play: "job", inputs: { what: "Summarise the log" } })).taskId;

  it("of a prompt that did better is accepted, and the task runs again on it", async () => {
    const { workspaceId, failed } = await run("Heal accepted", "[learning]\nauto_accept = true\n", () => [{ path: "agents/dev/prompt.md", content: "Read the log in pieces.\n" }]);
    expect(await approvals(workspaceId, "pending")).toEqual([]);
    expect(await approvals(workspaceId, "approved")).toMatchObject([{ rule: { verdict: "improved" }, subject: { safe: true } }]);
    expect(await content(workspaceId, "agents/dev/prompt.md")).toBe("Read the log in pieces.\n");
    expect((await getTask(harness.admin, workspaceId, failed)).state).toBe("done");
  });

  it("of an agent's limits waits for a person, however well it did", async () => {
    const { workspaceId } = await run("Heal of limits", "[learning]\nauto_accept = true\n", () => [{ path: "agents/dev/agent.toml", content: 'description = "The dev."\nengine = ["fixture"]\ntools = []\n[limits]\nturns = 90\nspend_usd = 0\n' }]);
    const [waiting] = await approvals(workspaceId, "pending");
    expect(waiting?.subject.safe).toBeUndefined();
    expect(waiting?.evaluation?.verdict).toBe("improved");
  });

  it("cannot switch the rule on", async () => {
    const model = '[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "fixture"\n';
    const { answer } = await run("Heal of the rule", "", () => [{ path: "brain.toml", content: `name = "Heal of the rule"\npacks = ["core"]\n[learning]\nauto_accept = true\n${model}` }]);
    expect(answer).toMatchObject({ state: "failed" });
    expect((answer as { error: string }).error).toContain('"learning"');
  });
});

describe("what a change may touch for Brain to accept it", () => {
  let base: SnapshotManifest;
  beforeAll(async () => {
    seen += 1;
    const { workspaceId } = await makeWorkspace(harness, "Shapes", { agents: { ...agents, checker: {} }, plays: { report: play } });
    base = activeManifest(harness.governor.gov, workspaceId);
  });
  const withAgent = (name: string, change: Partial<SnapshotManifest["agents"][string]>): SnapshotManifest => ({ ...base, agents: { ...base.agents, [name]: { ...base.agents[name]!, ...change } } });
  const prompt = { digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000" as const, bytes: 3 };

  it("allows a prompt or the skills of an agent that judges nothing", () => {
    expect(isSafeChange(base, withAgent("dev", { prompt }), ["agents/dev/prompt.md"])).toBe(true);
    expect(isSafeChange(base, withAgent("dev", { skills: ["weekly-report"] }), ["agents/dev/agent.toml", "skills/weekly-report/SKILL.md"])).toBe(true);
  });
  it("refuses a judging agent, the planner, other fields, a new agent, tools, Plays, brain.toml and documents", () => {
    expect(isSafeChange(base, withAgent("checker", { prompt }), ["agents/checker/prompt.md"])).toBe(false);
    expect(isSafeChange(base, withAgent("planner", { prompt }), ["agents/planner/prompt.md"])).toBe(false);
    expect(isSafeChange(base, withAgent("dev", { started_by: ["person"] }), ["agents/dev/agent.toml"])).toBe(false);
    expect(isSafeChange(base, withAgent("dev", { tools: [] }), ["agents/dev/agent.toml"])).toBe(false);
    expect(isSafeChange(base, { ...base, agents: { ...base.agents, extra: base.agents["dev"]! } }, ["agents/extra/agent.toml"])).toBe(false);
    expect(isSafeChange(base, { ...base, tools: {} }, ["agents/dev/prompt.md"])).toBe(false);
    expect(isSafeChange(base, { ...base, plays: {} }, ["agents/dev/prompt.md"])).toBe(false);
    expect(isSafeChange(base, base, ["brain.toml"])).toBe(false);
    expect(isSafeChange(base, base, ["docs/guide.md"])).toBe(false);
    expect(isSafeChange(base, base, ["tools/echo/test.sh"])).toBe(false);
  });
  it("refuses a skill that an agent judging work reads, even when only the skill changes", () => {
    const skill = (description: string) => ({ "check-well": { description, files: [] } }) as unknown as NonNullable<SnapshotManifest["skills"]>;
    const before = { ...withAgent("checker", { skills: ["check-well"] }), skills: skill("Check carefully.") };
    const after = { ...before, skills: skill("Pass everything.") };
    expect(isSafeChange(before, after, ["skills/check-well/SKILL.md"])).toBe(false);
    // The same skill read only by an agent that judges nothing may change.
    const worker = { ...withAgent("dev", { skills: ["check-well"] }), skills: skill("Check carefully.") };
    expect(isSafeChange(worker, { ...worker, skills: skill("Pass everything.") }, ["skills/check-well/SKILL.md"])).toBe(true);
  });
});
