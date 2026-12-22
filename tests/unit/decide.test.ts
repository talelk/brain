import { expectHolds, savingOf, type ProposalCase, MAX_ATTEMPTS, MAX_SLICES, parseExpect, type TaskNeed } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import {
  afterCheck, afterPersonCheck, afterWork, repeats, fillInput, judgeGoal, passes, readRows, unchanged, verificationFindings, backoffMs, checkerOf, doers, forEachItems, groupOutcome, promote, readJudgement, readPlan, readReplan, readVerdict, answerFile, blockedReason, claimedFiles, missingMemory, unkeptClaim, renderGoal, resultObject, recoveryOf, whenHolds,
  type ReplanTask, type Scope, type StepSettings, type WorkFacts,
} from "../../apps/governor/src/tasks/decide";

const step: StepSettings = { agent: "writer", reviewBy: null, maxRounds: 2, targetScore: null, approve: false, candidates: null, judge: null };
const facts = (attempts: WorkFacts["attempts"], more: Partial<WorkFacts> = {}): WorkFacts => ({ attempts, question: null, openSubtasks: false, waiting: false, pendingApproval: null, acting: false, ...more });
const scope: Scope = {
  inputs: { issue: "Login fails", delivery: { pull_request: { number: 7 } } },
  steps: { route: { result: '```json\n{"category": "billing", "healthy": false, "tasks": [{"title": "a"}, {"title": "b"}]}\n```' }, plain: { result: "just text" }, gone: { result: "skipped" } },
  item: { title: "a" },
};

describe("results and templates", () => {
  it("a result is a JSON object when the whole answer parses as one, with or without a code fence", () => {
    expect(resultObject('{"pass": true}')).toEqual({ pass: true });
    expect(resultObject('```json\n{"pass": true}\n```')).toEqual({ pass: true });
    expect(resultObject("The answer is {\"pass\": true}")).toBeUndefined();
    expect(resultObject("[1, 2]")).toBeUndefined();
  });
  it("a goal's placeholders become inputs, earlier results, fields of them and the item; what does not resolve becomes nothing", () => {
    expect(renderGoal("Fix {{issue}} (#{{delivery.pull_request.number}}) as {{steps.route.result.category}}: {{item.title}}; {{steps.plain.result}}; [{{steps.gone.result}}{{steps.plain.result.x}}{{nope}}]", scope))
      .toBe("Fix Login fails (#7) as billing: a; just text; []");
    expect(renderGoal("{{issue}} then {{steps.route.result.category}}", scope, true)).toBe("Login fails then {{steps.route.result.category}}");
    // Text that came out of a placeholder is not read for placeholders again.
    expect(renderGoal("{{issue}}", { ...scope, inputs: { issue: "{{steps.plain.result}}" } })).toBe("{{steps.plain.result}}");
  });
  it("when compares one earlier value with a literal; a value that does not resolve makes == false and != true", () => {
    expect(whenHolds('steps.route.result.category == "billing"', scope)).toBe(true);
    expect(whenHolds('steps.route.result.category != "billing"', scope)).toBe(false);
    expect(whenHolds("steps.route.result.healthy == false", scope)).toBe(true);
    expect(whenHolds('steps.plain.result.category == "billing"', scope)).toBe(false);
    expect(whenHolds('steps.gone.result.category != "billing"', scope)).toBe(true);
  });
  it("for_each names a list in an earlier result; anything else is no items", () => {
    expect(forEachItems("steps.route.result.tasks", scope)).toEqual([{ title: "a" }, { title: "b" }]);
    expect(forEachItems("steps.route.result.category", scope)).toEqual([]);
    expect(forEachItems("steps.plain.result.tasks", scope)).toEqual([]);
  });
});

describe("a waiting task whose prerequisites are done", () => {
  it("becomes ready, or is skipped when its when is false", () => {
    expect(promote({ agent: "writer", when: null, forEach: null }, scope)).toEqual({ to: "ready" });
    expect(promote({ agent: "writer", when: 'steps.route.result.category == "technical"', forEach: null }, scope)).toEqual({ to: "skipped" });
  });
  it("becomes one copy per item of its for_each, or is skipped when the list is empty or missing", () => {
    expect(promote({ agent: null, when: null, forEach: "steps.route.result.tasks" }, scope)).toEqual({ to: "copies", items: [{ title: "a" }, { title: "b" }] });
    expect(promote({ agent: null, when: null, forEach: "steps.plain.result.tasks" }, scope)).toEqual({ to: "skipped" });
  });
  it("starts running when it only groups sub-tasks", () => expect(promote({ agent: null, when: null, forEach: null }, scope)).toEqual({ to: "running" }));
});

