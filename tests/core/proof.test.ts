import type { Digest, JsonValue, ProofRecord } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/** The proof of a goal (docs/model.md, "The proof of a goal"): written as the goal ends, listed with its files, and without a secret. */
const SECRET = "sk-live-very-secret-value";
let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;

const play = `title = "Fix the report"
[outcome]
acceptance = ["The report is written", "Peak load is measured"]
constraints = ["Touch nothing else"]
deliverables = ["report.md"]
[[step]]
id = "write"
agent = "dev"
goal = "Write the report."
verify = [{ file = "report.md" }]
review_by = "checker"
[[step]]
id = "tell"
agent = "dev"
after = ["write"]
goal = "Tell the team."
`;
const measure = `title = "Make it faster"
[[step]]
id = "measure"
agent = "dev"
goal = "Measure the response time before anything changes and save it as /out/baseline.md."
`;
const announce = `title = "Announce"
[[step]]
id = "announce"
agent = "dev"
goal = "Tell the team."
`;
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';

beforeAll(async () => {
  harness = await createHarness({ fetch: (input) => (String(input).startsWith("https://teams.example") ? Promise.resolve(new Response("", { status: teams })) : Promise.reject(new Error("tests do not reach the network"))) });
  ({ workspaceId } = await makeWorkspace(harness, "Proofs", { brain: '[teams]\nwebhook = "secret:teams"\n', agents: { dev: { tools: ["deploy.restart", "message.send"] }, checker: {} }, tools: { "deploy.restart": restart }, plays: { fix: play, measure, announce } }));
  await harness.admin.command("secret.set", { workspaceId, name: "teams", value: "https://teams.example.test/hook" });
  await harness.admin.command("secret.set", { workspaceId, name: "api", value: SECRET });
  member = await harness.member(workspaceId, "noa@example.com", "member");
  driver = await enrolRunner(harness);
});
afterAll(() => harness.close());

const task = (taskId: string) => getTask(member, workspaceId, taskId);
const start = async (): Promise<string> => (await member.command("task.create", { workspaceId, play: "fix" })).taskId;
const proved = (taskId: string) => harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.proved' ORDER BY seq").all(`task:${taskId}`) as Array<{ payload: string }>;
const download = async (digest: Digest): Promise<string> => { const answer = await member.fetch(`/v1/artifacts/${encodeURIComponent(digest)}`); expect(answer.status).toBe(200); return answer.text(); };
let asked = false;
/** How Teams answers a post. */
let teams = 400;
const works = (): void => driver.script({
  dev: async (turn) => {
    if (turn.offer.kind === "act") return { output: { tool: "deploy.restart", outcome: "succeeded", output: { restarted: true } } };
    if (turn.offer.task.title === "tell") return { result: `Told them. The key was ${SECRET}.`, usage: { inputTokens: 100, outputTokens: 20 } };
    // The first run asks for the restart and ends held; the run after the approval has its result and writes the report.
    if (!asked) { asked = true; await turn.tool("deploy.restart", { container: "web" }); return { outcome: "held", result: "Waiting for the restart." }; }
    return { result: "Wrote the report.", files: { "report.md": `# Report\n${SECRET}\n` }, patch: "diff --git a/report b/report\n+done\n", usage: { inputTokens: 1000, outputTokens: 200 } };
  },
  checker: (turn) => (turn.offer.task.goalCheck
    ? { output: { pass: true, score: 0.9, findings: "ok", criteria: [{ id: "c1", status: "met", evidence: "report.md" }, { id: "c2", status: "unknown", evidence: "no load test" }], uncertainty: ["Peak-load behaviour is not tested"] } as unknown as JsonValue }
    : pass("The report is there.")),
});

