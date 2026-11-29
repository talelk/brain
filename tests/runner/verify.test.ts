import type { JobOffer, OfferProject, VerificationRow, VerifyItem } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { composeTask } from "../../apps/runner/src/task-text";
import type { FakeGovernor } from "./fake-governor";
import { bareRepository } from "./git-repo";
import { runnerWorld } from "./world";

/** A check that runs verifications, and what a runner tells an agent about what done means (docs/architecture.md section 6). */
const repo = bareRepository({ "total.txt": "42\n", "check.sh": '#!/usr/bin/env bash\ntest "$(cat total.txt)" = 42 && test -f ready\n' });
const project = (more: Partial<OfferProject> = {}): OfferProject => ({ name: "shop", repo: repo.repo, branch: "main", access: "write", network: [], ...more });
const command = (line: string, name?: string): VerifyItem => ({ kind: "command", name: line, command: line, ...(name === undefined ? {} : { project: name }) });
const rowsOf = (gov: FakeGovernor, offer: JobOffer): VerificationRow[] => (gov.completions.get(offer.attemptId)!.output as unknown as { verification: VerificationRow[] }).verification;
const HEALTH = '#!/usr/bin/env bash\nset -euo pipefail\ncat > /dev/null\nprintf \'{"ok": false, "key": "%s"}\' "$BRAIN_SECRET_HEALTH"\n';

describe("a check that verifies by running", () => {
  it("runs each command in its project after the setup command, on the files the work kept, and reads each tool; no engine, no model", async () => {
    const { gov, runner } = await runnerWorld({ capabilities: ["bash", "native-tools"] });
    gov.secrets["health"] = "very-secret-value";
    const offer = gov.offer({
      kind: "check", projects: [project({ setup: "touch ready" })], tools: [gov.tool("health.read", { script: HEALTH, secrets: ["health"] })], agent: { tools: [] },
      context: { review: [{ attemptId: "w1", agent: "dev", result: "Done.", toolCalls: [], files: [{ name: "report/summary.md", ...gov.blob("# Summary") }] }] },
      verify: [
        command("bash check.sh", "shop"), command("echo 'two tests failed' && exit 3", "shop"), command("cat ../../out/report/summary.md", "shop"), command("ls"),
        { kind: "tool", name: "health.read", tool: "health.read", input: {}, expect: "result.ok == true" },
        { kind: "tool", name: "health.read", tool: "health.read", input: {} },
      ],
    });
    await runner.runOnce();
    const done = gov.completions.get(offer.attemptId);
    expect(done).toMatchObject({ outcome: "succeeded", engine: "none", result: "4 of 6 verifications passed", usage: { turns: 0, inputTokens: 0 } });
    expect(gov.acks.get(offer.attemptId)).toBe("none");
    const rows = rowsOf(gov, offer);
    expect(rows.map((row) => [row.kind, row.pass, row.exit])).toEqual([["command", true, 0], ["command", false, 3], ["command", true, 0], ["command", true, 0], ["tool", false, undefined], ["tool", true, undefined]]);
    expect(rows[1]?.tail).toBe("two tests failed");
    expect(rows[2]?.tail).toBe("# Summary");
    // A command that names no project runs over the folder that holds them all.
    expect(rows[3]?.tail).toContain("shop");
    expect(rows[4]?.tail).toContain("Expected result.ok == true");
    // A secret the tool printed reaches neither the record nor the result.
    expect(JSON.stringify([done, gov.events.get(offer.attemptId)])).not.toContain("very-secret-value");
    expect(gov.secretRequests.map((request) => request.use)).toContainEqual({ tool: "health.read" });
    expect(gov.eventsOf(offer.attemptId, "tool.call").map((event) => [event.tool, event.effect])).toEqual([["health.read", "read"], ["health.read", "read"]]);
    // Nothing was pushed or uploaded: a verification changes nothing of the work.
    expect(gov.artifacts).toEqual([]);
    expect(done?.stateCommits).toEqual({});
  });

  it("says why a command may have failed when the setup did", async () => {
    const { gov, runner } = await runnerWorld({ capabilities: ["bash", "native-tools"] });
    const offer = gov.offer({ kind: "check", projects: [project({ setup: "echo no registry && exit 7" })], verify: [command("bash check.sh", "shop")] });
    await runner.runOnce();
    expect(rowsOf(gov, offer)).toMatchObject([{ pass: false, tail: expect.stringContaining("failed with exit code 7: no registry") as string }]);
  });

  it("fails as the infrastructure's, not the work's, where it has no sandbox for a command", async () => {
    const { gov, runner } = await runnerWorld({ unsandboxedForTests: false });
    const offer = gov.offer({ kind: "check", verify: [command("true")] });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { infrastructure: true, detail: expect.stringContaining("no sandbox") as string } });
  });

  it("reports the projects a run changed, and none for work that changed nothing", async () => {
    const { gov, runner } = await runnerWorld({ capabilities: ["bash", "native-tools"] });
    const changing = gov.offer({ agent: { native: "all" }, projects: [project()], task: { goal: "FIXTURE write shop/total.txt 43\nFIXTURE reply changed" } });
    await runner.runOnce();
    expect(gov.completions.get(changing.attemptId)).toMatchObject({ outcome: "succeeded", changed: ["shop"] });
    // A setup command's own changes are not the work's.
    const idle = gov.offer({ agent: { native: "all" }, projects: [project({ setup: "echo built > built.txt" })], task: { goal: "FIXTURE reply nothing to change" } });
    await runner.runOnce();
    const done = gov.completions.get(idle.attemptId);
    expect(done).toMatchObject({ changed: [] });
    expect(Object.keys(done?.stateCommits ?? {})).toEqual(["shop"]);
  });
});