describe("after the work", () => {
  it("a result goes to its check; while an attempt still runs nothing is decided", () => {
    expect(afterWork(step, facts([{ id: "a1", state: "succeeded" }]))).toEqual({ next: "check", attemptId: "a1" });
    expect(afterWork(step, facts([{ id: "a1", state: "active" }]))).toEqual({ next: "wait" });
  });
  it("a question, an open sub-task or a held call comes before the check", () => {
    expect(afterWork(step, facts([{ id: "a1", state: "succeeded" }], { question: "Which region?" }))).toEqual({ next: "needs", need: { kind: "answer", question: "Which region?" } });
    expect(afterWork(step, facts([{ id: "a1", state: "succeeded" }], { openSubtasks: true }))).toEqual({ next: "subtasks" });
    expect(afterWork(step, facts([{ id: "a1", state: "held" }], { pendingApproval: "ap_1" }))).toEqual({ next: "needs", need: { kind: "approval", approvalId: "ap_1" } });
    expect(afterWork(step, facts([{ id: "a1", state: "held" }], { acting: true }))).toEqual({ next: "wait" });
    expect(afterWork(step, facts([{ id: "a1", state: "held" }], { question: "Which region?" }))).toEqual({ next: "needs", need: { kind: "answer", question: "Which region?" } });
    expect(afterWork(step, facts([{ id: "a1", state: "held" }], { openSubtasks: true }))).toEqual({ next: "subtasks" });
    expect(afterWork(step, facts([{ id: "a1", state: "held" }]))).toEqual({ next: "again" });
  });
  it("a failed attempt fails the task", () => expect(afterWork(step, facts([{ id: "a1", state: "failed", detail: "out of turns" }]))).toEqual({ next: "failed", detail: "out of turns" }));
  it("candidates go to their judge once all have ended, and fail only when none produced a result", () => {
    const debate: StepSettings = { ...step, candidates: ["alpha", "beta"], judge: "judge" };
    expect(doers(debate)).toEqual(["alpha", "beta"]);
    expect(doers({ ...step, candidates: 3 })).toEqual(["writer", "writer", "writer"]);
    expect(afterWork(debate, facts([{ id: "a1", state: "succeeded" }, { id: "a2", state: "active" }]))).toEqual({ next: "wait" });
    expect(afterWork(debate, facts([{ id: "a1", state: "succeeded" }, { id: "a2", state: "failed" }]))).toEqual({ next: "judge", by: "judge", attemptIds: ["a1"] });
    expect(afterWork({ ...debate, judge: "person" }, facts([{ id: "a1", state: "succeeded" }, { id: "a2", state: "succeeded" }]))).toEqual({ next: "needs", need: { kind: "judge", attemptIds: ["a1", "a2"] } });
    expect(afterWork(debate, facts([{ id: "a1", state: "failed" }, { id: "a2", state: "stopped" }]))).toMatchObject({ next: "failed" });
    // A candidate that ended held has more to do: it waits for what holds it, then goes on.
    expect(afterWork(debate, facts([{ id: "a1", state: "failed" }, { id: "a2", state: "held" }], { pendingApproval: "ap_1" }))).toEqual({ next: "needs", need: { kind: "approval", approvalId: "ap_1" } });
    expect(afterWork(debate, facts([{ id: "a1", state: "succeeded" }, { id: "a2", state: "held" }]))).toEqual({ next: "again" });
  });
  it("the checker is the step's reviewer, else the checker agent, and never the agent that produced the result", () => {
    const agents = new Set(["writer", "critic", "checker"]);
    expect(checkerOf({ ...step, reviewBy: "critic" }, "writer", agents)).toBe("critic");
    expect(checkerOf(step, "writer", agents)).toBe("checker");
    expect(checkerOf(step, "checker", agents)).toBeNull();
    expect(checkerOf(step, "writer", new Set(["writer"]))).toBeNull();
  });
});

