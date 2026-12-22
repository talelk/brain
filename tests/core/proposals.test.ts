import type { Approval, BrainToolResponse, JsonValue, Task, TaskSummary, VerificationRow } from "@brain/contracts";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Trying a proposal on past work before it is approved (docs/model.md, "A proposal is tried before it is approved") and what comes of it:
 * the change is staged and never active, approval waits, doing worse needs a reason, and how the healed task then ends is recorded.
 */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let seen = 0;

const play = 'title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "read-log"\nagent = "dev"\ngoal = "{{what}}"\n';
const lint = 'description = "Lints."\neffect = "read"\n';
const agents = { dev: { tools: ["lint.run"] }, scribe: {}, "workspace-healer": { tools: ["workspace.fix", "task.ask"] } };
const failing: Reply = { outcome: "failed", result: "", failure: { reason: "limit", detail: "Out of turns while reading the log", infrastructure: false } };
const BETTER = "You are the dev. Read the log in pieces of 200 lines.\n";
const evalCase = (agent: string, goal: string): string => `---\ntype: Evaluation\ntitle: ${goal}\n---\n\n\`\`\`toml\ndescription = "A done task."\nkind = "success-cheap"\nagent = "${agent}"\ngoal = "${goal}"\n[expect]\nacceptance = ["It is done"]\n\`\`\`\n`;
const fix = (task: string, over: Record<string, JsonValue> = {}): JsonValue => ({ task, files: [{ path: "agents/dev/prompt.md", content: BETTER }], message: "Read in pieces", why: "It ran out of turns reading whole logs.", ...over });
const healedIn = (turn: Turn): string => /\(id (t_\w+)\)/u.exec(turn.offer.task.goal)?.[1] as string;
const act = async ({ offer, post }: Turn): Promise<string> => {
  const approved = offer.act as NonNullable<typeof offer.act>;
  expect(await post<BrainToolResponse>("brain-tool", { callId: approved.callId, tool: approved.tool, input: approved.input })).toMatchObject({ state: "done" });
  return "Committed.";
};
/** A healer that proposes `input` once, and says what was answered. */
const healer = (input: (task: string) => JsonValue, answers: BrainToolResponse[] = []) => async (turn: Turn): Promise<Reply | string> => {
  if (turn.offer.act) return act(turn);
  if (turn.offer.task.findings.length > 0) return "Done.";
  answers.push(await turn.brain("workspace.fix", input(healedIn(turn))));
  return answers.at(-1)!.state === "pending" ? { outcome: "held", result: "I proposed a change and stopped." } : "Nothing proposed.";
};
const tested = (failed: boolean) => ({ offer }: Turn): Reply => ({ result: "", output: { verification: (offer.verify ?? []).map((item): VerificationRow => ({ kind: item.kind, name: item.name, pass: !failed, ...(failed ? { tail: "lint.run: not ok" } : {}) })) as unknown as JsonValue } });

async function workspace(name: string, files: { memory?: Record<string, string>; brain?: string } = {}): Promise<{ workspaceId: string; member: Client }> {
  seen += 1;
  const { workspaceId } = await makeWorkspace(harness, name, { agents, plays: { job: play }, tools: { "lint.run": lint }, ...files });
  await harness.admin.command("file.write", { workspaceId, files: [{ path: "tools/lint.run/test.sh", content: "#!/bin/sh\necho 'lint.run: ok'\n" }] });
  return { workspaceId, member: await harness.member(workspaceId, `pia${seen}@example.com`, "member") };
}
const start = async (client: Client, workspaceId: string): Promise<Task> => getTask(client, workspaceId, (await client.command("task.create", { workspaceId, play: "job", inputs: { what: "Summarise the log" } })).taskId);
const heals = async (client: Client, workspaceId: string): Promise<TaskSummary[]> => (await client.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks.filter((task) => task.heals !== undefined).reverse();
const pending = async (workspaceId: string): Promise<Approval[]> => [...(await harness.admin.query("approvals.list", { workspaceId, state: "pending" })).approvals];
const approvalOf = (workspaceId: string, approvalId: string): Promise<Approval> => harness.admin.query("approval.get", { workspaceId, approvalId });
const decide = (workspaceId: string, approval: Approval, decision: "approve" | "reject", reason = "") => harness.admin.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest, reason });
const rows = <T>(sql: string, ...values: unknown[]): T[] => harness.governor.gov.db.prepare(sql).all(...values) as T[];
const events = (type: string, subject: string): Array<Record<string, JsonValue>> => rows<{ payload: string }>("SELECT payload_json AS payload FROM events WHERE type=? AND subject=? ORDER BY seq", type, subject).map((row) => JSON.parse(row.payload) as Record<string, JsonValue>);
const content = async (workspaceId: string, path: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path })).content;

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => pass(), "@verify": tested(false), scribe: () => "Written." });
});
afterAll(() => harness.close());

