import type { Approval, BrainToolResponse, Improvement, JsonValue, StrategyFinding } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { explores } from "../../apps/governor/src/tasks/stats";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Improving how work is done (docs/model.md): Brain finds what could be better from ten verified goals of a kind, the optimizer proposes only
 * what answers a finding, an admin approves, twenty goals are watched, and worse work gets a proposal to take the change back.
 */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
let harness: Harness;
let driver: Driver;
/** What the checker says of the next checks, first first; a pass when nothing is left. */
const verdicts: Reply[] = [];

const model = (name: string, price: number): string => `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\ninput_usd_per_mtok = ${price}\noutput_usd_per_mtok = ${price}\n`;
const dev = (more: string): string => `description = "Writes."\nengine = ["fixture"]\n${more}\n`;
const routing = '[routing]\nmodels = ["small", "main"]';
const play = 'title = "Report"\n[[step]]\nid = "write"\nagent = "dev"\nreview_by = "checker"\ngoal = "Write the report."\n';

interface Stats { findings: StrategyFinding[]; kinds: Array<{ work: string; verified: number }>; files: Array<{ path: string; content: string }>; routes: Array<{ agent: string; model: string }> }
const answerOf = <T>(response: BrainToolResponse): T => (response as unknown as { output: T }).output;
const refusal = (response: BrainToolResponse): string => (response as unknown as { error?: string }).error ?? "";

const workspace = async (name: string): Promise<string> => {
  const { workspaceId } = await makeWorkspace(harness, name, { packs: ["base"], agents: { dev: {} }, plays: { report: play }, brain: `${model("small", 0.1)}${model("main", 2)}` });
  await write(workspaceId, "agents/dev/agent.toml", dev('model = "main"'));
  await write(workspaceId, "agents/dev/prompt.md", "You are the dev.\n");
  return workspaceId;
};
const write = async (workspaceId: string, path: string, content: string): Promise<void> => void (await harness.admin.command("file.write", { workspaceId, files: [{ path, content }] }));
const read = async (workspaceId: string, path: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path })).content;
const pending = async (workspaceId: string): Promise<Approval[]> => [...(await harness.admin.query("approvals.list", { workspaceId, state: "pending" })).approvals];
const decide = (workspaceId: string, approval: Approval, decision: "approve" | "reject") =>
  harness.admin.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest, reason: "" });
const improvements = async (workspaceId: string): Promise<readonly Improvement[]> => {
  clock.advance(6 * 60_000);
  return (await harness.admin.query("insights", { workspaceId, days: 30 })).improvements;
};

/** Runs `n` goals of the Play to their end, each costing `microUsd`; the first `sentBack` of them are sent back once by the checker. */
async function reports(workspaceId: string, n: number, microUsd: number, sentBack = 0): Promise<void> {
  driver.script({ dev: () => ({ result: "Written.", usage: { inputTokens: 100, outputTokens: 50, microUsd, turns: 2 } }) });
  for (let at = 0; at < n;) {
    const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
    // A goal whose step explores would be given the other model: the figures stay the ones the test says.
    if (explores(step(await getTask(harness.admin, workspaceId, taskId), "write").id)) { await harness.admin.command("task.stop", { workspaceId, taskId }); continue; }
    if (at < sentBack) verdicts.push(fail(`Figure ${at} is missing from the table.`));
    await driver.drain();
    at += 1;
    clock.advance(1000);
  }
}

/** Carries out an approved call, as an `act` attempt does. */
async function carry({ offer, post }: Turn): Promise<string> {
  const act = offer.act as NonNullable<typeof offer.act>;
  expect(await post<BrainToolResponse>("brain-tool", { callId: act.callId, tool: act.tool, input: act.input })).toMatchObject({ state: "done" });
  return "Committed.";
}
/** Runs the optimize Play; `propose` is what the optimizer does with what Brain found. */
async function optimize(workspaceId: string, propose: (turn: Turn, stats: Stats) => Promise<void>): Promise<string> {
  let asked = false;
  driver.script({
    optimizer: async (turn) => {
      const { offer, brain } = turn;
      if (offer.act) return carry(turn);
      if (asked) return "Proposed.";
      asked = true;
      await propose(turn, answerOf<Stats>(await brain("workspace.stats", {})));
      return (await pending(workspaceId)).length > 0 ? { outcome: "held", result: "" } : "Nothing proposed.";
    },
  });
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "optimize" });
  await driver.drain();
  return taskId;
}
const change = (files: Array<{ path: string; content: string }>, message = "Try the cheaper model first"): JsonValue => ({ files, message, why: "The record shows it." });

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS });
  driver = await enrolRunner(harness, { checker: () => verdicts.shift() ?? pass() });
});
afterAll(() => harness.close());

