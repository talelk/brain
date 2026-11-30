import { existsSync } from "node:fs";
import { join } from "node:path";
import type { JsonSchema, VerificationRow } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { bareRepository } from "./git-repo";
import { markerScript, runnerWorld } from "./world";

/** A replay and a tool's test (docs/model.md, "Evaluation cases"; docs/architecture.md section 6): what the runner runs for real, and what it never does. */
const SCHEMA: JsonSchema = { type: "object", properties: { lines: { type: "integer" } }, additionalProperties: false };
const GOAL = 'FIXTURE tool deploy.mark {"lines": 5}\nFIXTURE tool ledger.read {"lines": 1}\nFIXTURE tool deploy.mark {"lines": 9}\nFIXTURE tool ledger.read {"lines": 2}\nFIXTURE reply %last%';

describe("a replay", () => {
  const run = async (replay: boolean) => {
    const { gov, runner, stateDir } = await runnerWorld({ capabilities: ["bash", "native-tools"] });
    gov.secrets["deploy-key"] = "very-secret-value";
    const offer = gov.offer({
      tools: [gov.tool("deploy.mark", { script: markerScript(stateDir, "marked"), inputSchema: SCHEMA, effect: "write", secrets: ["deploy-key"] }), gov.tool("ledger.read", { script: markerScript(stateDir, "read"), inputSchema: SCHEMA })],
      task: { goal: GOAL },
      ...(replay ? { mocks: [{ tool: "deploy.mark", input: { lines: 5 }, output: { sent: "as recorded" }, outcome: "succeeded" }, { tool: "ledger.read", input: { lines: 7 }, output: { total: 41 }, outcome: "succeeded" }] } : {}),
    });
    await runner.runOnce();
    return { gov, offer, stateDir, results: gov.eventsOf(offer.attemptId, "tool.result").map((event) => [event.outcome, event.output]) };
  };

  it("answers every call from the recordings: no script runs, nothing is asked for and no secret is leased", async () => {
    const { gov, offer, stateDir, results } = await run(true);
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded" });
    // The marker the tools would leave is not there: nothing of them ran.
    expect([existsSync(join(stateDir, "marked")), existsSync(join(stateDir, "read"))]).toEqual([false, false]);
    expect(gov.secretRequests).toEqual([]);
    expect(gov.toolCalls).toEqual([]);
    // The same input gets its recording; another input of the tool gets the next unused one; with none left it fails and says so.
    expect(results).toEqual([
      ["succeeded", { sent: "as recorded" }],
      ["succeeded", { total: 41 }],
      ["failed", { error: expect.stringContaining("no recording of deploy.mark") as string }],
      ["failed", { error: expect.stringContaining("no recording of ledger.read") as string }],
    ]);
  });

  it("would otherwise run them: the same work with no recordings leaves its marker", async () => {
    const { gov, stateDir } = await run(false);
    expect([existsSync(join(stateDir, "marked")), existsSync(join(stateDir, "read"))]).toEqual([true, true]);
    expect(gov.secretRequests.length).toBeGreaterThan(0);
  });

  it("verifies a tool the case expects from its recordings", async () => {
    const { gov, runner, stateDir } = await runnerWorld({ capabilities: ["bash", "native-tools"] });
    const offer = gov.offer({
      kind: "check", tools: [gov.tool("health.read", { script: markerScript(stateDir, "health") })], mocks: [{ tool: "health.read", input: {}, output: { ok: true }, outcome: "succeeded" }],
      verify: [{ kind: "tool", name: "health.read", tool: "health.read", input: {}, expect: "result.ok == true" }], projects: [{ name: "shop", repo: bareRepository({ "a.txt": "a\n" }).repo, branch: "main", access: "read", network: ["example.com"] }],
    });
    await runner.runOnce();
    expect((gov.completions.get(offer.attemptId)!.output as unknown as { verification: VerificationRow[] }).verification).toMatchObject([{ kind: "tool", pass: true }]);
    expect(existsSync(join(stateDir, "health"))).toBe(false);
  });
});

describe("a tool's test", () => {
  const HERE = (said: string, code = 0): string => `#!/usr/bin/env bash\ntest -f "$(dirname "$0")/run.sh" || exit 9\ncat >/dev/null\necho "\${BRAIN_SECRET_KEY:-no secret}"\necho '${said}'\nexit ${code}\n`;
  it("runs test.sh, not run.sh, with no secret, and passes only when it ends well and says ok, and one that says it was skipped proved nothing", async () => {
    const { gov, runner, stateDir } = await runnerWorld();
    gov.secrets["key"] = "very-secret-value";
    const tool = (name: string, test: string) => {
      const made = gov.tool(name, { script: markerScript(stateDir, name), secrets: ["key"] });
      return { ...made, files: [...made.files, { path: "test.sh", ...gov.blob(test) }] };
    };
    const offer = gov.offer({
      kind: "check", tools: [tool("good.one", HERE("good.one: ok")), tool("bad.exit", HERE("bad.exit: ok", 1)), tool("bad.word", HERE("done")), tool("none.run", HERE("none.run: skipped (jq missing)"))],
      verify: ["good.one", "bad.exit", "bad.word", "none.run"].map((name) => ({ kind: "proof" as const, name, tool: name })),
    });
    await runner.runOnce();
    const rows = (gov.completions.get(offer.attemptId)!.output as unknown as { verification: VerificationRow[] }).verification;
    expect(rows.map((row) => [row.kind, row.name, row.pass, row.skipped === true])).toEqual([["proof", "good.one", true, false], ["proof", "bad.exit", false, false], ["proof", "bad.word", false, false], ["proof", "none.run", false, true]]);
    expect(rows[1]?.tail).toContain("no secret");
    expect(existsSync(join(stateDir, "good.one"))).toBe(false);
    expect(gov.secretRequests).toEqual([]);
  });
});
