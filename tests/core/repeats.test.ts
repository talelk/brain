import type { JsonValue } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repeatsOf } from "../../apps/governor/src/tools/repeats";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Harness } from "./harness";
import { fail, makeWorkspace, pass, testClock } from "./work";

/** What `platform.repeats` says of repeated work (docs/model.md, "Capitalisation"): what each time cost, the best and the dearest, and their calls, with nothing secret in them. */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let workspaceId: string;

const SECRET = "hunter2-the-deploy-password";
const BEARER = "Bearer abcDEF1234567890xyz";
const play = (agent: string, review: boolean): string => `title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "${agent}"\n${review ? 'review_by = "checker"\n' : ""}goal = "{{what}}"\n`;

interface Said { tokens: number; usd: number; id: string; first_pass: boolean; model: string | null; engine: string | null; active_s: number; workspace: string }
interface Call { tool: string; native?: boolean; input: string; ok?: boolean; output?: string }
interface Candidate {
  agent: string; count: number; tools: string[]; cost: { unit: string; median: number; min: number; max: number }; spread?: number; wasted_tokens: number;
  best?: Said; worst: Said; tasks: Said[]; traces: Array<{ id: string; workspace: string; calls: Call[]; more_calls?: number }>; varies: Array<{ tool: string; nth: number; fields: string[] }>;
}
const found = (): Candidate[] => (repeatsOf(harness.governor.gov, 30) as unknown as { candidates: Candidate[] }).candidates;

beforeAll(async () => {
  harness = await createHarness({ clock });
  const sentBack = new Set<string>();
  driver = await enrolRunner(harness, {
    // The second release is sent back once, so it is done twice and not at the first try.
    checker: ({ offer }) => {
      const work = JSON.stringify(offer);
      if (!work.includes("release two") || sentBack.has("two")) return pass();
      sentBack.add("two");
      return fail("Read the whole log.");
    },
    dev: async ({ offer, event, ran }) => {
      const release = /release (\w+)/u.exec(offer.task.goal)![1]!;
      const tokens = { one: 1000, two: 2000, three: 3000, four: 4000, five: 9000 }[release]!;
      await event({ kind: "native.call", callId: "n1", name: "bash", input: { command: `grep error /var/log/${release}.log --password ${SECRET}`, timeout: 30 } });
      await event({ kind: "native.result", callId: "n1", ok: true, output: `0 errors in ${release}; sent ${BEARER} with ${SECRET}` });
      await event({ kind: "tool.call", callId: "t1", tool: "lint.run", effect: "read", input: { path: "." } });
      await ran("t1", "succeeded", { ok: true, token: "plain-words-a-key-says-secret" });
      await event({ kind: "native.call", callId: "n2", name: "bash", input: { command: "date" } });
      await event({ kind: "native.result", callId: "n2", ok: false, output: "no clock" });
      clock.advance(tokens);
      return { result: "Checked.", usage: { inputTokens: tokens, microUsd: tokens * 2, turns: 1 } };
    },
    scribe: () => "Written.",
  });
  ({ workspaceId } = await makeWorkspace(harness, "Delta", { agents: { dev: { native: "all", tools: ["lint.run"] }, scribe: {}, checker: {} }, tools: { "lint.run": 'description = "Lints."\neffect = "read"\n' }, plays: { job: play("dev", true), note: play("scribe", false) }, brain: "[healing]\nmode = \"off\"\n" }));
  await harness.admin.command("secret.set", { workspaceId, name: "deploy", value: SECRET });
  for (const release of ["one", "two", "three", "four", "five"]) {
    await harness.admin.command("task.create", { workspaceId, play: "job", inputs: { what: `Check the nightly build of release ${release} for errors` } });
    await driver.drain();
  }
  for (const week of ["one", "two", "three", "four"]) await harness.admin.command("task.create", { workspaceId, play: "note", inputs: { what: `Write the weekly summary of week ${week}` } });
  await driver.drain();
});
afterAll(() => harness.close());