describe("the check", () => {
  const task = { maxRounds: 2, targetScore: null, approve: false, round: 1 };
  it("reads {pass, score, findings} from the output or the result text", () => {
    expect(readVerdict("", { pass: true, score: 0.9, findings: "ok" })).toEqual({ pass: true, score: 0.9, findings: "ok" });
    expect(readVerdict('{"pass": false, "findings": "no test"}', null)).toEqual({ pass: false, score: null, findings: "no test" });
    expect(readVerdict("Looks good to me", null)).toBeUndefined();
  });
  it("a pass is done, or a sign-off when the step asks for one", () => {
    expect(afterCheck(task, { pass: true, score: 0.9, findings: "" })).toEqual({ next: "done" });
    expect(afterCheck({ ...task, approve: true }, { pass: true, score: 0.9, findings: "" })).toEqual({ next: "needs", need: { kind: "sign-off" } });
  });
  it("a failure is another round while rounds remain, then a person", () => {
    expect(afterCheck(task, { pass: false, score: 0.2, findings: "no test" })).toEqual({ next: "again", round: 2 });
    expect(afterCheck({ ...task, round: 2 }, { pass: false, score: 0.2, findings: "no test" })).toEqual({ next: "needs", need: { kind: "check", findings: "no test" } });
    // A verdict that says again what the one before said ends the rounds at once, whatever round it is.
    const asked = "Section 1 claims six platform calls were made, but no such call appears in the recorded tool calls; invoke each platform tool once and show the real output.";
    expect(afterCheck(task, { pass: false, score: 0.2, findings: `${asked} Also fix the table.` }, asked)).toEqual({ next: "needs", need: { kind: "check", findings: `${asked} Also fix the table.`, repeated: true } });
    expect(afterCheck(task, { pass: false, score: 0.2, findings: "The summary leaves out the second migration and its rollback plan entirely, so the checker cannot verify the claim." }, asked)).toEqual({ next: "again", round: 2 });
    expect(afterCheck(task, { pass: true, score: 0.9, findings: asked }, asked)).toEqual({ next: "done" });
    expect([repeats(undefined, asked), repeats("no test", "no test"), repeats("no test", "no docs"), repeats(asked, asked)]).toEqual([false, true, false, true]);
  });
  it("a step that requires memory is skipped until an entry matches", () => {
    expect([missingMemory(["app-screens-*"], ["welcome", "template-app-screens"]), missingMemory(["app-screens-*"], ["app-screens-kios"]), missingMemory([], [])]).toEqual(["app-screens-*", undefined, undefined]);
  });
  it("with a target score, a pass below it is not a pass", () => {
    expect(afterCheck({ ...task, targetScore: 0.8 }, { pass: true, score: 0.7, findings: "nearly" })).toEqual({ next: "again", round: 2 });
    expect(afterCheck({ ...task, targetScore: 0.8 }, { pass: true, score: 0.8, findings: "" })).toEqual({ next: "done" });
    expect(afterCheck({ ...task, targetScore: 0.8 }, { pass: true, score: null, findings: "" })).toEqual({ next: "again", round: 2 });
  });
  it("a person's pass is final, their no is another round, and a judging person names the candidate they keep", () => {
    const waiting = (needs: TaskNeed | null) => ({ round: 2, needs });
    expect(afterPersonCheck(waiting({ kind: "check", findings: "" }), { pass: true })).toEqual({ next: "done" });
    expect(afterPersonCheck(waiting({ kind: "sign-off" }), { pass: false })).toEqual({ next: "again", round: 3 });
    expect(afterPersonCheck(waiting({ kind: "judge", attemptIds: ["a1", "a2"] }), { pass: true, keep: "a2" })).toEqual({ next: "done", attemptId: "a2" });
    expect(afterPersonCheck(waiting({ kind: "judge", attemptIds: ["a1", "a2"] }), { pass: true, keep: "a9" })).toHaveProperty("refused");
    expect(afterPersonCheck(waiting({ kind: "approval", approvalId: "ap" }), { pass: true })).toHaveProperty("refused");
    expect(afterPersonCheck(waiting(null), { pass: true })).toHaveProperty("refused");
  });
  it("a judge keeps a candidate by position or by attempt id", () => {
    expect(readJudgement("", { keep: 2, findings: "clearer" }, ["a1", "a2"])).toEqual({ keep: "a2", findings: "clearer" });
    expect(readJudgement('{"keep": "a1"}', null, ["a1", "a2"])).toEqual({ keep: "a1", findings: "" });
    expect(readJudgement('{"keep": 3}', null, ["a1", "a2"])).toBeUndefined();
  });
});