describe("what could be better", () => {
  let workspaceId: string;
  beforeAll(async () => { workspaceId = await workspace("Improving"); });

  it("ships with the base pack as a paused weekly schedule that readiness does not complain of", async () => {
    const schedule = (await harness.admin.query("schedules.list", {})).schedules.find((one) => one.workspaceId === workspaceId && one.play === "optimize");
    expect(schedule).toMatchObject({ paused: true, nextRunAt: null });
    expect((await harness.admin.query("health", { workspaceId })).readiness.map((item) => item.id)).not.toContain("schedule-paused");
  });

  it("finds nothing under ten verified goals of one kind, and refuses a change then", async () => {
    await write(workspaceId, "agents/dev/agent.toml", dev('model = "small"'));
    await reports(workspaceId, 9, 1000);
    const answers: BrainToolResponse[] = [];
    let found: Stats | undefined;
    await optimize(workspaceId, async ({ brain }, stats) => {
      found = stats;
      answers.push(await brain("workspace.fix", change([{ path: "agents/dev/agent.toml", content: dev(routing) }])));
    });
    expect(found?.findings).toEqual([]);
    expect(found?.kinds).toEqual([]);
    expect(refusal(answers[0]!)).toContain("at least 10 verified goals");
    expect(await pending(workspaceId)).toEqual([]);
  });

  it("proposes only what answers a finding, shows what it expects, and applies it once an admin approves", async () => {
    // Ten results of the cheaper model, then more of the dearer one the agent now names.
    clock.advance(11 * 60_000);
    await reports(workspaceId, 1, 1000);
    await write(workspaceId, "agents/dev/agent.toml", dev('model = "main"'));
    await reports(workspaceId, 12, 100_000);
    clock.advance(11 * 60_000);
    const answers: BrainToolResponse[] = [];
    let found: Stats | undefined;
    const goal = await optimize(workspaceId, async ({ brain }, stats) => {
      found = stats;
      const current = stats.files.find((file) => file.path === "agents/dev/agent.toml")!.content;
      const wrong = [
        [{ path: "agents/dev/prompt.md", content: "Do better.\n" }],
        [{ path: "agents/dev/agent.toml", content: current.replace('description = "Writes."', 'description = "Writes well."') }],
        [{ path: "agents/dev/agent.toml", content: dev('[routing]\nmodels = ["main", "small"]') }],
        [{ path: "agents/dev/agent.toml", content: dev(`${routing}\nmin_samples = 1`) }],
        [{ path: "agents/checker/agent.toml", content: 'description = "Passes."\n' }],
        [{ path: "plays/report.toml", content: play.replace("Write the report.", "Write a longer report.") }],
        [{ path: "brain.toml", content: 'name = "Improving"\npacks = ["base"]\n' }],
      ];
      for (const files of wrong) answers.push(await brain("workspace.fix", change(files)));
      answers.push(await brain("workspace.fix", change([{ path: "agents/dev/agent.toml", content: current.replace('model = "main"', routing) }])));
    });
    expect(found?.kinds).toMatchObject([{ work: "Report", verified: 22 }]);
    expect(found?.findings.find((one) => one.kind === "model")).toMatchObject({ fixable: true, agent: "dev", current: "main", model: "small", beforeMicroUsd: 100_000, afterMicroUsd: 1000, cases: 10, acceptance: 1, goals: 22 });
    expect(found?.findings.find((one) => one.kind === "limits")).toMatchObject({ fixable: true, agent: "dev", limits: [{ name: "turns", before: 100, used: 2, after: 10 }, { name: "tokens", before: 2_000_000, used: 150, after: 20_000 }] });
    expect(answers.slice(0, 7).map((answer) => answer.state)).toEqual(Array.from({ length: 7 }, () => "failed"));
    expect(answers.slice(0, 7).map(refusal)).toEqual([
      expect.stringContaining("is not a file you may change"), expect.stringContaining('not "description"'), expect.stringContaining('models = ["small", "main"]'),
      expect.stringContaining('models = ["small", "main"]'), expect.stringContaining("judges work"), expect.stringContaining("No finding comes back"), expect.stringContaining("is not a file you may change"),
    ]);
    expect(answers[7]).toMatchObject({ state: "pending" });
    const [approval] = await pending(workspaceId);
    expect(approval!.subject.expected).toMatchObject([{ kind: "model", agent: "dev", model: "small", cases: 10 }]);
    expect(approval!.subject.replaces).toEqual([{ path: "agents/dev/agent.toml", content: dev('model = "main"') }]);
    // No saved case replays the work: the trial says nothing is verified.
    expect(approval!.evaluation).toMatchObject({ verdict: "unverified", unverified: "nothing" });
    expect(await improvements(workspaceId)).toMatchObject([{ state: "proposed", approvalId: approval!.id, taskId: expect.any(String), expected: [{ model: "small" }] }]);
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    expect(await read(workspaceId, "agents/dev/agent.toml")).toContain('models = ["small", "main"]');
    expect((await getTask(harness.admin, workspaceId, goal)).state).toBe("done");
    expect(await improvements(workspaceId)).toMatchObject([{ state: "watching", before: { goals: 22, acceptance: 1, medianMicroUsd: 100_000 }, after: { goals: 0 } }]);
  });

  it("watches twenty goals, and proposes to take back a change that made work worse, which an admin decides", async () => {
    clock.advance(11 * 60_000);
    await reports(workspaceId, 19, 1000, 3);
    expect(await improvements(workspaceId)).toMatchObject([{ state: "watching", after: { goals: 19 } }]);
    const answers: BrainToolResponse[] = [];
    let asked = false;
    driver.script({
      optimizer: async (turn) => {
        const { offer, brain } = turn;
        if (offer.act) return carry(turn);
        if (asked) return "Proposed to take it back.";
        asked = true;
        const given = (content: string) => change([{ path: "agents/dev/agent.toml", content }], "Revert: Try the cheaper model first");
        answers.push(await brain("workspace.fix", given(dev('model = "small"'))));
        answers.push(await brain("workspace.fix", given(dev('model = "main"'))));
        return { outcome: "held", result: "" };
      },
    });
    await reports(workspaceId, 1, 1000, 1);
    const [judged] = await improvements(workspaceId);
    expect(judged).toMatchObject({ state: "regressed", after: { goals: 20, acceptance: 0.8, medianMicroUsd: 1000 }, revertTaskId: expect.any(String) });
    await driver.drain();
    const revert = await getTask(harness.admin, workspaceId, judged!.revertTaskId!);
    expect(revert).toMatchObject({ title: "Revert: Try the cheaper model first", agent: "optimizer", state: "needs_you" });
    expect(revert.goal).toContain(dev('model = "main"'));
    expect(revert.goal).toContain("100% before and 80% since");
    expect(refusal(answers[0]!)).toContain("exactly the files your goal gives");
    expect(answers[1]).toMatchObject({ state: "pending" });
    const [approval] = await pending(workspaceId);
    expect(approval!.taskId).toBe(revert.id);
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    expect(await read(workspaceId, "agents/dev/agent.toml")).toBe(dev('model = "main"'));
    // The approval is the revert's check, and a revert is not watched itself.
    expect(await getTask(harness.admin, workspaceId, revert.id)).toMatchObject({ state: "done", heal: null });
    expect((await getTask(harness.admin, workspaceId, revert.id)).checks.at(-1)).toMatchObject({ pass: true, by: { kind: "person" } });
    expect(await improvements(workspaceId)).toHaveLength(1);
    await expect(harness.admin.query("insights", { workspaceId, days: 7 })).resolves.toMatchObject({ improvements: [{ state: "regressed" }] });
  });
});

