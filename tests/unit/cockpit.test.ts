import type { Attempt, Check, SubtaskSummary, Task, TaskNeed, TaskState } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { activeMs, handedOver, headlineOf, inOrder, keptVerified, leafSteps, needsOf, nowOf, partOf, resultFiles, savedAt, segmentOf, stepsOf, tally, workUnderWay } from "../../apps/web/src/lib/progress";
import { deedText } from "../../apps/web/src/lib/format";
import { curve, layout } from "../../apps/web/src/lib/graph";
import { elapsedLabel } from "../../apps/web/src/lib/timeline";
import { said } from "../../apps/web/src/lib/said";

/** What the page of a goal derives from its record (docs/model.md, "The page of a goal"). */

const sub = (id: string, state: TaskState, more: Partial<SubtaskSummary> = {}): SubtaskSummary => ({
  id, workspaceId: "w", parentId: "g", rootId: "g", title: id, goalTitle: "Goal", agent: "worker", state, needs: null, play: null, stepId: null, round: 1, microUsd: 0, createdAt: 1, updatedAt: 1,
  finishedAt: null, waitingForYou: 0, paused: false, goal: id, waitsFor: [], ...more,
});
const attempt = (id: string, taskId: string, state: Attempt["state"], more: Partial<Attempt> = {}): Attempt => ({
  id, taskId, kind: "work", agent: "worker", state, round: 1, runner: null, engine: null, model: null, result: null, failure: null, usage: { microUsd: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
  priced: true, createdAt: 0, startedAt: null, finishedAt: null, savepointAt: null, yield: null, ...more,
});
const check = (taskId: string, pass: boolean, by = "checker", round = 1): Check => ({ id: 1, taskId, round, by: { kind: "agent", id: by, name: by }, pass, score: null, findings: "", at: 1 });
const goal = (more: Partial<Task> = {}): Task => ({
  ...sub("g", "running", { parentId: null, agent: null }), result: null, output: null, snapshotDigest: "sha256:0" as Task["snapshotDigest"], data: "internal", createdBy: "u", steer: { priority: "normal", paused: false }, queued: null,
  settings: { reviewBy: null, maxRounds: 3, targetScore: null, approve: false, when: null, candidates: null, judge: null }, subtasks: [], attempts: [], checks: [], approvals: [], toolCalls: [], toolCallCount: 0,
  unknownCalls: [], inputs: null, plan: null, notes: [], artifacts: [], pullRequests: [], usage: { microUsd: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, budget: null, outcome: null, progress: null, proof: null, heal: null, learned: null, handoff: null, handover: null, report: null, documents: [], version: 1, ...more,
});

describe("the steps of a goal", () => {
  const record = goal({
    subtasks: [
      sub("publish", "waiting", { waitsFor: ["draft", "research"] }),
      sub("draft", "running", { waitsFor: ["research"] }),
      sub("research", "done"),
      sub("check", "done"),
      sub("skip", "done"),
      sub("ask", "needs_you", { needs: { kind: "answer", question: "?" }, updatedAt: 5 }),
      sub("broken", "failed"),
      sub("held", "ready", { paused: true }),
      sub("next", "ready"),
    ],
    attempts: [
      attempt("a1", "research", "succeeded"), attempt("a2", "draft", "running", { startedAt: 100, doing: [{ kind: "tool", label: "web.fetch", at: 1 }, { kind: "status", label: "pi runs agent worker", at: 2 }] }), attempt("a3", "check", "succeeded"),
      attempt("a4", "broken", "failed", { failure: { reason: "limit", detail: "Out of turns", infrastructure: false } }),
    ],
    checks: [check("research", true), check("check", false)],
  });

  it("are listed in the order they run, each with the word its record earns: verified only for a passing check of its round", () => {
    const steps = stepsOf(record);
    expect(inOrder(record.subtasks).map((task) => task.id).slice(0, 3)).toEqual(["research", "draft", "publish"]);
    expect(Object.fromEntries(steps.map((step) => [step.task.id, step.state]))).toEqual({
      research: "verified", draft: "working", publish: "waiting", check: "done", skip: "skipped", ask: "needs", broken: "failed", held: "paused", next: "queued",
    });
    expect(steps.find((step) => step.task.id === "research")?.checkedBy?.name).toBe("checker");
    expect(steps.find((step) => step.task.id === "draft")?.working).toMatchObject({ agent: "worker", since: 100, doing: { label: "web.fetch" } });
    expect(steps.find((step) => step.task.id === "publish")?.after.map((task) => task.id)).toEqual(["draft"]);
    expect(steps.find((step) => step.task.id === "broken")?.reason).toBe("Out of turns");
    // A skipped step and an unchecked one are done and never counted as verified.
    expect(tally(leafSteps(record))).toEqual({ total: 9, verified: 1, done: 3 });
    expect(keptVerified(record)).toBe(1);
    expect(leafSteps(record).map((step) => segmentOf(step.state))).toContain("waiting");
  });

  it("a check of an earlier round verifies nothing", () => {
    expect(stepsOf(goal({ subtasks: [sub("a", "done", { round: 2 })], attempts: [attempt("x", "a", "succeeded")], checks: [check("a", true, "checker", 1)] }))[0]?.state).toBe("done");
  });

  it("puts what is under a task after it, and counts only what does work of its own", () => {
    const nested = goal({ subtasks: [sub("each", "running", { agent: null }), sub("two", "waiting", { parentId: "each" }), sub("one", "done", { parentId: "each" })] });
    expect(stepsOf(nested).map((step) => [step.task.id, step.depth])).toEqual([["each", 0], ["two", 1], ["one", 1]]);
    expect(leafSteps(nested).map((step) => step.task.id)).toEqual(["two", "one"]);
  });

  it("a goal that is one agent's work is its own only step; one still planned has none", () => {
    expect(stepsOf(goal({ agent: "healer" })).map((step) => step.task.id)).toEqual(["g"]);
    expect(stepsOf(goal())).toEqual([]);
  });
});

describe("how a goal stands", () => {
  const running = { attempts: [attempt("a", "s", "running", { startedAt: 1000 })], subtasks: [sub("s", "running")] };
  it("says one thing first", () => {
    expect(headlineOf(goal(running), true)).toBe("running");
    expect(headlineOf(goal({ attempts: [attempt("a", "g", "running", { kind: "plan" })] }), true)).toBe("planning");
    expect(headlineOf(goal({ subtasks: [sub("s", "ready")], attempts: [attempt("a", "s", "queued")] }), true)).toBe("queued");
    expect(headlineOf(goal({ ...running, paused: true }), true)).toBe("finishing");
    expect(headlineOf(goal({ subtasks: [sub("s", "ready")], paused: true }), true)).toBe("paused");
    expect(headlineOf(goal({ ...running, waitingForYou: 1 }), true)).toBe("needs");
    expect(headlineOf(goal({ ...running, waitingForYou: 1 }), false)).toBe("others");
    expect(headlineOf(goal({ state: "done", subtasks: [sub("s", "done")], checks: [check("s", true)] }), true)).toBe("verified");
    expect(headlineOf(goal({ state: "done", subtasks: [sub("s", "done")] }), true)).toBe("done");
    expect(headlineOf(goal({ state: "done", waived: true, subtasks: [sub("s", "done")], checks: [check("s", true)] }), true)).toBe("waived");
    expect(headlineOf(goal({ state: "failed" }), true)).toBe("failed");
  });

  it("counts the time at work, running attempts until now, and the work a direction would end", () => {
    const record = goal({ attempts: [attempt("a", "s", "succeeded", { startedAt: 0, finishedAt: 60_000 }), attempt("b", "s", "running", { startedAt: 100_000 }), attempt("c", "s", "running", { kind: "check", startedAt: 100_000 }), attempt("d", "s", "queued")] });
    expect(activeMs(record, 130_000)).toBe(120_000);
    expect(workUnderWay(record).map((one) => one.id)).toEqual(["b"]);
  });

  it("lists what waits for a person, the longest waiting first", () => {
    const need: TaskNeed = { kind: "sign-off" };
    const record = goal({ subtasks: [sub("late", "needs_you", { needs: need, updatedAt: 9 }), sub("early", "needs_you", { needs: need, updatedAt: 2 }), sub("fine", "done")] });
    expect(needsOf(record).map((task) => task.id)).toEqual(["early", "late"]);
  });

  it("says since when a lost runner would cost: the oldest of the latest savings of the work under way", () => {
    expect(savedAt(goal({ attempts: [attempt("a", "x", "succeeded", { savepointAt: 5 })] }))).toBeUndefined();
    expect(savedAt(goal({ attempts: [attempt("a", "x", "held", { savepointAt: 10 }), attempt("b", "x", "queued"), attempt("c", "y", "running", { savepointAt: 40 })] }))).toBe(10);
  });

  it("narrows a record to one task, and keeps one file of each name, the latest", () => {
    const record = goal({
      subtasks: [sub("s", "done")], attempts: [attempt("a", "s", "succeeded"), attempt("b", "g", "succeeded", { kind: "plan" })], checks: [check("s", true), check("g", true)],
      artifacts: [{ digest: "sha256:1" as Task["snapshotDigest"], name: "r.md", kind: "output", mediaType: "text/markdown", bytes: 1, attemptId: "a" }, { digest: "sha256:2" as Task["snapshotDigest"], name: "r.md", kind: "output", mediaType: "text/markdown", bytes: 2, attemptId: "a" }],
    });
    expect(partOf(record, "s")).toMatchObject({ attempts: [{ id: "a" }], checks: [{ taskId: "s" }] });
    expect(partOf(record, "g").artifacts).toEqual([]);
    expect(resultFiles(record).map((file) => file.bytes)).toEqual([2]);
    // A file saved again counts as saved then: the list runs from the oldest saved to the newest.
    const saved = (name: string, bytes: number) => ({ digest: `sha256:${bytes}` as Task["snapshotDigest"], name, kind: "output", mediaType: "text/markdown", bytes, attemptId: "a" });
    expect(resultFiles(goal({ artifacts: [saved("a.md", 1), saved("b.md", 2), saved("a.md", 3)] })).map((file) => file.name)).toEqual(["b.md", "a.md"]);
    // Beside the goal the files that were asked for come before the pages drawn to check them, whenever those were saved.
    expect(handedOver(goal({ artifacts: [saved("figures.xlsx", 1), saved("report.docx", 2), saved("pages/page-1.png", 3), saved("pages/page-2.png", 4)] })).map((file) => file.name))
      .toEqual(["report.docx", "figures.xlsx", "pages/page-2.png", "pages/page-1.png"]);
  });
});

describe("what Brain does now", () => {
  const deed = { kind: "tool" as const, label: "message.send", at: 1 };
  const working = (more: Partial<Task> = {}): Task => goal({ title: "Weekly summary", subtasks: [sub("send", "running", { title: "Send it" }), sub("read", "running", { title: "Read" })], attempts: [attempt("a", "send", "running", { doing: [deed] }), attempt("b", "read", "running")], ...more });

  it("names the step under way, who is on it and the tool by its whole name, and counts the others", () => {
    expect(nowOf(working())).toMatchObject({ step: { id: "send" }, agent: "worker", deed: { label: "message.send" }, more: 1 });
    expect(deedText(deed)).toBe("using message.send");
    expect(deedText({ kind: "text", label: "Reading the log.", at: 1 })).toBe("Reading the log.");
  });

  it("says nothing of work that waits for a person, though its run is still under way, nor of a goal that ended", () => {
    const need: TaskNeed = { kind: "approval", approvalId: "ap" };
    const waits = goal({ title: "Post", agent: "worker", state: "needs_you", needs: need, attempts: [attempt("a", "g", "running", { doing: [deed] })] });
    expect(nowOf(waits)).toBeUndefined();
    const one = working({ subtasks: [sub("send", "needs_you", { needs: need }), sub("read", "running", { title: "Read" })] });
    expect(nowOf(one)).toMatchObject({ step: { id: "read" }, more: 0 });
    expect(nowOf(working({ state: "done" }))).toBeUndefined();
  });

  it("does not say the goal's own title again as its step", () => {
    expect(nowOf(goal({ title: "Say hello", agent: "worker", attempts: [attempt("a", "g", "running")] }))).toMatchObject({ step: null, agent: "worker", more: 0 });
    expect(nowOf(goal({ title: "Say hello", subtasks: [sub("s", "running", { title: "Say hello" })], attempts: [attempt("a", "s", "running")] }))).toMatchObject({ step: null });
  });

  it("a goal done with a call that did not go through is not said to be done and checked", () => {
    const proof = { summary: { calls: { failed: 1, unknown: 0 } } } as unknown as Task["proof"];
    expect(headlineOf(goal({ state: "done", subtasks: [sub("s", "done")], checks: [check("s", true)], proof }), true)).toBe("unmade");
  });
});

describe("the axis of a short goal", () => {
  it("counts minutes and seconds from the start", () => {
    expect([0, 5000, 65_000, -3].map(elapsedLabel)).toEqual(["0:00", "0:05", "1:05", "0:00"]);
  });
});

describe("the plan in a narrow place", () => {
  const boxes = ["goal", "research", "left", "right", "publish"].map((id) => ({ id, h: 74 }));
  const links = [["goal", "research"], ["research", "left"], ["research", "right"], ["left", "publish"], ["right", "publish"]].map(([from, to]) => ({ from: from!, to: to! }));
  it("is read from the top: one row for each column, as wide as its widest row", () => {
    const wide = layout(boxes, links);
    const narrow = layout(boxes, links, true);
    expect(narrow.width).toBeLessThan(wide.width);
    expect(narrow.width).toBe(2 * 216 + 14);
    const y = (id: string): number => narrow.placed.get(id)!.y;
    expect([y("goal") < y("research"), y("research") < y("left"), y("left") === y("right"), y("right") < y("publish")]).toEqual([true, true, true, true]);
    expect(curve(narrow.placed.get("goal")!, narrow.placed.get("research")!, true)).toContain(`M${narrow.placed.get("goal")!.x + 108},74 C`);
  });
});

describe("what Brain wrote", () => {
  it("says the planner's note in the interface's words, its summary as written and each changed agent", () => {
    expect(said('Plan: Look first. Agents changed to fit what they can do: "Trace" goes to ops instead of dev: it has host.logs; "Fix" goes to dev instead of ops: it has files.write.'))
      .toBe("Plan: Look first.\nAgents were changed to fit what they can do: “Trace” goes to ops instead of dev: it has host.logs. “Fix” goes to dev instead of ops: it has files.write.");
    expect(said("Plan: Nothing more.")).toBe("Plan: Nothing more.");
  });
});