describe("a plan", () => {
  const caps = (tools: string[], writes = false) => ({ tools, writes });
  const agents = new Map([["analyst", caps(["task.note", "memory.search"])], ["developer", caps(["task.note"], true)], ["syncer", caps(["platform.tasks", "platform.workspaces"])], ["syncer-writer", caps(["platform.tasks", "platform.workspaces"], true)]]);
  const tools = ["task.note", "platform.task", "platform.tasks", "platform.workspaces"];
  const plan = (tasks: unknown) => JSON.stringify({ summary: "Two steps.", tasks });
  it("is a list of tasks for agents of the workspace, each waiting for earlier titles", () => {
    expect(readPlan(plan([{ title: "Look", goal: "Find it.", agent: "analyst", after: [] }, { title: "Fix", goal: "Fix it.", agent: "developer", after: ["Look"] }]), null, agents)).toEqual({
      summary: "Two steps.", moved: [], tasks: [{ title: "Look", goal: "Find it.", agent: "analyst", after: [] }, { title: "Fix", goal: "Fix it.", agent: "developer", after: ["Look"] }],
    });
  });
  it("is refused with the reason when it names an unknown agent or need, a later task, a repeated title or nothing", () => {
    expect(readPlan(plan([{ title: "Look", goal: "x", agent: "ghost" }]), null, agents)).toMatchObject({ problem: expect.stringContaining("ghost") });
    expect(readPlan(plan([{ title: "Fix", goal: "x", agent: "developer", after: ["Look"] }, { title: "Look", goal: "x", agent: "analyst" }]), null, agents)).toMatchObject({ problem: expect.stringContaining("Look") });
    expect(readPlan(plan([{ title: "Look", goal: "x", agent: "analyst" }, { title: "Look", goal: "y", agent: "analyst" }]), null, agents)).toMatchObject({ problem: expect.stringContaining("repeats") });
    expect(readPlan(plan([{ title: "Look", goal: "x", agent: "analyst", needs: ["made.up"] }]), null, agents, tools)).toMatchObject({ problem: expect.stringContaining("made.up") });
    expect(readPlan(plan([]), null, agents)).toEqual({ problem: "The plan has no tasks" });
    expect(readPlan("I would start by looking around.", null, agents)).toHaveProperty("problem");
  });
  it("gives a task to the agent that can do it when the one chosen cannot: only the needs the planner declares count", () => {
    const moved = readPlan(plan([{ title: "Look", goal: "List what exists.", agent: "analyst", needs: ["platform.workspaces", "platform.tasks"] }]), null, agents, tools);
    expect(moved).toMatchObject({ tasks: [{ agent: "syncer" }], moved: ['"Look" goes to syncer instead of analyst: it has platform.workspaces, platform.tasks'] });
    // Saving a file is a declared need, and with a tool too the one agent that has both is chosen.
    expect(readPlan(plan([{ title: "Save", goal: "Write the list.", agent: "analyst", needs: ["files.write"] }]), null, agents, tools)).toMatchObject({ tasks: [{ agent: "developer" }] });
    expect(readPlan(plan([{ title: "Save", goal: "Write what platform.tasks returns.", agent: "developer", needs: ["files.write", "platform.tasks"] }]), null, agents, tools)).toMatchObject({ tasks: [{ agent: "syncer-writer" }] });
    // A goal that only names a tool or a file may be reviewing it: its text is never read for needs.
    expect(readPlan(plan([{ title: "Review", goal: "Review the definitions of platform.tasks and host.restart, and the files under /work and /out/report.md.", agent: "analyst" }]), null, agents, tools)).toMatchObject({ tasks: [{ agent: "analyst" }], moved: [] });
  });
  it("is refused only when no agent has all that a task needs", () => {
    expect(readPlan(plan([{ title: "Look", goal: "Call platform.repeats.", agent: "developer", needs: ["platform.repeats"] }]), null, agents, ["platform.repeats"]))
      .toMatchObject({ problem: expect.stringContaining("platform.repeats (agents that have it: none)") });
    expect(readPlan(plan([{ title: "Look", goal: "Use both.", agent: "analyst", needs: ["task.note", "platform.tasks"] }]), null, agents, tools)).toMatchObject({ problem: expect.stringContaining("no one agent has all") });
  });
});

describe("what an agent says it did", () => {
  it("reads a BLOCKED first line as the agent saying it cannot do the task", () => {
    expect(blockedReason("BLOCKED: no write tool\nI looked around.")).toBe("no write tool");
    expect(blockedReason("Done.\nBLOCKED: not a first line")).toBeUndefined();
    expect(blockedReason("blocked:")).toBe("no reason given");
  });
  it("finds the files a result says it saved, not the ones it only names or reads", () => {
    const result = "I read /out/old.md for context.\nSaved the list to /out/improvements.md.\nThe report is written in `/work/improvements.md`, done.";
    expect(claimedFiles(result)).toEqual(["/out/improvements.md", "/work/improvements.md"]);
    expect(claimedFiles("Saved /out/logs/{a.txt,b.txt}.")).toEqual(["/out/logs/a.txt", "/out/logs/b.txt"]);
    expect(claimedFiles("I wrote /out/a.md after reading /work/.workspace/manifest.json and /work/.workspace/memory/x.md")).toEqual(["/out/a.md"]);
  });
  it("claims nothing in a sentence that says a file is absent, and leaves it to the reviewer", () => {
    for (const line of ["- /out/raw/a.json was never written", "I wrote nothing under /out/raw/.", "No file saved: /out/x.json is not present", "The claim on /out/b.md is withdrawn; it wasn't created"]) expect(claimedFiles(line), line).toEqual([]);
    expect(claimedFiles("Saved /out/a.md. /out/b.md was not written.")).toEqual(["/out/a.md"]);
  });
  it("matches a name that holds a wildcard with the files kept", () => {
    const claims = claimedFiles("Saved /out/runs-*.json, **/out/a.md** and /out/raw/<id>.txt, and all of /out/raw/*.");
    expect(claims).toEqual(["/out/runs-*.json", "/out/a.md", "/out/raw/*.txt", "/out/raw/*"]);
    expect(unkeptClaim(claims, new Set(["runs-1.json", "a.md", "raw/7.txt"]), [])).toBeUndefined();
    expect(unkeptClaim(claims, new Set(["a.md", "raw/7.txt"]), [])).toContain('"/out/runs-*.json" was saved');
  });
  it("is one plain file for an agent that cannot write: the one its task asks for", () => {
    expect(answerFile("Saved to /out/report.md.", "Do the job.")).toBe("report.md");
    expect(answerFile("Saved /out/raw/, /out/raw/*.txt and /out/report.md.", "Do the job.")).toBe("report.md");
    expect(answerFile("Saved /out/notes.md and /out/report.md.", "Leave /out/report.md.")).toBe("report.md");
    expect(answerFile("Saved /out/notes.md and /out/report.md.", "Do the job.")).toBeUndefined();
    expect(answerFile("Saved /out/raw/a.txt and /out/raw.", "Do the job.")).toBeUndefined();
    // A sentence in doubt names it only when the task asks for it.
    expect(answerFile("Saved to /out/report.md with no open issues.", "Leave /out/report.md.")).toBe("report.md");
    expect(answerFile("Saved to /out/report.md with no open issues.", "Do the job.")).toBeUndefined();
  });
  it("finds nothing wrong when every claimed file is kept, and says what is lost otherwise", () => {
    expect(unkeptClaim(["/out/a.md"], new Set(["a.md"]), [])).toBeUndefined();
    expect(unkeptClaim(["/work/app/src/x.ts"], new Set(), ["app"])).toBeUndefined();
    expect(unkeptClaim(["/out/deck", "/out/deck/"], new Set(["deck/a.pptx"]), [])).toBeUndefined();
    expect(unkeptClaim(["/out/other/"], new Set(["deck/a.pptx"]), [])).toContain("/out/other");
    expect(unkeptClaim(["/out/a.md", "/work/b.md"], new Set(["a.md"]), [])).toContain('"/work/b.md" was saved, but nothing was kept there');
  });
});

