import { REPLAY_LIVE_TOOLS, type JobOffer, type JsonValue, type Task, type VerificationRow } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchMemory } from "../../apps/governor/src/memory/memory";
import { deliveriesSettled } from "../../apps/governor/src/integrations/outbox";
import { repeatsOf } from "../../apps/governor/src/tools/repeats";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/**
 * Evaluation cases (docs/model.md, "Evaluation cases"): a past task drawn into a case, replayed with nothing real, scored, and asked for
 * before a pack with cases is released.
 */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const SECRET = "tok-9f8e7d6c5b4a";
const clock = testClock();
let harness: Harness;
let driver: Driver;
let platformId: string;
let alpha: { workspaceId: string; admin: Client; member: Client };

const noteSend = 'description = "Sends a note."\neffect = "write"\nsecrets = ["notes"]\n[inputs.text]\ntype = "string"\nrequired = true\n';
const ledger = 'description = "Reads the ledger."\neffect = "read"\n[inputs.day]\ntype = "string"\nrequired = true\n';
const query = <T>(sql: string, ...values: unknown[]): T[] => harness.governor.gov.db.prepare(sql).all(...values) as T[];
const events = <T = Record<string, JsonValue>>(type: string): T[] => query<{ payload: string }>("SELECT payload_json AS payload FROM events WHERE type=? ORDER BY seq", type).map((row) => JSON.parse(row.payload) as T);

/** What the real runner does with a replay: the call is answered from the recordings, and reported like any call. */
let calls = 0;
async function mocked(turn: Turn, tool: string, input: JsonValue): Promise<JsonValue> {
  const found = turn.offer.mocks?.find((mock) => mock.tool === tool);
  const callId = `replay-${(calls += 1)}`;
  const effect = turn.offer.tools.find((one) => one.name === tool)?.effect ?? "read";
  await turn.event({ kind: "tool.call", callId, tool, effect, input });
  await turn.event({ kind: "tool.result", callId, outcome: found?.outcome ?? "failed", output: found?.output ?? { error: "no recording" } });
  return found?.output ?? null;
}

const agents = { dev: { tools: ["note.send", "ledger.read", "task.note", "memory.search", "task.ask"] }, other: {} };
const work = async (turn: Turn): Promise<Reply | string> => {
  if (turn.offer.mocks) {
    const read = await mocked(turn, "ledger.read", { day: "monday" });
    await mocked(turn, "note.send", { text: `total ${JSON.stringify(read)}` });
    return { result: "Sent the note.", usage: { inputTokens: 600, outputTokens: 100, turns: 1 } };
  }
  if (turn.offer.act) return "unused";
  await turn.tool("ledger.read", { day: "monday" }, { total: 41, owner: "carol@customer.example", key: SECRET });
  const asked = await turn.tool("note.send", { text: `total 41 for ${SECRET}` });
  if (asked.state === "pending") return { outcome: "held", result: "Waiting for approval." };
  return { result: "Sent the note.", usage: { inputTokens: 600, outputTokens: 100, turns: 1 } };
};
const verify = async ({ offer }: Turn): Promise<Reply> => ({ output: { verification: (offer.verify ?? []).map((item): VerificationRow => ({ kind: item.kind, name: item.name, pass: !item.name.includes("broken"), ...(item.name.includes("broken") ? { tail: "it broke" } : {}) })) as unknown as JsonValue } });

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS, fetch: () => Promise.resolve(new Response("{}")) });
  driver = await enrolRunner(harness, { dev: work, checker: () => pass(), "@verify": verify, other: () => "Done." });
  ({ workspaceId: platformId } = await makeWorkspace(harness, "Brain admin", { platform: "admin", packs: ["base", "platform"] }));
  const made = await makeWorkspace(harness, "Alpha", { packs: ["base"], agents, tools: { "note.send": noteSend, "ledger.read": ledger }, brain: '[teams]\nwebhook = "secret:teams"\n' });
  alpha = { workspaceId: made.workspaceId, admin: await harness.member(made.workspaceId, "alpha-admin@example.com", "admin"), member: await harness.member(made.workspaceId, "alpha-member@example.com", "member") };
  await harness.admin.command("secret.set", { workspaceId: alpha.workspaceId, name: "notes", value: SECRET });
  await harness.admin.command("secret.set", { workspaceId: alpha.workspaceId, name: "teams", value: "https://teams.example/hook" });
});
afterAll(() => harness.close());