describe("repeated work", () => {
  it("says what each time cost, how far apart they are, and which was best and dearest", () => {
    const [dev, scribe] = found();
    expect(dev).toMatchObject({ agent: "dev", count: 5, tools: ["lint.run"], cost: { unit: "usd", median: 0.008, min: 0.002, max: 0.018 }, spread: 9, wasted_tokens: 1000 + 4000 + 3000 + 4000 + 9000 - 5 * 1000 });
    expect(dev!.tasks.map((job) => [job.tokens, job.usd, job.first_pass])).toEqual([[1000, 0.002, true], [4000, 0.008, false], [3000, 0.006, true], [4000, 0.008, true], [9000, 0.018, true]]);
    expect(dev!.tasks[0]).toMatchObject({ workspace: "delta", engine: "fixture", active_s: expect.any(Number) as number });
    expect(dev!.tasks[0]!.model).not.toBeUndefined();
    expect(dev!.best!.id).toBe(dev!.tasks[0]!.id);
    expect(dev!.worst.id).toBe(dev!.tasks[4]!.id);
    // Work nothing says a price or a use of: compared in tokens, with no ratio, and after what wastes more.
    expect(scribe).toMatchObject({ agent: "scribe", cost: { unit: "tokens", median: 0, min: 0, max: 0 }, wasted_tokens: 0 });
    expect(scribe!.spread).toBeUndefined();
  });

  it("shows up to three traces with the engine's own calls in order, the fields that changed, and nothing secret", () => {
    const [dev] = found();
    expect(dev!.traces.map((trace) => trace.id)).toEqual([dev!.best!.id, dev!.worst.id, dev!.tasks[3]!.id]);
    expect(dev!.traces[0]!.calls.map((call) => [call.tool, call.native === true, call.ok])).toEqual([["bash", true, true], ["lint.run", false, true], ["bash", true, false]]);
    expect(dev!.traces[0]!.calls[0]!.input).toBe('{"command":"grep error /var/log/one.log --password [secret]","timeout":30}');
    expect(dev!.traces[0]!.calls[0]!.output).toBe("0 errors in one; sent Bearer [redacted] with [secret]");
    expect(dev!.traces[0]!.calls[1]!.output).toBe('{"ok":true,"token":"[redacted]"}');
    const everything = JSON.stringify(found());
    for (const leak of ["hunter2", "abcDEF1234567890xyz", "plain-words-a-key"]) expect(everything, leak).not.toContain(leak);
    // Only the command of the first call changes from one time to another.
    expect(dev!.varies).toEqual([{ tool: "bash", nth: 1, fields: ["command"] }]);
  });

  it("keeps what an answer holds bounded, and shows the workspace tools alone once the events are forgotten", () => {
    const { db } = harness.governor.gov;
    const long = JSON.stringify({ kind: "native.call", callId: "n9", name: "bash", input: { command: `echo ${"x".repeat(5000)}` } } satisfies JsonValue);
    for (const { id } of db.prepare("SELECT id FROM attempts WHERE workspace_id=? AND agent='dev'").all(workspaceId) as Array<{ id: string }>) {
      for (let seq = 100; seq < 130; seq += 1) db.prepare("INSERT INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,?,?)").run(id, seq, 1, "native.call", long);
    }
    const [dev] = found();
    expect(dev!.traces[0]!.calls).toHaveLength(15);
    expect(dev!.traces[0]!.more_calls).toBeGreaterThan(0);
    expect(dev!.traces[0]!.calls.at(-1)!.input.length).toBeLessThan(360);
    expect(JSON.stringify(dev!.traces).length).toBeLessThan(49_000);
    db.prepare("DELETE FROM attempt_events WHERE attempt_id IN (SELECT id FROM attempts WHERE workspace_id=?)").run(workspaceId);
    expect(found()[0]!.traces[0]!.calls.map((call) => call.tool)).toEqual(["lint.run"]);
  });
});