describe("a goal that ends", () => {
  it("leaves a proof with every row, in the transaction that ends it, without a secret, listed and downloadable", async () => {
    works();
    const taskId = await start();
    await driver.drain();
    const approval = (await member.query("inbox", { workspaceId, kind: ["approval"] })).items[0]!.approval!;
    expect((await task(taskId)).proof).toBeNull();
    await member.command("approval.decide", { workspaceId, approvalId: approval.id, subjectDigest: approval.subjectDigest, decision: "approve" });
    await driver.step();
    await driver.drain();
    const done = await task(taskId);
    expect(done.state).toBe("done");
    expect((await task(step(done, "write").id)).proof).toBeNull();
    expect(proved(taskId)).toHaveLength(1);
    const proof = done.proof!;
    expect(proof).toMatchObject({ keep: false, forgotten: false, summary: { state: "done", verified: true, waived: false, criteria: { met: 1, total: 2 }, approvals: { person: 1, standing: 0 }, files: 1, changes: 1, openCount: 3, unpriced: true } });
    expect(proof.summary?.open).toEqual([{ kind: "criterion", text: "Peak load is measured" }, { kind: "checker", text: "Peak-load behaviour is not tested" }, { kind: "unpriced", text: "main" }]);
    expect(proof.bytesUntil! - proof.at).toBe(7 * 86_400_000);
    expect(proof.proofUntil! - proof.at).toBe(365 * 86_400_000);
    expect(proof.summary?.receipts.signed).toBe(proof.summary?.receipts.runs);

    const json = await download(proof.files.json);
    const markdown = await download(proof.files.markdown);
    expect([json.includes(SECRET), markdown.includes(SECRET), json.includes("[secret]")]).toEqual([false, false, true]);
    const record = JSON.parse(json) as ProofRecord;
    expect(record).toMatchObject({
      objective: { constraints: ["Touch nothing else"] }, baseline: null, result: expect.stringContaining("Told them") as string,
      changes: { deliverables: [{ path: "report.md", file: { name: "report.md" } }], files: [{ name: "report.md" }], effects: [{ tool: "deploy.restart", effect: "privileged" }] },
      configuration: { snapshot: done.snapshotDigest, commit: expect.stringMatching(/^[0-9a-f]{40}$/u) as string, play: "fix", packs: [{ name: "core", release: null }] },
      approvals: [{ tool: "deploy.restart", state: "approved", by: "noa", input: '{"container":"web"}' }],
      cost: { inputTokens: expect.any(Number) as number, microUsd: expect.any(Number) as number },
    });
    expect(record.verification.some((check) => check.by.kind === "brain" && check.rows.some((row) => row.kind === "file" && row.pass))).toBe(true);
    expect(record.execution.every((run) => run.engine !== null && run.receipt !== null)).toBe(true);
    for (const heading of ["Objective", "Baseline", "Result", "Verification", "Changes", "Configuration", "Execution", "Approvals", "Remaining uncertainty", "Cost", "Failures and retries"]) expect(markdown).toContain(`## ${heading}`);
    expect(markdown).toContain("not that the conclusion is right");
    // Its files are the results of the goal; the sub-tasks' evidence does not list them twice.
    const { files } = await member.query("workspace.files", { workspaceId });
    expect(files.map((file) => file.path).filter((path) => path.startsWith(`out/${taskId}/`))).toEqual([`out/${taskId}/proof.json`, `out/${taskId}/proof.md`]);
    expect(done.artifacts.some((artifact) => artifact.name.startsWith("proof."))).toBe(false);
    expect((await harness.admin.query("audit.verify", {})).ok).toBe(true);
    // Many newer proofs never push a result out of the list: the two are bounded apart.
    const result = files.find((file) => file.source === "results" && !file.path.includes("proof."))!;
    harness.governor.gov.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
      INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms)
      SELECT l.digest, l.workspace_id, l.task_id, NULL, 'older-' || n.i || '.json', 'proof', l.media_type, ? + n.i FROM n JOIN (SELECT * FROM artifact_links WHERE task_id=? AND kind='proof' LIMIT 1) l`).run(Date.now() + 86_400_000, taskId);
    const after = (await member.query("workspace.files", { workspaceId })).files;
    expect([after.some((file) => file.path === result.path), after.filter((file) => /^out\/[^/]+\/(?:older-\d+|proof)\.(?:json|md)$/u.test(file.path)).length]).toEqual([true, 1000]);
    harness.governor.gov.db.prepare("DELETE FROM artifact_links WHERE name LIKE 'older-%'").run();
  });

  it("names a call with an effect that failed after it was approved, with why, as open, and never reads as if it happened", async () => {
    teams = 400;
    const send = { callId: "post-1", tool: "message.send", input: { text: "Done." } };
    let sent = false;
    driver.script({
      dev: async (turn) => {
        if (turn.offer.kind === "act") { await turn.post("brain-tool", { callId: turn.offer.act!.callId, tool: turn.offer.act!.tool, input: turn.offer.act!.input }); return "sent"; }
        if (sent) return "I tried to tell them.";
        sent = true;
        await turn.post("brain-tool", send);
        return { outcome: "held", result: "Waiting." };
      },
    });
    const { taskId } = await member.command("task.create", { workspaceId, play: "announce" });
    await driver.step();
    const approval = (await member.query("inbox", { workspaceId, kind: ["approval"] })).items[0]!.approval!;
    await member.command("approval.decide", { workspaceId, approvalId: approval.id, subjectDigest: approval.subjectDigest, decision: "approve" });
    await driver.drain();
    const done = await task(taskId);
    expect(done.state).toBe("done");
    const why = "Teams answered 400; the message was not posted";
    expect(done.proof?.summary).toMatchObject({ approvals: { person: 1, standing: 0, personFailed: 1 }, calls: { failed: 1, unknown: 0 } });
    expect(done.proof?.summary?.open[0]).toEqual({ kind: "failed-call", text: "announce: message.send", reason: why });
    const record = JSON.parse(await download(done.proof!.files.json)) as ProofRecord;
    expect(record.uncertainty[0]).toEqual({ kind: "failed-call", text: "announce: message.send", reason: why });
    expect(record.approvals).toMatchObject([{ state: "approved", outcome: "failed" }]);
    const markdown = await download(done.proof!.files.markdown);
    expect(markdown).toContain("but 1 call with an effect did not go through.");
    expect(markdown).toContain(`- Did not go through: announce: message.send. ${why}`);
    expect(markdown).toContain("- approved (the call failed): message.send");
  });

  it("closes a failed call that the same work then made with success", async () => {
    let tries = 0;
    teams = 400;
    driver.script({
      dev: async (turn) => {
        // The first two runs are the work and what carries the approved calls out.
        for (;;) {
          const call = { callId: `post-${(tries += 1)}`, tool: "message.send", input: { text: "Done." } };
          await turn.post("brain-tool", call);
          const [pending] = (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals;
          await member.command("approval.decide", { workspaceId, approvalId: pending!.id, subjectDigest: pending!.subjectDigest, decision: "approve" });
          const answer = await turn.post<{ state: string }>("brain-tool", call);
          if (answer.state === "done") return "Told them.";
          teams = 200;
        }
      },
    });
    const { taskId } = await member.command("task.create", { workspaceId, play: "announce" });
    await driver.drain();
    const done = await task(taskId);
    expect(tries).toBe(2);
    expect(done.proof?.summary?.calls).toBeUndefined();
    expect(done.proof?.summary?.open.filter((one) => one.kind === "failed-call")).toEqual([]);
    expect(done.proof?.summary?.approvals).toMatchObject({ person: 2, personFailed: 1 });
  });

  it("quotes what a task measured before the work, saved as baseline.md, with a secret taken out before it is cut", async () => {
    // The secret straddles the place where the summary cuts: cut first, half of it would be left.
    const measured = `p95 was 1,850 ms.\n${"x".repeat(570)}${SECRET} end`;
    driver.script({ dev: () => ({ result: "Measured.", files: { "baseline.md": measured } }) });
    const { taskId } = await member.command("task.create", { workspaceId, play: "measure" });
    await driver.drain();
    const done = await task(taskId);
    expect(done.proof?.summary?.baseline).toEqual({ task: "measure", measured: expect.stringMatching(/^p95 was 1,850 ms\./u) as string });
    const json = await download(done.proof!.files.json);
    const markdown = await download(done.proof!.files.markdown);
    expect([json.includes("sk-live"), markdown.includes("sk-live")]).toEqual([false, false]);
    expect((JSON.parse(json) as ProofRecord).baseline?.measured).toContain("[secret] end");
    expect(markdown).toContain("Saved by measure as baseline.md:\n\n> p95 was 1,850 ms.");
  });

  it("is proved as it stands when stopped, every task of it ended, and proved anew when it ends again", async () => {
    driver.script({ dev: () => ({ outcome: "failed", result: "", failure: { reason: "engine", detail: "the script broke", infrastructure: false } }) });
    const taskId = await start();
    await driver.step();
    await member.command("task.stop", { workspaceId, taskId });
    const stopped = await task(taskId);
    expect(stopped.proof?.summary).toMatchObject({ state: "stopped", verified: false });
    // The proof was written once the whole tree had stopped: both steps are open points, none still running.
    expect(stopped.proof?.summary?.open.filter((one) => one.kind === "unfinished").map((one) => one.text).sort()).toEqual(["tell", "write"]);
    expect(proved(taskId)).toHaveLength(1);
    const record = JSON.parse(await download(stopped.proof!.files.json)) as ProofRecord;
    expect(record.failures).toEqual([expect.objectContaining({ task: "write", reason: "engine", detail: "the script broke" })]);

    asked = true;
    works();
    await member.command("task.retry", { workspaceId, taskId });
    expect((await task(taskId)).proof).toBeNull();
    await driver.drain();
    const again = await task(taskId);
    expect([again.state, proved(taskId).length, again.proof?.files.json === stopped.proof?.files.json]).toEqual(["done", 2, false]);
    const { n } = harness.governor.gov.db.prepare("SELECT COUNT(*) AS n FROM artifact_links WHERE task_id=? AND kind='proof'").get(taskId) as { n: number };
    expect(n).toBe(2);
  });
});