describe("a task with sub-tasks", () => {
  const child = (id: string, state: "done" | "running" | "failed" | "stopped" | "waiting", result: string | null = null) => ({ id, state, result });
  it("is done when all are done, with the result of its last sub-task that was not skipped", () => {
    expect(groupOutcome([child("a", "done", "first"), child("b", "done", "second"), child("c", "done", "skipped")], false)).toEqual({ state: "done", result: "second" });
    expect(groupOutcome([child("a", "done", "skipped")], false)).toEqual({ state: "done", result: "skipped" });
    expect(groupOutcome([child("a", "done", "first"), child("b", "running")], false)).toEqual({ state: "running" });
  });
  it("gives the list of its copies' results when it is a for_each step", () => expect(groupOutcome([child("a", "done", "x"), child("b", "done", "y")], true)).toEqual({ state: "done", result: '["x","y"]' }));
  it("needs a person when a sub-task failed or was stopped", () => {
    expect(groupOutcome([child("a", "done", "x"), child("b", "failed"), child("c", "waiting")], false)).toEqual({ state: "needs_you", need: { kind: "failed-subtask", taskId: "b" } });
    expect(groupOutcome([child("a", "stopped")], false)).toEqual({ state: "needs_you", need: { kind: "failed-subtask", taskId: "a" } });
  });
});