const create = (input: object, client: Client = alpha.admin) => client.command("task.create", { workspaceId: alpha.workspaceId, ...input } as never) as Promise<{ taskId: string }>;
const read = (path: string, client: Client = alpha.admin) => client.query("file.read", { workspaceId: alpha.workspaceId, path });
const save = (name: string, content: string) => alpha.admin.command("file.write", { workspaceId: alpha.workspaceId, files: [{ path: `memory/${name}.md`, content }] });
const caseFile = (toml: string, title = "Send the total") => `---\ntype: Evaluation\ntitle: ${title}\n---\n\n\`\`\`toml\n${toml}\n\`\`\`\n`;
const replayCase = (more = "", expect = "") => caseFile(`description = "Sends the total."
kind = "success-cheap"
agent = "dev"
goal = "Send today's total."
${more}
[expect]
acceptance = ["The note was sent"]
${expect}
[[recorded]]
tool = "ledger.read"
input = '{"day":"monday"}'
output = '{"total": 41}'
[[recorded]]
tool = "note.send"
input = '{"text":"total {\\"total\\":41}"}'
output = '{"sent": true}'`);
/** Starts an evaluation and runs it to its end. */
async function evaluate(input: object): Promise<{ task: Task; offers: JobOffer[] }> {
  const { taskId } = await create({ evaluate: input });
  const offers = await driver.drain();
  return { task: await getTask(alpha.admin, alpha.workspaceId, taskId), offers };
}

let drawn: string;

