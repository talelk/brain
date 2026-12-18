import type { ProofRecord } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { proofMarkdown, scrubbed, uncertaintyOf, type OpenFacts } from "../../apps/governor/src/trust/proof";

/** The proof of a goal (docs/model.md, "The proof of a goal"): what is open, what leaves it, and the document a person reads. */
const nothing: OpenFacts = { criteria: [], missingFiles: [], checker: [], tasks: [], failedVerifications: [], unknownCalls: [], failedCalls: [], unpriced: [] };

describe("what a goal leaves open", () => {
  it("is every criterion not shown to hold, what is missing, unknown or unfinished, and what nobody else checked, the gravest first", () => {
    const open = uncertaintyOf({
      criteria: [{ text: "met", state: "met" }, { text: "left", state: "na" }, { text: "unmet", state: "unmet" }, { text: "unsure", state: "unknown" }, { text: "never", state: "unchecked" }, { text: "forgiven", state: "waived" }],
      missingFiles: ["report.md"], checker: ["peak load"], failedVerifications: ["look: pnpm test"], unknownCalls: [{ text: "send: message.send" }], failedCalls: [{ text: "post: ticket.close", reason: "Answered 400" }], unpriced: ["local"],
      tasks: [{ title: "alone", state: "done", skipped: false, passed: false }, { title: "fine", state: "done", skipped: false, passed: true }, { title: "skip", state: "done", skipped: true, passed: false }, { title: "broke", state: "failed", skipped: false, passed: false }],
    });
    expect(open.map((one) => `${one.kind} ${one.text}`)).toEqual([
      "unknown-call send: message.send", "failed-call post: ticket.close", "unfinished broke", "criterion unmet", "criterion unsure", "criterion never", "missing-file report.md", "verification look: pnpm test", "waived forgiven",
      "unchecked alone", "skipped skip", "checker peak load", "unpriced local",
    ]);
    expect(uncertaintyOf(nothing)).toEqual([]);
  });
});

describe("what leaves the proof", () => {
  it("has every secret taken out of it whole, and only then cut", () => {
    const secret = "s3cr3t-value-of-some-length";
    const long = `${"x".repeat(990)}${secret} and more`;
    const out = scrubbed({ title: long, rows: [{ tail: `a ${secret} b`, pass: true, n: 2, none: null }] }, (text) => text.replaceAll(secret, "[secret]"));
    expect(JSON.stringify(out)).not.toContain("s3cr3t");
    expect(out.rows[0]).toEqual({ tail: "a [secret] b", pass: true, n: 2, none: null });
    expect(out.title).toMatch(/\[cut: \d+ more characters\]$/u);
  });
});

describe("the document", () => {
  const record: ProofRecord = {
    version: 1,
    summary: { state: "done", verified: false, waived: true, result: "", criteria: { met: 0, total: 1 }, verifications: { passing: 0, total: 0 }, checks: { brain: 0, agent: 0, person: 1 }, approvals: { person: 0, standing: 0 }, people: { asked: 2, waitedMs: 1_500_000 }, receipts: { signed: 1, runs: 1 }, files: 0, changes: 0, pullRequests: 0, open: [], openCount: 1, unpriced: false },
    goal: { taskId: "t_1", title: "Make it\nfast", state: "done", startedBy: "Ann", startedAt: 0, endedAt: 3_600_000 },
    objective: { text: "Make the page fast.\n## Not a heading of the proof", constraints: ["Read only"] },
    criteria: [{ text: "Under a second", state: "waived", evidence: "" }], baseline: null, result: "It is faster.", verification: [],
    changes: { deliverables: [{ path: "report.md", file: null }], diffs: [], files: [], pullRequests: [{ project: "shop", number: 7, url: "https://example.com/7", state: "open" }], effects: [] },
    configuration: { snapshot: "sha256:1", commit: "abc", play: null, packs: [{ name: "base", release: 2, digest: "sha256:2" }, { name: "own", release: null }] },
    execution: [], approvals: [], uncertainty: [{ kind: "waived", text: "Under a second" }],
    cost: { microUsd: 1500, inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, unpriced: true, activeMs: 90_000, elapsedMs: 3_600_000 }, failures: [], retries: 0, omitted: { execution: 3 },
  };

  it("answers every question of the proof, says what it cannot, and keeps what agents wrote apart from its own headings", () => {
    const text = proofMarkdown(record);
    expect(text.split("\n").filter((line) => line.startsWith("## "))).toEqual(["Objective", "Baseline", "Result", "Verification", "Changes", "Configuration", "Execution", "Approvals", "Remaining uncertainty", "Cost", "People", "Failures and retries"].map((name) => `## ${name}`));
    expect(text).toContain("# Proof of work: Make it fast");
    expect(text).toContain("## People\n\nA person was asked for 2 decisions; the goal waited 25 min for one.");
    expect(text).toContain("accepted by a person although its check had not passed");
    expect(text).toContain("A receipt shows which enrolled runner signed what it sent, not that the conclusion is right.");
    expect(text).toContain("Not recorded: no task saved what it measured before the work, as baseline.md.");
    expect(proofMarkdown({ ...record, baseline: { task: "Measure", measured: "p95 1,850 ms\n## Not a heading of the proof" } }))
      .toContain("## Baseline\n\nSaved by Measure as baseline.md:\n\n> p95 1,850 ms\n> ## Not a heading of the proof\n");
    expect(text).toContain("> ## Not a heading of the proof");
    expect(text).toContain("Accepted without being shown to hold: Under a second");
    expect(text).toContain("- Pack base@2, sha256:2\n- Pack own (as Brain ships it)");
    expect(text).toContain("- and 3 more, in the audit log");
    expect(text).toContain("- At least $0.0015 (some of the work used a model with no price)");
  });
});