describe("what done means, as an agent is told it", () => {
  const outcome = { acceptance: [{ id: "c1", text: "Login works" }, { id: "c2", text: "A test covers it" }], constraints: ["No downtime"], deliverables: ["diagnosis.md"] };
  const paths = { out: "/out" };

  it("gives every attempt the constraints, whoever plans or checks the criteria, and asks for them only of a check of the goal", async () => {
    const { gov } = await runnerWorld();
    const told = (more: Parameters<FakeGovernor["offer"]>[0]) => composeTask(gov.offer({ ...more, context: { outcome, ...more?.context } }), paths);
    const work = told({});
    expect(work).toContain("## Constraints: they hold in everything you do\n- No downtime");
    expect(work).toContain("## Files the goal leaves in /out");
    expect(work).not.toContain("Login works");
    const check = told({ kind: "check" });
    expect(check).toContain("judge the goal of this task, not these.\n- c1: Login works");
    expect(check).toContain('{"pass": true, "score": 0.9, "findings": "string"}');
    expect(told({ kind: "plan" })).not.toContain('"outcome":');
    expect(composeTask(gov.offer({ kind: "plan" }), paths)).toContain('"outcome": {"acceptance"');
    expect(told({ kind: "plan", task: { followUp: true } })).toContain("# A follow-up plan");
    const goal = told({ kind: "check", task: { goalCheck: true }, context: { verification: [{ kind: "file", name: "diagnosis.md", pass: true }] } });
    expect(goal).toContain("## Acceptance criteria: judge every one\n- c1: Login works\n- c2: A test covers it");
    expect(goal).toContain('"criteria": [{"id": "c1"');
    expect(goal).toContain("# Already verified by Brain");
    expect(goal).toContain("- passed: file diagnosis.md");
  });

  it("asks once more for a check of a goal that leaves a criterion out", async () => {
    const { gov, runner } = await runnerWorld();
    const partial = '{"pass": true, "score": 1, "findings": "ok", "criteria": [{"id": "c1", "status": "met", "evidence": "seen"}]}';
    const full = '{"pass": true, "score": 1, "findings": "ok", "criteria": [{"id": "c1", "status": "met", "evidence": "seen"}, {"id": "c2", "status": "unknown", "evidence": ""}], "uncertainty": []}';
    const offer = gov.offer({ kind: "check", task: { goalCheck: true, goal: `FIXTURE @check json ${partial}` }, context: { outcome }, prompt: `# Checker\nFIXTURE @correction json ${full}` });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", output: { criteria: [{ id: "c1" }, { id: "c2", status: "unknown" }] } });
    // The fixture judges every criterion it is asked about when a test scripts nothing.
    const plain = gov.offer({ kind: "check", task: { goalCheck: true }, context: { outcome } });
    await runner.runOnce();
    expect(gov.completions.get(plain.attemptId)).toMatchObject({ output: { pass: true, criteria: [{ id: "c1", status: "met" }, { id: "c2", status: "met" }] } });
  });
});