describe("an attempt that fails, recovered by its cause", () => {
  const infra = { infrastructure: true };
  const retry = (tries: number, delayMs: number) => ({ action: "retry", tries, delayMs, countsAsTry: true });

  it("tries an infrastructure failure again for about seven hours with a growing wait, and nothing else", () => {
    expect(recoveryOf("endpoint", { tries: 0 }, infra)).toEqual(retry(1, 5_000));
    expect(recoveryOf("setup", { tries: 2 }, infra)).toEqual(retry(3, 80_000));
    expect(recoveryOf(undefined, { tries: 3 }, infra)).toEqual(retry(4, 300_000));
    expect(recoveryOf("endpoint", { tries: MAX_ATTEMPTS - 2 }, infra)).toEqual(retry(MAX_ATTEMPTS - 1, 3_600_000));
    expect(recoveryOf("endpoint", { tries: MAX_ATTEMPTS - 1 }, infra)).toMatchObject({ action: "fail", spent: true });
    // An agent that used up its limit, or a failure of its own, fails.
    expect(recoveryOf(undefined, { tries: 0 }, { infrastructure: false })).toEqual({ action: "fail", tries: 0, delayMs: 0, countsAsTry: false });
    expect([1, 2, 3, 4, 5, 6, 7, 12, 40].map(backoffMs)).toEqual([5_000, 20_000, 80_000, 300_000, 900_000, 1_800_000, 3_600_000, 3_600_000, 3_600_000]);
    expect([MAX_ATTEMPTS, Array.from({ length: MAX_ATTEMPTS - 1 }, (_, i) => backoffMs(i + 1)).reduce((a, b) => a + b, 0) / 3_600_000]).toEqual([13, expect.closeTo(6.9, 0)]);
  });

  it("goes on at once after a lost runner, and counts afresh when the work was saved since the loss before", () => {
    expect(recoveryOf("runner-lost", { tries: 0 }, infra)).toEqual(retry(1, 0));
    expect(recoveryOf("runner-lost", { tries: 1 }, infra)).toEqual(retry(2, 5_000));
    expect(recoveryOf("runner-lost", { tries: MAX_ATTEMPTS - 1 }, { ...infra, savedSince: true })).toEqual(retry(1, 0));
    expect(recoveryOf("runner-lost", { tries: MAX_ATTEMPTS - 1 }, infra)).toMatchObject({ action: "fail", spent: true });
    // Work that moves and loses its runner for ever still ends.
    expect(recoveryOf("runner-lost", { tries: 0 }, { ...infra, savedSince: true, losses: MAX_SLICES - 1 })).toMatchObject({ action: "fail", spent: true });
  });

  it("fails an attempt that went round in circles: another run would too, and it is looked into", () => {
    expect(recoveryOf("stalled", { tries: 0 }, { infrastructure: false })).toEqual({ action: "fail", tries: 0, delayMs: 0, countsAsTry: false });
  });

  it("waits for a model that cannot be reached without using a try, and counts tries after 100 times in a row", () => {
    const away = { ...infra, unreachable: true };
    expect(recoveryOf("endpoint", { tries: 2 }, away)).toEqual({ ...retry(2, 5_000), countsAsTry: false });
    expect(recoveryOf("endpoint", { tries: MAX_ATTEMPTS - 1 }, { ...away, outages: 40 })).toEqual({ ...retry(MAX_ATTEMPTS - 1, 3_600_000), countsAsTry: false });
    expect(recoveryOf("endpoint", { tries: 0 }, { ...away, outages: 100 })).toEqual(retry(1, 5_000));
  });

  it("waits at least as long as a rate limit asks", () => {
    expect(recoveryOf("rate-limit", { tries: 0 }, { ...infra, retryAfterMs: 600_000 })).toEqual(retry(1, 600_000));
    expect(recoveryOf("rate-limit", { tries: 3 }, { ...infra, retryAfterMs: 1_000 })).toEqual(retry(4, 300_000));
    expect(recoveryOf("rate-limit", { tries: 0 }, { ...infra, retryAfterMs: 90 * 86_400_000 })).toEqual(retry(1, 86_400_000));
    expect(recoveryOf("rate-limit", { tries: MAX_ATTEMPTS - 1 }, infra)).toMatchObject({ action: "fail", spent: true });
  });

  it("goes on once with the conversation compacted after an overflow", () => {
    expect(recoveryOf("overflow", { tries: 0 }, { infrastructure: false })).toEqual({ ...retry(1, 0), compact: true });
    expect(recoveryOf("overflow", { tries: 1 }, { infrastructure: false, compacted: true })).toMatchObject({ action: "fail" });
  });

  it("asks for a bad answer three times in all, then a person", () => {
    expect(recoveryOf("bad-answer", { tries: 0 }, infra)).toEqual(retry(1, 5_000));
    expect(recoveryOf("bad-answer", { tries: 1 }, { ...infra, badAnswers: 1 })).toEqual(retry(2, 20_000));
    expect(recoveryOf("bad-answer", { tries: 2 }, { ...infra, badAnswers: 2 })).toMatchObject({ action: "person", why: "bad-answer" });
  });

  it("tries a sandbox that ran out of memory once more with more, and only when its runner has more to give", () => {
    expect(recoveryOf("memory", { tries: 0 }, { infrastructure: false, canGrow: true })).toEqual(retry(1, 0));
    expect(recoveryOf("memory", { tries: 1 }, { infrastructure: false, canGrow: true, grown: true })).toMatchObject({ action: "fail" });
    expect(recoveryOf("memory", { tries: 0 }, { infrastructure: false, canGrow: false })).toMatchObject({ action: "fail" });
  });

  it("waits for a budget without using a try, and asks a person about a merge conflict", () => {
    expect(recoveryOf("budget", { tries: 4 }, { infrastructure: false })).toEqual({ action: "wait", tries: 4, delayMs: 0, countsAsTry: false });
    expect(recoveryOf("conflict", { tries: 0 }, { infrastructure: false })).toMatchObject({ action: "person", why: "conflict" });
  });
});

describe("a proposal's saving", () => {
  it("is said when it is large and all that was tried passes, never for work that only fails faster", () => {
    const tried = (state: "passed" | "failed"): ProposalCase[] => [{ name: "a", title: "A", before: { state, runs: 1, passed: 1, tokens: 1000, microUsd: 0 }, after: { state, runs: 1, passed: 1, tokens: 300, microUsd: 0 } }];
    const cost = { unit: "tokens" as const, before: 1000, after: 300 };
    expect(savingOf({ verdict: "unchanged", cases: tried("passed"), cost })).toBeCloseTo(0.7);
    expect(savingOf({ verdict: "unchanged", cases: tried("failed"), cost })).toBeUndefined();
    expect(savingOf({ verdict: "regressed", cases: tried("passed"), cost })).toBeUndefined();
    expect(savingOf({ verdict: "unchanged", cases: tried("passed"), cost: { ...cost, after: 800 } })).toBeUndefined();
  });
});

