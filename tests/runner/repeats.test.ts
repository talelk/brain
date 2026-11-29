import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttemptEventBody, JsonValue } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { FixtureEngine } from "../../apps/runner/src/engines/fixture";
import { runEngine } from "../../apps/runner/src/engines/run";
import { tempDir } from "./git-repo";

/**
 * The repeat guard of an attempt (docs/model.md, "Long work"): eight times the same call with the same result, with nothing new in between,
 * ends the attempt as stalled; the fourth time says so to the agent.
 */
async function run(lines: readonly string[]) {
  const root = tempDir("repeats");
  const dirs = { work: join(root, "work"), out: join(root, "out"), state: join(root, "state") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.work, "a.txt"), "the same");
  const events: AttemptEventBody[] = [];
  const answers: string[] = [];
  const result = await runEngine({
    engine: new FixtureEngine(),
    spec: {
      attemptId: "a1", instructions: "You work.", task: `[work attempt, round 1]\n${lines.map((line) => `FIXTURE ${line}`).join("\n")}`, model: { baseUrl: "", token: "", name: "" }, native: "all",
      workDir: dirs.work, outDir: dirs.out, stateDir: dirs.state, tools: [{ name: "status.check", description: "Reads.", inputSchema: { type: "object" }, effect: "read" }, { name: "task.note", description: "Notes.", inputSchema: { type: "object" }, effect: "read" }],
      limits: { timeoutMs: 60_000, maxTokens: 0, maxMicroUsd: 0, maxTurns: 0 },
    },
    executeTool: async (tool: string, input: JsonValue) => { const answer = tool === "task.note" ? "noted" : "still pending"; answers.push(`${answer} ${JSON.stringify(input)}`); return answer; },
    emit: (event) => void events.push(event), signal: new AbortController().signal,
  });
  return { result, events };
}
const times = (n: number, line: string): string[] => Array.from({ length: n }, () => line);
const said = (events: readonly AttemptEventBody[]): string => events.map((event) => (event.kind === "text" ? event.text : "")).join("\n");

describe("an attempt that repeats itself", () => {
  it("is told at the fourth identical call of a workspace tool and ends as stalled at the eighth", async () => {
    const seven = await run([...times(7, "tool status.check {}"), "reply done"]);
    expect(seven.result).toMatchObject({ ok: true, text: "done" });
    const { result, events } = await run([...times(12, "tool status.check {}"), "reply done"]);
    expect(result).toMatchObject({ ok: false, failure: { reason: "stalled", cause: "stalled", infrastructure: false } });
    expect(result.failure?.detail).toContain("status.check was made 8 times");
    expect(events.length).toBeGreaterThan(0);
  });

  it("shows the agent the warning in the answer of the call", async () => {
    const { result } = await run([...times(4, "tool status.check {}"), "reply %last%"]);
    expect(result.text).toContain("still pending");
    expect(result.text).toContain("4th time this call gave this same result");
  });

  it("counts the engine's own calls too, and says in the record what it cannot add to their answers", async () => {
    const { result, events } = await run([...times(10, "read a.txt"), "reply done"]);
    expect(result.failure).toMatchObject({ reason: "stalled" });
    expect(said(events)).toContain("4th time this call gave this same result");
  });

  it("starts again when the attempt does something new, and a note is nothing new", async () => {
    // The same check after each change is no loop.
    const changing = await run([...Array.from({ length: 10 }, (_, i) => [`write f${i}.txt ${i}`, "read a.txt"]).flat(), "reply done"]);
    expect(changing.result).toMatchObject({ ok: true });
    // Two calls taken in turns for ever are one, and writing notes in between changes nothing.
    const circling = await run([...Array.from({ length: 10 }, (_, i) => ["read a.txt", "tool status.check {}", `tool task.note {"text": "note ${i}"}`]).flat(), "reply done"]);
    expect(circling.result.failure).toMatchObject({ reason: "stalled" });
  });
});