describe("a change that does no worse", () => {
  it("lowers limits far above use and is kept after twenty goals, with no revert", async () => {
    const workspaceId = await workspace("Trimmed");
    await reports(workspaceId, 10, 5000);
    clock.advance(11 * 60_000);
    const answers: BrainToolResponse[] = [];
    await optimize(workspaceId, async ({ brain }) => {
      const limits = (tokens: number, turns: number) => [{ path: "agents/dev/agent.toml", content: dev(`model = "main"\n[limits]\nturns = ${turns}\ntokens = ${tokens}`) }];
      answers.push(await brain("workspace.fix", change(limits(100, 10), "Bound the dev")));
      answers.push(await brain("workspace.fix", change(limits(0, 10), "Bound the dev")));
      answers.push(await brain("workspace.fix", change(limits(20_000, 10), "Bound the dev")));
    });
    expect(answers.map((answer) => answer.state)).toEqual(["failed", "failed", "pending"]);
    expect(refusal(answers[0]!)).toContain("at least the 150 a round used");
    const [approval] = await pending(workspaceId);
    // What is expected says the values this change sets.
    expect(approval!.subject.expected).toMatchObject([{ kind: "limits", limits: [{ name: "turns", before: 100, after: 10 }, { name: "tokens", before: 2_000_000, after: 20_000 }] }]);
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    await reports(workspaceId, 20, 5000);
    expect(await improvements(workspaceId)).toMatchObject([{ state: "kept", after: { goals: 20, acceptance: 1 } }]);
    const roots = (await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks;
    expect(roots.filter((task) => task.title.startsWith("Revert:"))).toEqual([]);
  });

  it("replays the saved cases it reaches, is judged on cost too, and a revert that proposes nothing is left to a person", async () => {
    const workspaceId = await workspace("Dearer");
    await write(workspaceId, "memory/eval-short-report.md", '---\ntype: Evaluation\ntitle: A short report\n---\n\n```toml\ndescription = "A short report."\nkind = "success-cheap"\nagent = "dev"\ngoal = "Write a short report."\n```\n');
    await reports(workspaceId, 10, 5000);
    clock.advance(11 * 60_000);
    await optimize(workspaceId, async ({ brain }) => { await brain("workspace.fix", change([{ path: "agents/dev/agent.toml", content: dev('model = "main"\n[limits]\nturns = 10') }], "Bound the dev's turns")); });
    const [approval] = await pending(workspaceId);
    // The saved case of the agent it changes is run without the change and with it, before anyone decides.
    expect(approval!.evaluation).toMatchObject({ verdict: "unchanged", cases: [{ name: "eval-short-report", before: { state: "passed" }, after: { state: "passed" } }] });
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    driver.script({ optimizer: () => "Left as it is." });
    await reports(workspaceId, 20, 6000);
    const [judged] = await improvements(workspaceId);
    expect(judged).toMatchObject({ state: "regressed", before: { acceptance: 1, medianMicroUsd: 5000 }, after: { acceptance: 1, medianMicroUsd: 6000 } });
    await driver.drain();
    expect(await getTask(harness.admin, workspaceId, judged!.revertTaskId!)).toMatchObject({ state: "needs_you", needs: { kind: "check", cause: "unchanged" } });
    expect(await pending(workspaceId)).toEqual([]);
  });

  it("asks a person directly where nothing is left to propose the revert", async () => {
    const workspaceId = await workspace("Alone");
    await reports(workspaceId, 10, 5000);
    clock.advance(11 * 60_000);
    await optimize(workspaceId, async ({ brain }) => { await brain("workspace.fix", change([{ path: "agents/dev/agent.toml", content: dev('model = "main"\n[limits]\nturns = 10') }], "Bound the dev")); });
    const [approval] = await pending(workspaceId);
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    // The workspace drops the base pack, and with it the optimizer; it keeps agents of its own to check the work.
    await harness.admin.command("file.write", { workspaceId, files: [
      { path: "brain.toml", content: `name = "Alone"\npacks = []\n${model("small", 0.1)}${model("main", 2)}` },
      { path: "agents/checker/agent.toml", content: 'description = "Checks."\nengine = ["fixture"]\n' }, { path: "agents/checker/prompt.md", content: "You check.\n" },
    ] });
    await reports(workspaceId, 20, 9000);
    const [judged] = await improvements(workspaceId);
    expect(judged).toMatchObject({ state: "regressed", revertTaskId: expect.any(String) });
    const goal = await getTask(harness.admin, workspaceId, judged!.revertTaskId!);
    expect(goal).toMatchObject({ state: "needs_you", needs: { kind: "check", cause: "unchanged" } });
    expect(goal.goal).toContain("These were the files before it.");
  });
});

describe("the other findings", () => {
  const read = 'description = "Reads."\neffect = "read"\n';
  const tidy = 'title = "Tidy"\n[[step]]\nid = "sweep"\nagent = "dev"\nreview_by = "checker"\ngoal = "Tidy up."\n';

  it("a finding that comes back is the optimizer's to put in the step's words; a costly reviewer and an unchanging sequence are a person's", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Findings", {
      packs: ["base"], agents: { dev: { tools: ["lint.run", "count.run"] } }, tools: { "lint.run": read, "count.run": read }, plays: { report: play, tidy }, brain: model("main", 2),
    });
    await reports(workspaceId, 12, 1000, 4);
    driver.script({
      dev: async ({ tool }) => { await tool("lint.run", {}, { ok: true }); await tool("count.run", {}, { n: 1 }); return { result: "Tidy.", usage: { microUsd: 1000 } }; },
      checker: () => ({ ...pass(), usage: { microUsd: 900 } }),
    });
    for (let at = 0; at < 10; at += 1) { await harness.admin.command("task.create", { workspaceId, play: "tidy" }); await driver.drain(); clock.advance(1000); }
    driver.script({ checker: () => verdicts.shift() ?? pass() });
    clock.advance(11 * 60_000);
    const answers: BrainToolResponse[] = [];
    let found: Stats | undefined;
    await optimize(workspaceId, async ({ brain }, stats) => {
      found = stats;
      const was = stats.files.find((file) => file.path === "plays/report.toml")!.content;
      answers.push(await brain("workspace.fix", change([{ path: "plays/report.toml", content: was.replace('review_by = "checker"\n', "") }], "Ask for the figures")));
      answers.push(await brain("workspace.fix", change([{ path: "plays/tidy.toml", content: tidy.replace("Tidy up.", "Tidy up well.") }], "Ask for the figures")));
      answers.push(await brain("workspace.fix", change([{ path: "plays/report.toml", content: was.replace("Write the report.", "Write the report, with every figure in its table.") }], "Ask for the figures")));
    });
    expect(found?.findings.find((one) => one.kind === "check")).toMatchObject({ fixable: true, play: "report", step: "write", times: 4, cases: 12, text: "Figure 0 is missing from the table." });
    expect(found?.findings.find((one) => one.kind === "reviewer")).toMatchObject({ fixable: false, play: "tidy", step: "sweep", reviewer: "checker", cases: 10 });
    expect(found?.findings.find((one) => one.kind === "reviewer")?.share).toBeCloseTo(900 / 1900);
    expect(found?.findings.find((one) => one.kind === "sequence")).toMatchObject({ fixable: false, play: "tidy", tools: ["lint.run", "count.run"], cases: 10 });
    expect(answers.map((answer) => answer.state)).toEqual(["failed", "failed", "pending"]);
    expect(refusal(answers[1]!)).toContain("No finding comes back at the step sweep");
    expect((await pending(workspaceId))[0]!.subject.expected).toMatchObject([{ kind: "check", play: "report", step: "write" }]);
  });

  it("measures what a limit must stay above on all of an agent's verified work, whatever kind of goal used it", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Kinds", { packs: ["base"], agents: { dev: {} }, plays: { report: play, tidy }, brain: model("main", 2) });
    await write(workspaceId, "agents/dev/agent.toml", dev('model = "main"\n[limits]\ntokens = 3000000'));
    const used = async (name: string, n: number, tokens: number): Promise<void> => {
      driver.script({ dev: () => ({ result: "Done.", usage: { inputTokens: tokens, outputTokens: 0, microUsd: 1000, turns: 2 } }) });
      for (let at = 0; at < n; at += 1) { await harness.admin.command("task.create", { workspaceId, play: name }); await driver.drain(); clock.advance(1000); }
    };
    // Ten goals of a kind that uses much, and more of one that uses little: the second kind has the most verified goals.
    await used("tidy", 10, 400_000);
    await used("report", 11, 1000);
    let found: Stats | undefined;
    await optimize(workspaceId, async (_turn, stats) => { found = stats; });
    expect(found?.findings.find((one) => one.kind === "limits")?.limits).toContainEqual({ name: "tokens", before: 3_000_000, used: 400_000, after: 1_200_000 });
  });

  it("quotes no goal that holds more than the optimizer's models may be sent, and proposes nothing from its words", async () => {
    const level = (data: string) => `${data}${model("main", 2)}${data}`;
    const { workspaceId } = await makeWorkspace(harness, "Levels", { packs: ["base"], agents: { dev: {} }, plays: { report: play }, brain: level('data = "restricted"\n') });
    await reports(workspaceId, 12, 1000, 4);
    await write(workspaceId, "brain.toml", `name = "Levels"\npacks = ["base"]\n${model("main", 2)}`);
    clock.advance(11 * 60_000);
    let found: Stats | undefined;
    await optimize(workspaceId, async (_turn, stats) => { found = stats; });
    expect(found?.findings.find((one) => one.kind === "check")).toMatchObject({ fixable: false, times: 4, text: expect.stringContaining("not shown") });
    expect(JSON.stringify(found)).not.toContain("is missing from the table");
  });

});