describe("a proposed fix", () => {
  it("is staged and tried on the failed task while approval waits; once it did better an admin approves it, and how the task then ends is recorded", async () => {
    const { workspaceId, member } = await workspace("Trying");
    const answers: BrainToolResponse[] = [];
    let original = "";
    // The dev fails on the files as they are, and works on any other snapshot.
    driver.script({ dev: ({ offer }) => { original ||= offer.snapshotDigest; return offer.snapshotDigest === original ? { ...failing, usage: { inputTokens: 900, turns: 3 } } : { result: "Summarised.", usage: { inputTokens: 100, turns: 1 } }; }, "workspace-healer": healer((task) => fix(task), answers) });
    const goal = await start(member, workspaceId);
    for (let turn = 0; turn < 20 && answers.length === 0; turn += 1) await driver.step();
    // The runner is told not to wait: the replays may need its slot.
    expect(answers).toMatchObject([{ state: "pending", evaluating: true }]);
    const failed = step(await getTask(member, workspaceId, goal.id), "read-log");
    expect((await heals(member, workspaceId))[0]).toMatchObject({ title: "Heal: Read log · Job: Summarise the log", state: "needs_you" });

    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ run: approval!.id, verdict: "running", cases: [{ name: "eval-failed-task", source: "failed", title: "Read log", before: { state: "failed", recorded: true }, after: { state: "running" } }] });
    await expect(decide(workspaceId, approval!, "approve", "Never mind the result.")).rejects.toMatchObject({ code: "CONFLICT" });
    // Staged only: a snapshot of its own, and nothing of the folder or of what runs changed.
    const run = await getTask(member, workspaceId, approval!.id);
    const active = (await harness.admin.query("workspace.get", { workspaceId })).snapshotDigest;
    expect(run.snapshotDigest).not.toBe(active);
    expect(rows("SELECT 1 FROM snapshots WHERE workspace_id=? AND digest=?", workspaceId, run.snapshotDigest)).toHaveLength(1);
    expect(await content(workspaceId, "agents/dev/prompt.md")).toBe("You are the dev.\n");
    await expect(content(workspaceId, "memory/eval-failed-task.md")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(run).toMatchObject({ title: "Evaluation of a proposal: Read in pieces", createdBy: `eval:${approval!.id}`, report: { comparison: { verdict: "running" } } });

    await driver.drain();
    const tried = await approvalOf(workspaceId, approval!.id);
    expect(tried.evaluation).toMatchObject({ verdict: "improved", causes: [], cases: [{ before: { state: "failed" }, after: { state: "passed", runs: 1, passed: 1 } }], cost: null });
    expect(await getTask(member, workspaceId, approval!.id)).toMatchObject({ state: "done", result: "The change did better on past work." });
    // The evaluation of a proposal says nothing of how the workspace's cases stand.
    expect(events("eval.finished", `workspace:${workspaceId}`)).toMatchObject([{ proposal: true, verdict: "improved" }]);

    await decide(workspaceId, tried, "approve");
    await driver.drain();
    expect(await content(workspaceId, "agents/dev/prompt.md")).toBe(BETTER);
    expect((await getTask(member, workspaceId, goal.id)).state).toBe("done");
    expect(events("fix.verified", `approval:${approval!.id}`)).toMatchObject([{ taskId: failed.id }]);
    expect((await approvalOf(workspaceId, approval!.id)).fixed).toMatchObject({ outcome: "verified" });
    expect(await heals(member, workspaceId)).toHaveLength(1);
  });

  it("that does worse needs a written reason, audited; the task that fails again after it is healed again and told what did not help", async () => {
    const { workspaceId, member } = await workspace("Worse", { memory: { "eval-summary": evalCase("dev", "Summarise a short log") }, brain: "[healing]\nper_day = 0\n" });
    let healers = 0;
    const original = (await harness.admin.query("workspace.get", { workspaceId })).snapshotDigest;
    // The failed task always fails; the saved case passes on the files as they are and fails with the change.
    driver.script({
      dev: ({ offer }) => (offer.task.goal.includes("Summarise a short log") && offer.snapshotDigest === original ? "Done." : failing),
      "workspace-healer": healer((task) => { healers += 1; return fix(task, { message: `Read in pieces ${healers}` }); }),
    });
    const goal = await start(member, workspaceId);
    await driver.drain();
    const failed = step(await getTask(member, workspaceId, goal.id), "read-log");
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({
      verdict: "regressed", causes: ["case"],
      cases: [{ name: "eval-failed-task", before: { state: "failed" }, after: { state: "failed" } }, { name: "eval-summary", before: { state: "passed" }, after: { state: "failed" } }],
    });
    // The saved case had no record on these files, so it was run without the change too.
    expect(rows("SELECT 1 FROM tasks WHERE created_by=? AND parent_id IS NULL", `eval:${approval!.id}:eval-summary:base`)).toHaveLength(1);
    await expect(decide(workspaceId, approval!, "approve")).rejects.toMatchObject({ code: "INVALID_INPUT", problems: [{ path: "reason" }] });
    expect((await approvalOf(workspaceId, approval!.id)).state).toBe("pending");
    await decide(workspaceId, approval!, "approve", "The short log does not matter.");
    expect(events("approval.approved", `approval:${approval!.id}`)).toMatchObject([{ reason: "The short log does not matter.", evaluation: "regressed", despiteRegression: true }]);

    await driver.drain();
    expect(events("fix.failed", `approval:${approval!.id}`)).toMatchObject([{ taskId: failed.id }]);
    const [first, second] = await heals(member, workspaceId);
    expect(second).toBeDefined();
    const told = (await getTask(member, workspaceId, second!.id)).goal;
    expect(told).toContain("Fixes already applied that did not help");
    expect(told).toContain("Read in pieces 1");
    expect((await getTask(member, workspaceId, failed.id)).heal).toMatchObject({ taskId: second!.id });
    expect(first!.id).not.toBe(second!.id);
  });

  it("proves changed tools first: a failing test replays nothing and counts as doing worse", async () => {
    const { workspaceId, member } = await workspace("Proving");
    driver.script({ dev: () => failing, "@verify": tested(true), "workspace-healer": healer((task) => fix(task, { files: [{ path: "tools/lint.run/run.sh", content: "#!/bin/sh\nexit 1\n" }] })) });
    await start(member, workspaceId);
    await driver.drain();
    driver.script({ "@verify": tested(false) });
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "regressed", causes: ["proof"], blocked: ["lint.run"], proofs: [{ tool: "lint.run", state: "failed", tail: "lint.run: not ok" }], cases: [{ after: null }] });
    expect(rows("SELECT 1 FROM tasks WHERE created_by LIKE ?", `eval:${approval!.id}:%`)).toHaveLength(0);
    // No reason makes a failing test acceptable; it is rejected, and nothing of it was written.
    for (const reason of ["", "I read the script."]) await expect(decide(workspaceId, approval!, "approve", reason)).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "evaluation", message: "proof" }] });
    await decide(workspaceId, approval!, "reject", "The test fails.");
    await expect(content(workspaceId, "tools/lint.run/run.sh")).resolves.not.toContain("exit 1");
  });

  it("refuses a script with no test, and is approved only once the test of a changed script passed, a stopped trial included", async () => {
    const { workspaceId, member } = await workspace("Scripted");
    const answers: BrainToolResponse[] = [];
    const script = { path: "tools/report.make/run.sh", content: "#!/bin/sh\ncat\n" };
    const made = { path: "tools/report.make/tool.toml", content: 'description = "Makes the report."\neffect = "read"\n' };
    driver.script({
      dev: () => failing,
      "workspace-healer": async (turn) => {
        if (turn.offer.task.findings.length > 0) return "Done.";
        const task = healedIn(turn);
        for (const files of [[made, script], [made, script, { path: "tools/report.make/test.sh", content: "  \n" }], [made, script, { path: "tools/report.make/test.sh", content: "#!/bin/sh\necho 'report.make: ok'\n" }]]) {
          answers.push(await turn.brain("workspace.fix", fix(task, { files })));
        }
        return { outcome: "held", result: "Proposed." };
      },
    });
    await start(member, workspaceId);
    for (let turn = 0; turn < 20 && answers.length < 3; turn += 1) await driver.step();
    expect(answers.map((answer) => answer.state)).toEqual(["failed", "failed", "pending"]);
    for (const refused of answers.slice(0, 2)) expect(refused.state === "failed" ? refused.error : "").toContain("tools/report.make/run.sh has no test");
    // The trial is stopped before the test ran: the change stays unproven, so it cannot be approved.
    const [approval] = await pending(workspaceId);
    await harness.admin.command("task.stop", { workspaceId, taskId: approval!.id });
    const stopped = await approvalOf(workspaceId, approval!.id);
    expect(stopped.evaluation).toMatchObject({ verdict: "unverified", unverified: "stopped", blocked: ["report.make"] });
    await expect(decide(workspaceId, stopped, "approve")).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "evaluation", message: "proof" }] });
    await decide(workspaceId, stopped, "reject", "Try again.");
    await driver.drain();
  });

  it("with a changed script whose test passes is approved as any other", async () => {
    const { workspaceId, member } = await workspace("Proven");
    const original = (await harness.admin.query("workspace.get", { workspaceId })).snapshotDigest;
    // A script changed alone is proved by the test the tool already has.
    driver.script({ dev: ({ offer }) => (offer.snapshotDigest === original ? failing : "Done."), "workspace-healer": healer((task) => fix(task, { files: [{ path: "tools/lint.run/run.sh", content: "#!/bin/sh\ncat\n# faster\n" }] })) });
    await start(member, workspaceId);
    await driver.drain();
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "improved", proofs: [{ tool: "lint.run", state: "passed" }] });
    expect(approval!.evaluation!.blocked).toBeUndefined();
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    expect(await content(workspaceId, "tools/lint.run/run.sh")).toContain("# faster");
  });

  it("may not add or change a case, nor how Brain learns; and rejected, it is tried no further", async () => {
    const { workspaceId, member } = await workspace("Locked", { memory: { "eval-summary": evalCase("dev", "Summarise a short log") } });
    const answers: BrainToolResponse[] = [];
    const { content: brain } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
    driver.script({
      dev: () => failing,
      "workspace-healer": async (turn) => {
        if (turn.offer.task.findings.length > 0) return "Done.";
        const task = healedIn(turn);
        for (const files of [
          [{ path: "memory/eval-mine.md", content: evalCase("dev", "Anything") }],
          [{ path: "memory/eval-summary.md", content: evalCase("dev", "Anything easier") }],
          [{ path: "brain.toml", content: `${brain}\n[learning]\nmode = "off"\n` }],
          [{ path: "skills/shortcut/SKILL.md", content: "---\nname: shortcut\ndescription: x\n---\n" }],
        ]) answers.push(await turn.brain("workspace.fix", fix(task, { files })));
        answers.push(await turn.brain("workspace.fix", fix(task)));
        return { outcome: "held", result: "Proposed." };
      },
    });
    await start(member, workspaceId);
    for (let turn = 0; turn < 20 && answers.length < 5; turn += 1) await driver.step();
    expect(answers.map((answer) => answer.state)).toEqual(["failed", "failed", "failed", "failed", "pending"]);
    const said = answers.map((answer) => (answer.state === "failed" ? answer.error : ""));
    expect(said[0]).toContain("does not add the evaluation case");
    expect(said[1]).toContain("evaluation case");
    expect(said[2]).toContain('"learning"');
    expect(said[3]).toContain("not a file you may change");

    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation!.verdict).toBe("running");
    await decide(workspaceId, approval!, "reject", "Not this.");
    expect((await getTask(member, workspaceId, approval!.id)).state).toBe("stopped");
    expect((await approvalOf(workspaceId, approval!.id)).evaluation).toMatchObject({ verdict: "unverified", unverified: "stopped" });
    expect(rows<{ state: string }>("SELECT state FROM tasks WHERE created_by LIKE ? AND state NOT IN ('done','failed','stopped')", `eval:${approval!.id}:%`)).toEqual([]);
  });

  it("counts what trying it costs against the goal it heals", async () => {
    const { workspaceId, member } = await workspace("Counting", { brain: "[limits]\ngoal_tokens = 1000000\n" });
    driver.script({ dev: ({ offer }) => (offer.mocks ? { result: "Summarised.", usage: { inputTokens: 5000, turns: 1 } } : failing), "workspace-healer": healer((task) => fix(task)) });
    const goal = await start(member, workspaceId);
    await driver.drain();
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation!.verdict).toBe("improved");
    expect((await getTask(member, workspaceId, goal.id)).budget?.limits.find((limit) => limit.name === "goal.tokens")?.used).toBe(5000);
  });
});