describe("a case drawn from a past task", () => {
  it("is written on reading it, with the recorded calls and what looks private taken out, and only for a task that ended", async () => {
    const { taskId } = await create({ goal: "Send today's total to the team." }, alpha.member);
    driver.script({ planner: () => ({ output: { summary: "One task.", outcome: { acceptance: ["The note was sent"] }, tasks: [{ title: "Send", goal: "Send today's total.", agent: "dev", after: [] }] } }) });
    await expect(read(`work/${taskId}/evaluation.md`)).rejects.toMatchObject({ code: "CONFLICT" });
    await driver.drain();
    await alpha.admin.command("task.confirm", { workspaceId: alpha.workspaceId, taskId });
    await driver.drain();
    const task = await getTask(alpha.admin, alpha.workspaceId, taskId);
    const approval = task.approvals.find((one) => one.state === "pending")!;
    await alpha.admin.command("approval.decide", { workspaceId: alpha.workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest, reason: "" });
    driver.script({ dev: async (turn) => {
      if (!turn.offer.act) return "Sent the note.";
      await turn.ran(turn.offer.act.callId, "succeeded", { sent: true });
      return { result: "ran", output: { outcome: "succeeded", output: { sent: true } } };
    } });
    await driver.drain();
    expect((await getTask(alpha.admin, alpha.workspaceId, taskId)).state).toBe("done");
    drawn = taskId;

    const { content, source } = await read(`work/${taskId}/evaluation.md`, alpha.member);
    expect(source).toBe("results");
    expect(content).toMatch(/^---\ntype: Evaluation\n/u);
    // It needed an approval, so it is the case that protects governance.
    expect(content).toContain('kind = "security"');
    expect(content).toContain('goal = "Send today\'s total to the team."');
    expect(content).toContain('acceptance = ["The note was sent"]');
    expect(content).toContain('tool = "ledger.read"');
    expect(content).toContain('tool = "note.send"');
    expect(content).not.toContain(SECRET);
    expect(content).not.toContain("carol@customer.example");
    expect(content).toContain("[email]");
    // Nothing was stored: a person saves it.
    const cases = async () => (await alpha.admin.query("memory.list", { workspaceId: alpha.workspaceId })).entries.filter((entry) => entry.evaluation !== undefined);
    expect(await cases()).toEqual([]);
    await save("eval-send-the-total", content);
    expect(await cases()).toMatchObject([{ name: "eval-send-the-total", evaluation: { kind: "security", recorded: 2, repeat: 1 } }]);
    driver.script({ dev: work });
  });

  it("is refused with the file and the reason when it is not one", async () => {
    await expect(save("eval-broken", caseFile('description = "x"\nkind = "success-cheap"\nagent = "nobody"\ngoal = "g"'))).rejects.toMatchObject({ code: "INVALID_WORKSPACE", problems: [{ path: "memory/eval-broken.md", message: 'agent "nobody" does not exist' }] });
    await expect(save("eval-broken", "---\ntype: Evaluation\n---\n\nNo block.\n")).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    await expect(save("eval-broken", caseFile('description = "x"\nkind = "great"\ngoal = "g"'))).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
  });

  it("is chosen for the capitalizer by what the record says: cheapest, costliest, failed, rejected and with an approval", async () => {
    for (const cost of [1, 2, 3, 4]) {
      driver.script({ dev: () => ({ result: "Listed.", usage: { inputTokens: cost * 100, outputTokens: 0, microUsd: cost * 1000, turns: 1 } }) });
      await create({ goal: "List the open orders of the shop.", play: undefined }).catch(() => undefined);
    }
    driver.script({ planner: () => ({ output: { summary: "One.", tasks: [{ title: "List", goal: "List the open orders of the shop.", agent: "dev", after: [] }] } }) });
    await driver.drain();
    for (const row of query<{ id: string }>("SELECT id FROM tasks WHERE workspace_id=? AND state='needs_you' AND parent_id IS NULL", alpha.workspaceId)) await alpha.admin.command("task.confirm", { workspaceId: alpha.workspaceId, taskId: row.id });
    await driver.drain();
    const found = repeatsOf(harness.governor.gov, 30) as { candidates: Array<{ goals: string[]; cases: Record<string, { id: string }> }> };
    const listing = found.candidates.find((candidate) => candidate.goals[0]?.startsWith("List the open orders"))!;
    expect(Object.keys(listing.cases)).toEqual(expect.arrayContaining(["cheapest", "costliest"]));
    expect(listing.cases["cheapest"]!.id).not.toBe(listing.cases["costliest"]!.id);
    driver.script({ dev: work });
  });
});