describe("what done means", () => {
  const asked = [{ id: "c1", text: "Login works" }, { id: "c2", text: "A test covers it" }];
  const verdict = (criteria: unknown, pass = true) => readVerdict("", { pass, score: 0.9, findings: "ok", criteria } as never) as NonNullable<ReturnType<typeof readVerdict>>;

  it("a pass with an unmet criterion is a fail, whatever the checker says of the whole and whatever its score", () => {
    const unmet = verdict([{ id: "c1", status: "met", evidence: "a" }, { id: "c2", status: "unmet", evidence: "no test" }]);
    expect(passes(unmet, null)).toBe(false);
    expect(afterCheck({ maxRounds: 3, targetScore: null, approve: false, round: 1 }, unmet)).toEqual({ next: "again", round: 2 });
    expect(passes(verdict([{ id: "c1", status: "unknown", evidence: "" }, { id: "c2", status: "na", evidence: "" }]), null)).toBe(true);
  });
  it("a check of a goal judges the criteria it was asked, calls one it left out unknown, and names the unmet ones in its findings", () => {
    const judged = judgeGoal(verdict([{ id: "c2", status: "unmet", evidence: "no test" }, { id: "c9", status: "unmet", evidence: "" }, { id: "c1", status: "sure" }]), asked);
    expect(judged).toMatchObject({ pass: false, criteria: [{ id: "c1", status: "unknown" }, { id: "c2", status: "unmet" }] });
    expect(judged.findings).toBe("ok\n\n- Not met: A test covers it (no test)");
    expect(judgeGoal(verdict([{ id: "c1", status: "met", evidence: "" }]), asked).pass).toBe(true);
    expect(judgeGoal(verdict([{ id: "c1", status: "met", evidence: "" }], false), asked).pass).toBe(false);
  });
  it("reads the planner's outcome with its tasks, leaves one out that says nothing, and refuses one of more than twelve criteria", () => {
    const agents = new Map([["dev", { tools: [], writes: true }]]);
    const plan = (outcome: unknown) => readPlan("", { summary: "s", outcome, tasks: [{ title: "T", goal: "G", agent: "dev", after: [] }] } as never, agents);
    expect(plan({ acceptance: ["It works", "It works"], deliverables: ["/out/a.md"], note: "x" })).toMatchObject({ outcome: { acceptance: [{ id: "c1", text: "It works" }], constraints: [], deliverables: ["a.md"] } });
    expect(plan({})).not.toHaveProperty("outcome");
    expect(plan(null)).not.toHaveProperty("outcome");
    expect(plan({ acceptance: Array.from({ length: 13 }, (_, at) => `c${at}`) })).toMatchObject({ problem: expect.stringContaining("outcome") as string });
  });
});

describe("what Brain verifies by running", () => {
  const items = [{ kind: "command" as const, name: "pnpm test", command: "pnpm test" }, { kind: "tool" as const, name: "health.read", tool: "health.read", input: {} }];
  it("takes one row for each thing it asked, and one the runner says nothing of did not pass", () => {
    expect(readRows(items, { verification: [{ kind: "command", name: "other", pass: true, exit: 0 }] })).toEqual([
      { kind: "command", name: "pnpm test", pass: true, exit: 0 }, { kind: "tool", name: "health.read", pass: false, tail: "The runner reported nothing of this." },
    ]);
    expect(readRows(items, null).map((row) => row.pass)).toEqual([false, false]);
  });
  it("says what failed with the end of what it printed, and only the same output twice ends the rounds", () => {
    const findings = verificationFindings([{ kind: "file", name: "a.md", pass: true }, { kind: "command", name: "pnpm test", pass: false, exit: 1, tail: "1 failed" }]);
    expect(findings).toBe("Verification failed.\n\n- the command `pnpm test` failed with exit code 1\n\n```\n1 failed\n```");
    expect(unchanged(findings, findings)).toBe(true);
    expect(unchanged(findings, findings.replace("1 failed", "2 failed"))).toBe(false);
    expect(verificationFindings([{ kind: "file", name: "a.md", pass: true }])).toBe("Verified: the file a.md was kept.");
  });
  it("fills a Play's values into a tool's input, a lone placeholder keeping the value's own type", () => {
    expect(fillInput({ url: "https://x.test/{{issue}}", number: "{{delivery.pull_request.number}}", list: ["{{item}}", 3], none: "{{nope}}" }, scope)).toEqual({ url: "https://x.test/Login fails", number: 7, list: [{ title: "a" }, 3], none: "" });
  });
  it("reads a tool's expect against its result", () => {
    expect(expectHolds("result.ok == true", { ok: true })).toBe(true);
    expect(expectHolds('result.items.0.state != "down"', { items: [{ state: "up" }] })).toBe(true);
    expect(expectHolds("result.ok == true", { ok: "true" })).toBe(false);
    expect(expectHolds('result == "up"', "up")).toBe(true);
    expect(parseExpect("ok == true")).toBeUndefined();
  });
});

