import { describe, expect, it } from "vitest";
import { EVIDENCE_KEPT, evidenceOf, normalised, progressAfter, type Facts } from "../../apps/governor/src/tasks/progress";

/** Progress (docs/model.md, "Progress"): what counts as evidence, and when it is new. */
const nothing: Facts = { files: [], calls: [], verified: [], met: [], accepted: [] };
const call = (output: string, input = "sha256:a") => ({ tool: "bash", input, output, ok: true });

describe("evidence", () => {
  it("is each different thing once: a diff, a file, a verification, a criterion, an accepted result, a plan, a call and its answer", () => {
    const facts: Facts = {
      diff: "sha256:d", files: [{ name: "a.md", digest: "sha256:1" }, { name: "a.md", digest: "sha256:1" }], verified: ["t file a.md"], met: ["It works"], accepted: [{ task: "t", result: "Done." }], plan: "[]",
      calls: [call("ok"), call("ok"), call("ok", "sha256:b"), { ...call("ok"), ok: false }],
    };
    expect(evidenceOf(facts).map((entry) => entry.split(":")[0])).toEqual(["diff", "file", "verified", "met", "accepted", "plan", "call", "call", "call"]);
    expect(evidenceOf(nothing)).toEqual([]);
  });

  it("is not new for another time, count or spacing in an answer, and is new for other words or another input", () => {
    expect(normalised("  load:  0.42 at 12:31:07,\n 3 tasks ")).toBe("load: 0.0 at 0:0:0, 0 tasks");
    const one = evidenceOf({ ...nothing, calls: [call("took 12 ms at 10:01")] });
    expect(evidenceOf({ ...nothing, calls: [call("took 7 ms at 23:59")] })).toEqual(one);
    expect(evidenceOf({ ...nothing, calls: [call("failed after 12 ms")] })).not.toEqual(one);
    expect(evidenceOf({ ...nothing, calls: [call("took 12 ms at 10:01", "sha256:b")] })).not.toEqual(one);
  });

  it("counts what the goal did not have, and the tokens since it last found something; the answer is kept and not counted", () => {
    const first = progressAfter(["call:a", "call:b"], new Set(), undefined, 500, "I looked.");
    expect(first).toMatchObject({ new: 2, since: 0, counted: 0, result: expect.stringMatching(/^result:/u) as string });
    const again = progressAfter(["call:a"], new Set(first.set), first, 700, "I looked once more, and say so at length.");
    expect(again).toMatchObject({ set: ["call:a"], new: 0, since: 700, counted: 700 });
    // A person let the goal go on: the count that asks starts again, the one shown goes on.
    const after = progressAfter([], new Set(first.set), { since: 700, counted: 0 }, 100, null);
    expect(after).toEqual({ set: [], new: 0, since: 800, counted: 100 });
    expect(progressAfter(["call:c"], new Set(first.set), after, 100, "")).toMatchObject({ new: 1, since: 0, counted: 0 });
  });

  it("keeps at most so many digests on an attempt, the new ones first, so they are not new again", () => {
    const old = Array.from({ length: EVIDENCE_KEPT }, (_, i) => `call:old${i}`);
    const many = progressAfter([...old, "call:new"], new Set(old), undefined, 0, null);
    expect([many.set.length, many.set[0], many.new]).toEqual([EVIDENCE_KEPT, "call:new", 1]);
  });
});