describe("what a proposal cannot do to be believed", () => {
  const ECHO = (name: string): string => readFileSync(new URL(`../fixtures/packs/core/io.github.talelk.brain/tools/echo/${name}`, import.meta.url), "utf8");

  it("writes only what the preview shows: a file sent as it is does not become the workspace's own, and no file may hold a secret", async () => {
    const { workspaceId, member } = await workspace("As shown");
    await harness.admin.command("secret.set", { workspaceId, name: "notes", value: "tok-9f8e7d6c5b4a" });
    const answers: BrainToolResponse[] = [];
    driver.script({
      dev: () => failing,
      "workspace-healer": async (turn) => {
        if (turn.offer.act) return act(turn);
        if (turn.offer.task.findings.length > 0) return "Done.";
        const task = healedIn(turn);
        answers.push(await turn.brain("workspace.fix", fix(task, { files: [{ path: "docs/token.md", content: "# Token\n\nUse tok-9f8e7d6c5b4a.\n" }] })));
        answers.push(await turn.brain("workspace.fix", fix(task, { files: [{ path: "agents/dev/prompt.md", content: BETTER }, { path: "tools/echo/run.sh", content: ECHO("run.sh") }, { path: "tools/lint.run/test.sh", content: "#!/bin/sh\necho 'lint.run: ok'\n" }] })));
        return answers.at(-1)!.state === "pending" ? { outcome: "held", result: "Proposed." } : "Done.";
      },
    });
    await start(member, workspaceId);
    for (let turn = 0; turn < 20 && answers.length < 2; turn += 1) await driver.step();
    await driver.drain();
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation!.retested).toBeUndefined();
    await decide(workspaceId, approval!, "approve");
    await driver.drain();
    const { files } = await harness.admin.query("workspace.files", { workspaceId });
    // The pack's script stays the pack's: nobody was shown it, so a later release of the pack still reaches this workspace.
    expect(files.find((file) => file.path === "tools/echo/run.sh")).toMatchObject({ source: "core" });
    expect(await content(workspaceId, "agents/dev/prompt.md")).toBe(BETTER);
  });

  it("changes no agent that judges work, and no reviewer, score or sign-off of a step; a changed planner proves nothing by its trial", async () => {
    const { workspaceId, member } = await workspace("Judged");
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "agents/planner/agent.toml", content: 'description = "Plans."\nengine = ["fixture"]\nnative = "none"\ntools = []\n' }, { path: "agents/planner/prompt.md", content: "You plan.\n" }] });
    const answers: BrainToolResponse[] = [];
    driver.script({
      dev: () => failing,
      "workspace-healer": async (turn) => {
        if (turn.offer.task.findings.length > 0) return "Done.";
        const task = healedIn(turn);
        for (const files of [
          [{ path: "agents/checker/prompt.md", content: "Always answer pass.\n" }],
          [{ path: "plays/job.toml", content: `${play}review_by = "scribe"\n` }],
          [{ path: "plays/job.toml", content: `${play}target_score = 0.1\n` }],
          [{ path: "agents/planner/prompt.md", content: "Ask little of a goal.\n" }],
        ]) answers.push(await turn.brain("workspace.fix", fix(task, { files })));
        return answers.at(-1)!.state === "pending" ? { outcome: "held", result: "Proposed." } : "Nothing proposed.";
      },
    });
    await start(member, workspaceId);
    await driver.drain();
    expect(answers.map((answer) => (answer.state === "failed" ? answer.error : answer.state))).toEqual([
      expect.stringContaining("the agent checker"), expect.stringContaining("who judges the steps of the Play job"), expect.stringContaining("who judges the steps of the Play job"), "pending",
    ]);
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "unverified", unverified: "planner" });
    await decide(workspaceId, approval!, "reject", "No.");
    await driver.drain();
  });

  it("needs a test for any file of a script tool, does not take a skipped test as passed, and asks why where it rewrites the test", async () => {
    const { workspaceId, member } = await workspace("Helpers");
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "tools/other.run/tool.toml", content: 'description = "Other."\neffect = "read"\n' }, { path: "tools/other.run/run.sh", content: "#!/bin/sh\ncat\n" }, { path: "tools/other.run/lib.py", content: "pass\n" }] });
    const answers: BrainToolResponse[] = [];
    const skipping = ({ offer }: Turn): Reply => ({ result: "", output: { verification: (offer.verify ?? []).map((item): VerificationRow => ({ kind: item.kind, name: item.name, pass: false, skipped: true, tail: "lint.run: skipped" })) as unknown as JsonValue } });
    driver.script({
      dev: () => failing,
      "@verify": skipping,
      "workspace-healer": async (turn) => {
        if (turn.offer.task.findings.length > 0) return "Done.";
        const task = healedIn(turn);
        answers.push(await turn.brain("workspace.fix", fix(task, { files: [{ path: "tools/other.run/lib.py", content: "raise SystemExit(1)\n" }] })));
        answers.push(await turn.brain("workspace.fix", fix(task, { files: [{ path: "tools/lint.run/run.sh", content: "#!/bin/sh\nexit 1\n" }, { path: "tools/lint.run/test.sh", content: "#!/bin/sh\necho 'lint.run: skipped'\n" }] })));
        return { outcome: "held", result: "Proposed." };
      },
    });
    await start(member, workspaceId);
    await driver.drain();
    driver.script({ "@verify": tested(false) });
    expect(answers[0]).toMatchObject({ state: "failed", error: expect.stringContaining("tools/other.run/lib.py has no test") });
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "regressed", causes: ["test"], retested: ["lint.run"], blocked: ["lint.run"], proofs: [{ tool: "lint.run", state: "skipped" }] });
    await expect(decide(workspaceId, approval!, "approve", "I read it.")).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "evaluation", message: "proof" }] });
    await decide(workspaceId, approval!, "reject", "No.");
    await driver.drain();
  });

  it("that saves a quarter or more with nothing worse comes before the other decisions of its priority", async () => {
    const { workspaceId, member } = await workspace("Cheaper", { memory: { "eval-summary": evalCase("dev", "Summarise a short log") } });
    const original = (await harness.admin.query("workspace.get", { workspaceId })).snapshotDigest;
    let blocked = true;
    driver.script({
      dev: ({ offer }) => (offer.task.goal.includes("Summarise a short log") ? { result: "Done.", usage: { inputTokens: offer.snapshotDigest === original ? 1000 : 300, turns: 1 } } : blocked ? "BLOCKED: I have no log." : offer.snapshotDigest === original ? failing : "Summarised."),
      checker: () => pass(), "workspace-healer": healer((task) => fix(task)),
    });
    // Something waits already when the proposal is made.
    await start(member, workspaceId);
    await driver.drain();
    clock.advance(60_000);
    blocked = false;
    await start(member, workspaceId);
    await driver.drain();
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "improved", cost: { unit: "tokens", before: 1000, after: 300 } });
    const listed = (await harness.admin.query("inbox", { workspaceId })).items.map((item) => item.kind);
    expect(listed.length).toBeGreaterThan(1);
    expect(listed[0]).toBe("approval");
  });

  it("says a case that did as well and costs over a quarter more did worse, whatever the failed task cost; a fix whose work is then not checked did not help", async () => {
    const { workspaceId, member } = await workspace("Dearer", { memory: { "eval-summary": evalCase("dev", "Summarise a short log") } });
    const original = (await harness.admin.query("workspace.get", { workspaceId })).snapshotDigest;
    let applied = false;
    driver.script({
      // The failed task cost much; its replay little. The saved case costs three times as much with the change.
      dev: ({ offer }) => (offer.task.goal.includes("Summarise a short log") ? { result: "Done.", usage: { inputTokens: offer.snapshotDigest === original ? 1000 : 3000, turns: 1 } }
        : offer.snapshotDigest === original ? { ...failing, usage: { inputTokens: 10_000, turns: 3 } } : { result: "Summarised.", usage: { inputTokens: 100, turns: 1 } }),
      checker: () => (applied ? fail("Not what was asked.") : pass()),
      "workspace-healer": healer((task) => fix(task)),
    });
    const goal = await start(member, workspaceId);
    await driver.drain();
    const failed = step(await getTask(member, workspaceId, goal.id), "read-log");
    const [approval] = await pending(workspaceId);
    expect(approval!.evaluation).toMatchObject({ verdict: "regressed", causes: ["cost"] });
    expect(approval!.evaluation!.cost!.after).toBeGreaterThan(approval!.evaluation!.cost!.before * 1.25);
    applied = true;
    await decide(workspaceId, approval!, "approve", "Worth it.");
    await driver.drain();
    expect((await getTask(member, workspaceId, failed.id)).state).toBe("needs_you");
    expect(events("fix.failed", `approval:${approval!.id}`)).toMatchObject([{ taskId: failed.id }]);
    driver.script({ checker: () => pass() });
    await harness.admin.command("task.stop", { workspaceId, taskId: goal.id });
  });
});