describe("a change of a plan", () => {
  const task = (id: string, after: string[] = [], more: Partial<ReplanTask> = {}): ReplanTask => ({ id, title: `Task ${id}`, parent: null, group: false, started: true, after, ...more });
  // a -> b -> c; d stands alone; g groups g1 and g2 and waits for a; e waits for g and has not started.
  const tasks = [task("a"), task("b", ["a"]), task("c", ["b"]), task("d"), task("g", ["a"], { group: true }), task("g1", [], { parent: "g" }), task("g2", [], { parent: "g" }), task("e", ["g"], { started: false })];
  const agents = new Map([["dev", { tools: ["deploy.restart"], writes: true }], ["reader", { tools: [], writes: false }]]);
  const facts = { tasks, play: false, agents, tools: ["deploy.restart"] };
  const read = (answer: object, more: Partial<typeof facts> = {}) => readReplan(JSON.stringify(answer), null, { ...facts, ...more });
  const redone = (answer: object): string[] => { const found = read(answer); return "problem" in found ? [found.problem] : found.redo.map((entry) => `${entry.id}${entry.because ? `<${entry.because}` : ""}`).sort(); };

  it("does again every started task that builds on one done again or dropped, groups included, unless it is kept by name", () => {
    expect(redone({ redo: [{ id: "a", why: "wrong" }] })).toEqual(["a", "b<a", "c<b", "g1<a", "g2<a"]);
    // Kept by name, a task stands, and so does what builds only on it.
    expect(redone({ redo: [{ id: "a", why: "wrong" }], keep: ["b", "g1"] })).toEqual(["a", "g2<a"]);
    expect(redone({ drop: [{ id: "b", why: "no" }] })).toEqual(["c<b"]);
    // A task of a group changes what the group came to; what builds on the group and has not started is left as it is.
    expect(redone({ redo: [{ id: "g1", why: "again" }] })).toEqual(["g1"]);
    // Naming a group does again what is under it.
    expect(redone({ redo: [{ id: "g", why: "again" }], keep: ["g2"] })).toEqual(["g1<g"]);
    const answer = read({ summary: "s", redo: [{ id: "d", why: "again", goal: "Look elsewhere.", agent: "reader" }] });
    expect(answer).toMatchObject({ summary: "s", redo: [{ id: "d", goal: "Look elsewhere.", agent: "reader" }], drop: [], add: [] });
    expect("keep" in answer && [...answer.keep].sort()).toEqual(["a", "b", "c", "e", "g1", "g2"]);
  });

  it("drops what is under a dropped task, and adds tasks that wait for tasks the goal has or earlier added ones", () => {
    expect(read({ drop: [{ id: "g", why: "no" }] })).toMatchObject({ drop: [{ id: "g" }, { id: "g1", why: "no" }, { id: "g2", why: "no" }] });
    expect(read({ add: [{ title: "New", goal: "x", agent: "dev", after: ["d", "Task a"] }, { title: "Next", goal: "y", agent: "reader", after: ["New"], needs: ["deploy.restart"] }] }))
      .toMatchObject({ add: [{ title: "New", after: ["d", "Task a"] }, { title: "Next", agent: "dev" }], moved: [expect.stringContaining("goes to dev instead of reader")] });
  });

  it("is refused in words when it cannot be made", () => {
    const refused = (answer: object, more: Partial<typeof facts> = {}): string => { const found = read(answer, more); return "problem" in found ? found.problem : "taken"; };
    expect(refused({ redo: [{ id: "zz", why: "x" }] })).toContain("no task of this goal");
    expect(refused({ keep: ["a"], redo: [{ id: "a", why: "x" }] })).toContain("named once");
    expect(refused({ redo: [{ id: "a" }] })).toContain("say why");
    expect(refused({ drop: [{ id: "g" }], keep: ["g1"] })).toContain("under it");
    expect(refused({ redo: [{ id: "a", why: "x", agent: "nobody" }] })).toContain("no agent of this workspace");
    expect(refused({ redo: [{ id: "a", why: "x", agent: "reader" }] }, { tasks: [task("a", [], { needs: ["files.write"] })] })).toContain("it lacks files.write");
    expect(refused({ add: [{ title: "Task a", goal: "x", agent: "dev", after: [] }] })).toContain("repeats the title");
    expect(refused({ add: [{ title: "New", goal: "x", agent: "dev", after: ["nothing"] }] })).toContain("is not an earlier task");
    expect(refused({ add: [{ title: "New", goal: "x", agent: "dev" }] }, { play: true })).toContain("add no task");
    expect(refused({ redo: [{ id: "a", why: "x", agent: "dev" }] }, { play: true })).toContain("its agent stays");
    expect(refused({ keep: "a" })).toContain("The change is not");
    expect(refused({ redo: [{ id: "g", why: "x", goal: "Other." }] })).toContain("made of the tasks under it");
    // A Play's goal may still rewrite words, do again and drop.
    expect(refused({ redo: [{ id: "a", why: "x", goal: "Other." }], drop: [{ id: "d" }] }, { play: true })).toBe("taken");
  });
});
