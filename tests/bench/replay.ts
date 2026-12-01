import { ok, strictEqual } from "node:assert/strict";
import type { VerificationRow, JsonValue } from "@brain/contracts";
import { enrolRunner, type Reply, type Turn } from "../core/driver";
import { createHarness } from "../core/harness";
import { getTask, makeWorkspace, pass, testClock } from "../core/work";
import type { Scenario } from "./scenario";

/** What the scripted model uses for the task as the workspace does it, and as the improved instructions make it. */
const BEFORE = 12_000;
const AFTER = 7_000;
const ledger = 'description = "Reads the ledger."\neffect = "read"\n[inputs.day]\ntype = "string"\nrequired = true\n';

export const replayTask: Scenario = {
  id: "replay",
  title: "Replay successful historical task",
  required: "Measure efficiency improvement",
  method: "A task that succeeded is kept as an evaluation case and replayed from its recorded tool answers, first as the workspace is, then with changed instructions that are not written to it. Pass: both replays are scored with their model tokens against the original, the difference is measured, and no real tool, effect or person is involved. The model is a script, so the figures show what is measured, not what a model saves.",
  deterministic: true,
  async run(bench) {
    const clock = testClock();
    const harness = await createHarness({ clock, fetch: () => Promise.resolve(new Response("{}")) });
    try {
      const { workspaceId } = await makeWorkspace(harness, "Replays", { agents: { dev: { tools: ["ledger.read"] } }, tools: { "ledger.read": ledger }, plays: { total: 'title = "Total"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Give today\'s total."\n' } });
      let spends = BEFORE;
      let real = 0;
      const dev = async (turn: Turn): Promise<Reply> => {
        if (turn.offer.mocks) {
          const found = turn.offer.mocks.find((mock) => mock.tool === "ledger.read");
          await turn.event({ kind: "tool.call", callId: "replayed", tool: "ledger.read", effect: "read", input: { day: "monday" } });
          await turn.event({ kind: "tool.result", callId: "replayed", outcome: found?.outcome ?? "failed", output: found?.output ?? null });
        } else { real += 1; await turn.tool("ledger.read", { day: "monday" }, { total: 41 }); }
        return { result: "The total is 41.", usage: { inputTokens: spends - 100, outputTokens: 100, turns: 1 } };
      };
      const verify = ({ offer }: Turn): Reply => ({ output: { verification: (offer.verify ?? []).map((item): VerificationRow => ({ kind: item.kind, name: item.name, pass: true })) as unknown as JsonValue } });
      const driver = await enrolRunner(harness, { dev, checker: () => pass(), "@verify": verify });
      const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "total" });
      await driver.drain();
      const original = await getTask(harness.admin, workspaceId, taskId);
      strictEqual(original.state, "done", original.state);
      const { content } = await harness.admin.query("file.read", { workspaceId, path: `work/${taskId}/evaluation.md` });
      await harness.admin.command("file.write", { workspaceId, files: [{ path: "memory/eval-total.md", content }] });
      const evaluate = async (candidate?: { files: Array<{ path: string; content: string }> }) => {
        const started = await harness.admin.command("task.create", { workspaceId, evaluate: { cases: ["eval-total"], ...(candidate ? { candidate: { files: candidate.files, remove: [] } } : {}) } });
        await driver.drain();
        const run = await getTask(harness.admin, workspaceId, started.taskId);
        strictEqual(run.report?.state, "passed", JSON.stringify(run.report));
        return run.report;
      };
      const calls = real;
      const asIs = await evaluate();
      spends = AFTER;
      const changed = await evaluate({ files: [{ path: "agents/dev/prompt.md", content: "You are the dev. Read the ledger once and answer in one line.\n" }] });
      strictEqual(real, calls, "a replay ran a real tool");
      ok(changed.tokens < asIs.tokens, "the change measured no improvement");
      bench.record(harness);
      return { measures: { "tokens of the original": BEFORE, "tokens replayed as the workspace is": asIs.tokens, "tokens replayed with the change": changed.tokens, "saved": `${Math.round((1 - changed.tokens / asIs.tokens) * 100)}%`, "real tool runs in replays": real - calls } };
    } finally { harness.close(); }
  },
};