describe("running cases", () => {
  beforeAll(async () => {
    await save("eval-send", replayCase("", "max_tokens = 5000"));
  });

  it("is an admin's, reports what passed with its tokens, cost and unmatched calls, and touches nothing real", async () => {
    await expect(create({ evaluate: { cases: ["eval-send"] } }, alpha.member)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(create({ evaluate: { cases: ["eval-none"] } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await deliveriesSettled(harness.governor.gov);
    const before = {
      approvals: query("SELECT * FROM approvals").length, proposals: query("SELECT * FROM memory_proposals").length,
      listed: (await alpha.admin.query("tasks.list", { workspaceId: alpha.workspaceId, rootsOnly: true })).tasks.length,
      insights: (await alpha.admin.query("insights", { workspaceId: alpha.workspaceId, days: 7 })).totals,
      sent: query<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type IN ('task.done','task.failed','task.needs_you') AND json_type(payload_json, '$.evaluation') IS NULL")[0]!.n,
    };
    const { taskId } = await create({ evaluate: { cases: ["eval-send"] } });
    const started = await getTask(alpha.admin, alpha.workspaceId, taskId);
    expect(started).toMatchObject({ evaluation: "run", state: "running", report: { state: "running", cases: [{ name: "eval-send", runs: 1 }] }, steer: { priority: "low" } });

    // The offer carries the recordings, and the Governor itself refuses whatever a runner might try for real.
    const offer = (await driver.claim())!;
    await driver.ack(offer);
    expect(offer.mocks).toMatchObject([{ tool: "ledger.read", input: { day: "monday" }, output: { total: 41 } }, { tool: "note.send" }]);
    const refused = async (route: string, body: object): Promise<number> => (await driver.fetch(`/runner/v1/attempts/${offer.attemptId}/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, ...body }) })).status;
    expect(await refused("tool-call", { callId: "x", tool: "note.send", input: { text: "for real" } })).toBe(403);
    expect(await refused("secret", { name: "notes", use: { tool: "note.send" } })).toBe(403);
    expect(await refused("brain-tool", { callId: "y", tool: "task.ask", input: { question: "May I?" } })).toBe(403);
    expect(REPLAY_LIVE_TOOLS).not.toContain("task.ask");
    expect(await refused("brain-tool", { callId: "z", tool: "task.note", input: { text: "replaying" } })).toBe(200);
    // No agent finds the case, whose entry holds what the replay is judged by.
    expect(searchMemory(harness.governor.gov, alpha.workspaceId, "total")).toEqual([]);
    await driver.finish(offer);
    await driver.drain();

    const done = await getTask(alpha.admin, alpha.workspaceId, taskId);
    expect(done).toMatchObject({ state: "done", report: { state: "passed", passed: 1, failed: 0, tokens: 700, unmatched: 0, cases: [{ name: "eval-send", passed: 1, tokens: 700, goals: [{ state: "passed" }] }] } });
    const goal = await getTask(alpha.admin, alpha.workspaceId, done.report!.cases[0]!.goals[0]!.taskId);
    expect(goal).toMatchObject({ evaluation: "case", state: "done", report: { run: taskId } });
    expect(goal.toolCalls.map((call) => [call.tool, call.mocked === true, call.outcome])).toEqual(expect.arrayContaining([["ledger.read", true, "succeeded"], ["note.send", true, "succeeded"], ["task.note", false, "succeeded"]]));
    expect(goal.proof?.summary).toMatchObject({ replay: true, approvals: { person: 0, standing: 0 } });
    // A replay's proof says what it was; the run's report is its own record.
    expect(done.proof).toBeNull();
    expect(events("eval.finished").at(-1)).toMatchObject({ run: taskId, passed: 1, failed: 0, tokens: 700, unmatched: 0, cases: [{ name: "eval-send", passed: 1 }] });
    expect((await alpha.admin.query("memory.list", { workspaceId: alpha.workspaceId })).entries.find((entry) => entry.name === "eval-send")?.evaluation?.last).toMatchObject({ run: taskId, state: "passed", passed: 1, runs: 1 });

    // Excluded from healing, learning, notifications, insights and the lists of real work.
    await deliveriesSettled(harness.governor.gov);
    expect(query("SELECT * FROM approvals").length).toBe(before.approvals);
    expect(query("SELECT * FROM memory_proposals").length).toBe(before.proposals);
    const listed = (await alpha.admin.query("tasks.list", { workspaceId: alpha.workspaceId, rootsOnly: true })).tasks;
    expect(listed.length).toBe(before.listed + 1);
    expect(listed.map((task) => task.id)).not.toContain(goal.id);
    expect((await alpha.admin.query("insights", { workspaceId: alpha.workspaceId, days: 7 })).totals).toEqual(before.insights);
    expect((await alpha.admin.query("overview", { workspaceId: alpha.workspaceId })).goals.map((card) => card.taskId)).not.toContain(taskId);
    expect(query<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type IN ('task.done','task.failed','task.needs_you') AND json_type(payload_json, '$.evaluation') IS NULL")[0]!.n).toBe(before.sent);
    expect((await alpha.admin.query("inbox", { workspaceId: alpha.workspaceId })).items.filter((item) => item.task?.evaluation)).toEqual([]);
  });

  it("counts a call no recording had, fails a replay that uses more than its case allows, and never asks a person", async () => {
    await save("eval-tight", replayCase("repeat = 2", "max_tokens = 500"));
    driver.script({ dev: async (turn) => { await mocked(turn, "ledger.read", { day: "friday" }); return { result: "Read.", usage: { inputTokens: 600, outputTokens: 100, turns: 1 } }; } });
    const { task } = await evaluate({ cases: ["eval-tight"] });
    expect(task).toMatchObject({ state: "failed", report: { state: "failed", failed: 1, unmatched: 2, cases: [{ runs: 2, passed: 0, failed: 2, goals: [{ why: { kind: "tokens", used: 700, max: 500 } }, { why: { kind: "tokens" } }] }] } });
    expect(task.heal).toBeNull();
    expect(query("SELECT * FROM tasks WHERE created_by LIKE 'heal:%'")).toEqual([]);

    // A check that fails every round would ask a person: the replay fails with what it found instead.
    driver.script({ dev: work, checker: () => ({ output: { pass: false, score: 0.1, findings: "The note says nothing." } }) });
    const asked = await evaluate({ cases: ["eval-send"] });
    expect(asked.task).toMatchObject({ state: "failed", report: { cases: [{ goals: [{ state: "failed", why: { kind: "failed", text: expect.stringContaining("The note says nothing.") as string } }] }] } });
    expect(query("SELECT * FROM tasks WHERE state='needs_you' AND created_by LIKE 'eval:%'")).toEqual([]);
    expect(drawn).toBeDefined();
    driver.script({ checker: () => pass() });
  });

  it("runs what the case expects to be proved, and runs a candidate that nothing writes", async () => {
    await save("eval-proved", replayCase("", '[[expect.verify]]\ncommand = "test -f broken"\n'));
    const proved = await evaluate({ cases: ["eval-proved"] });
    expect(proved.offers.some((offer) => offer.verify?.[0]?.kind === "command" && offer.mocks !== undefined)).toBe(true);
    expect(proved.task.report).toMatchObject({ cases: [{ goals: [{ why: { kind: "verification", text: "test -f broken" } }] }] });

    const before = (await alpha.admin.query("workspace.get", { workspaceId: alpha.workspaceId })).snapshotDigest;
    const candidate = await evaluate({ cases: ["eval-send"], candidate: { files: [{ path: "agents/dev/prompt.md", content: "You are the careful dev.\n" }] } });
    expect(candidate.task.snapshotDigest).not.toBe(before);
    expect(candidate.task.state).toBe("done");
    expect((await alpha.admin.query("workspace.get", { workspaceId: alpha.workspaceId })).snapshotDigest).toBe(before);
    expect((await read("agents/dev/prompt.md")).content).toBe("You are the dev.\n");
  });

  it("stops with its replays, and is answered and retried by nobody", async () => {
    const { taskId } = await create({ evaluate: { cases: ["eval-send"] } });
    const [replay] = query<{ id: string }>("SELECT id FROM tasks WHERE created_by=? AND parent_id IS NULL", `eval:${taskId}:eval-send`);
    await expect(alpha.admin.command("task.steer", { workspaceId: alpha.workspaceId, taskId: replay!.id, instruction: "Hurry." })).rejects.toMatchObject({ code: "CONFLICT" });
    await alpha.admin.command("task.stop", { workspaceId: alpha.workspaceId, taskId });
    expect((await getTask(alpha.admin, alpha.workspaceId, replay!.id)).state).toBe("stopped");
    expect((await getTask(alpha.admin, alpha.workspaceId, taskId)).report?.state).toBe("stopped");
    await expect(alpha.admin.command("task.retry", { workspaceId: alpha.workspaceId, taskId })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(read(`work/${taskId}/evaluation.md`)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("a pack's test before its release", () => {
  const path = "packs/base/io.github.talelk.brain/memory/eval-hello.md";
  const hello = caseFile('description = "Says hello."\nkind = "success-cheap"\nagent = "worker"\ngoal = "Say hello."', "Say hello");
  const release = (override?: string) => harness.admin.command("pack.release", { workspaceId: platformId, name: "base", ...(override ? { override } : {}) });
  const test = async (): Promise<Task> => {
    const { taskId } = await harness.admin.command("task.create", { workspaceId: platformId, evaluate: { pack: "base" } });
    await driver.drain();
    return getTask(harness.admin, platformId, taskId);
  };
  const listed = async () => (await harness.admin.query("packs.list", {})).packs.find((pack) => pack.name === "base")!;

  it("is refused over a required pack with no release, as a release is", async () => {
    await expect(harness.admin.command("task.create", { workspaceId: platformId, evaluate: { pack: "platform" } })).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "requires.base" }] });
    await expect(alpha.admin.command("task.create", { workspaceId: alpha.workspaceId, evaluate: { pack: "base" } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("is asked of a pack with cases: a release without one is refused, unless a person says why", async () => {
    driver.script({ worker: () => "Hello." });
    await harness.admin.command("file.write", { workspaceId: platformId, files: [{ path, content: hello }] });
    expect((await listed()).working).toMatchObject({ changed: true, cases: 1 });
    await expect(release()).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "evaluation", message: "missing" }] });
    expect(events("pack.released")).toEqual([]);
    expect(await release("The runner is down today.")).toEqual({ version: 1 });
    expect(events("pack.released").at(-1)).toMatchObject({ name: "base", override: "The runner is down today." });
  });

  it("runs each script tool's test with no secret and replays the cases, and a release of exactly that content passes the gate", async () => {
    await harness.admin.command("file.write", { workspaceId: platformId, files: [{ path, content: `${hello}\nSaid again.\n` }] });
    const run = await test();
    expect(run).toMatchObject({ state: "done", report: { pack: "base", state: "passed", cases: [{ name: "eval-hello", passed: 1 }] } });
    expect(run.report!.proofs.length).toBeGreaterThan(3);
    expect(run.report!.proofs.every((proof) => proof.state === "passed")).toBe(true);
    const proofs = query<{ payload: string }>("SELECT payload_json AS payload FROM attempts WHERE task_id=?", run.id).map((row) => JSON.parse(row.payload) as { verify: { items: Array<{ kind: string }> } });
    expect(proofs.every((payload) => payload.verify.items[0]!.kind === "proof")).toBe(true);
    expect((await listed()).evaluation).toMatchObject({ run: run.id, state: "passed", current: true, failed: 0 });
    const evaluated = events<{ contentDigest: string }>("pack.evaluated").at(-1)!;
    expect(evaluated).toMatchObject({ pack: "base", cases: 1, failed: 0 });
    expect(await release()).toEqual({ version: 2 });
    expect(events("pack.released").at(-1)).toMatchObject({ evaluation: run.id, contentDigest: evaluated.contentDigest });
    expect(events("pack.released").at(-1)).not.toHaveProperty("override");
    // The version a release writes is no change of the content: what was tested is still current.
    expect((await listed()).evaluation).toMatchObject({ current: true });
  });

  it("refuses a release after a failed test of exactly this content, a tool's test included", async () => {
    await harness.admin.command("file.write", { workspaceId: platformId, files: [
      { path: "packs/base/io.github.talelk.brain/tools/broken.thing/tool.toml", content: 'description = "Broken."\neffect = "read"\n[translations.fr]\ndescription = "Cassé."\n[translations.ar]\ndescription = "معطّل."\n' },
      { path: "packs/base/io.github.talelk.brain/tools/broken.thing/run.sh", content: "#!/bin/sh\necho '{}'\n" }, { path: "packs/base/io.github.talelk.brain/tools/broken.thing/test.sh", content: "#!/bin/sh\nexit 1\n" },
    ] });
    expect((await listed()).evaluation).toMatchObject({ state: "passed", current: false });
    await expect(release()).rejects.toMatchObject({ problems: [{ path: "evaluation", message: "missing" }] });
    const run = await test();
    expect(run).toMatchObject({ state: "failed", report: { failed: 1 } });
    expect(run.report!.proofs.find((proof) => proof.tool === "broken.thing")).toEqual({ tool: "broken.thing", state: "failed", tail: "it broke" });
    await expect(release()).rejects.toMatchObject({ code: "CONFLICT", problems: [{ path: "evaluation", message: "failed" }] });
    expect(await release("Known and harmless.")).toEqual({ version: 3 });
    expect(events("pack.released").at(-1)).toMatchObject({ evaluation: run.id, override: "Known and harmless." });
  });

  it("is never changed by a fix, and read by no platform agent", async () => {
    let answers: Array<{ state: string; error?: string }> = [];
    driver.script({
      capitalizer: async ({ brain }) => {
        answers = [
          (await brain("platform.file", { workspace: "brain-admin", path })) as never,
          (await brain("workspace.fix", { files: [{ path, content: hello.replace("Say hello.", "Say nothing.") }], message: "easier", why: "easier" })) as never,
          (await brain("workspace.fix", { files: [{ path, content: "---\ntype: Note\n---\n\nGone.\n" }], message: "gone", why: "gone" })) as never,
        ];
        return "Looked.";
      },
    });
    await harness.admin.command("task.create", { workspaceId: platformId, play: "capitalize" });
    await driver.drain();
    expect(answers.map((answer) => answer.state)).toEqual(["failed", "failed", "failed"]);
    expect(answers[0]?.error).toContain("evaluation case");
    expect(answers[1]?.error).toContain("evaluation case");
    expect(answers[2]?.error).toContain("evaluation case");
  });
});

describe("a case of one step of a Play", () => {
  it("of a step keeps what the step verifies, filled in as it was, and is replayed under that step's reviewer and outputs", async () => {
    await alpha.admin.command("file.write", { workspaceId: alpha.workspaceId, files: [{ path: "plays/weekly.toml", content: 'title = "Weekly"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "write"\nagent = "dev"\nreview_by = "other"\ngoal = "Write {{what}}."\noutputs = { total = { type = "number", required = true } }\nverify = [{ file = "{{what}}.md" }]\n' }] });
    driver.script({ dev: () => "I saved nothing.", other: () => pass() });
    const { taskId } = await create({ play: "weekly", inputs: { what: "report" } });
    await driver.drain();
    const failed = (await getTask(alpha.admin, alpha.workspaceId, taskId)).subtasks[0]!;
    await alpha.admin.command("task.stop", { workspaceId: alpha.workspaceId, taskId });
    const { content } = await read(`work/${failed.id}/evaluation.md`);
    expect(content).toContain('file = "report.md"');
    expect(content).toContain('step = { play = "weekly", id = "write" }');
    await save("eval-weekly", content);
    // The work answers what the step asks for and saves nothing: the case's own verification fails it, and the step's reviewer judged it first.
    driver.script({ dev: () => ({ output: { total: 1 } }), other: () => pass() });
    const { task, offers } = await evaluate({ cases: ["eval-weekly"] });
    expect(offers.find((offer) => offer.kind === "work")?.task.outputSchema).toMatchObject({ properties: { total: { type: "number" } } });
    expect(offers.find((offer) => offer.kind === "check")?.agent.name).toBe("other");
    expect(task.report).toMatchObject({ state: "failed", cases: [{ goals: [{ why: { kind: "verification", text: "report.md" } }] }] });
    driver.script({ dev: work, other: () => "Done." });
    await alpha.admin.command("file.delete", { workspaceId: alpha.workspaceId, paths: ["memory/eval-weekly.md", "plays/weekly.toml"] });
  });
});
