import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Reply } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/**
 * Progress (docs/model.md, "Progress"): counted from the record, kept when the bytes are forgotten, and a goal that goes on without finding
 * anything new waits for a person; an attempt that repeats itself fails and is looked into.
 */
let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;
let off: string;

const play = `title = "Study"
[outcome]
acceptance = ["The cause is named"]
[[step]]
id = "look"
agent = "dev"
goal = "Look."
review_by = "checker"
max_rounds = 10
`;
const agents = { dev: {}, checker: {} };
beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Progress", { agents, brain: "[limits]\nstagnation_tokens = 1000\n", plays: { study: play } }));
  ({ workspaceId: off } = await makeWorkspace(harness, "Unwatched", { agents, brain: "[limits]\nstagnation_tokens = 0\n", plays: { study: play } }));
  member = await harness.member(workspaceId, "pia@example.com", "member");
  driver = await enrolRunner(harness);
});
afterAll(() => harness.close());

/** An answer that changes nothing and finds nothing, whatever it says. */
let said = 0;
const talk = (tokens: number): Reply => ({ result: `Still looking, take ${(said += 1)}: ${"abc".repeat(said)}`, usage: { inputTokens: tokens, outputTokens: 0 } });
/** A checker that sends the work back with something else each time, so that only stagnation can stop the rounds. */
let round = 0;
const sendBack = (): Reply => { round += 1; return { output: { pass: false, score: 0.1, findings: ["Name the cause.", "Show the query plan.", "Where is the baseline?", "Quote the log.", "Compare the releases.", "Time it again.", "Which table?", "What changed?"][round % 8] as string } }; };
const task = (taskId: string, ws = workspaceId) => getTask(harness.admin, ws, taskId);
const start = async (ws = workspaceId): Promise<string> => (await harness.admin.command("task.create", { workspaceId: ws, play: "study" })).taskId;
const look = async (taskId: string, ws = workspaceId) => task(step(await task(taskId, ws), "look").id, ws);
const evidence = (taskId: string) => harness.governor.gov.db.prepare("SELECT a.kind, json_extract(a.payload_json, '$.progress.new') AS found, json_extract(a.payload_json, '$.progress.since') AS since, json_array_length(a.payload_json, '$.progress.set') AS kept FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? ORDER BY a.rowid").all(taskId) as Array<{ kind: string; found: number; since: number; kept: number }>;

describe("a goal that goes on without finding anything new", () => {
  it("stops for a person once it has used stagnation_tokens, however much it said; Continue starts the count again", async () => {
    driver.script({ dev: () => talk(600), checker: sendBack });
    const taskId = await start();
    await driver.drain();
    const waiting = await look(taskId);
    expect(waiting).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "stalled", until: null, value: 1000, used: 1200 } });
    expect(waiting.needs).toMatchObject({ summary: expect.stringMatching(/1,200 tokens since it last found anything new.*Progress: 0 of 1 criterion met/u) as string });
    // Two work runs of 600 tokens: neither left anything, whatever it answered.
    expect(evidence(taskId).filter((one) => one.kind === "work").map((one) => [one.found, one.since])).toEqual([[0, 600], [0, 1200]]);
    expect((await task(taskId)).progress).toMatchObject({ criteria: { met: 0, total: 1 }, evidence: 0, fresh: 0, tokensSinceEvidence: 1200 });
    // Continue: the goal gets the same room again before it is asked once more, and the figure shown goes on counting.
    await member.command("task.checkpoint", { workspaceId, taskId: waiting.id });
    await driver.drain();
    expect((await look(taskId)).needs).toMatchObject({ reason: "stalled", used: 1200 });
    expect((await task(taskId)).progress?.tokensSinceEvidence).toBe(2400);
    await member.command("task.stop", { workspaceId, taskId });
  });

  it("does not stop while something new is found: a file, a call with another answer, a verification, an accepted result", async () => {
    let n = 0;
    driver.script({
      dev: async (turn) => {
        n += 1;
        if (n === 1) return { ...talk(900), files: { "notes.md": "first" } };
        if (n === 2) return { ...talk(900), patch: "diff --git a/x b/x\n+two\n" };
        if (n === 3) {
          await turn.event({ kind: "native.call", callId: "n1", name: "bash", input: { command: "uptime" } });
          await turn.event({ kind: "native.result", callId: "n1", ok: true, output: "load average: 0.42" });
          return talk(900);
        }
        // The same command, another time of day: nothing new.
        await turn.event({ kind: "native.call", callId: "n1", name: "bash", input: { command: "uptime" } });
        await turn.event({ kind: "native.result", callId: "n1", ok: true, output: "load  average: 0.97" });
        return talk(900);
      },
      checker: sendBack,
    });
    const taskId = await start();
    await driver.drain();
    expect((await look(taskId)).needs).toMatchObject({ kind: "checkpoint", reason: "stalled", used: 1800 });
    expect(evidence(taskId).filter((one) => one.kind === "work").map((one) => one.found)).toEqual([1, 1, 1, 0, 0]);
    expect((await task(taskId)).progress).toMatchObject({ evidence: 3, fresh: 0 });
    await member.command("task.stop", { workspaceId, taskId });
  });

  it("is never asked with stagnation_tokens = 0", async () => {
    driver.script({ dev: () => talk(5000), checker: () => ({ output: { pass: false, score: 0, findings: "The same." } }) });
    const taskId = await start(off);
    await driver.drain();
    expect((await look(taskId, off)).needs).toMatchObject({ kind: "check", repeated: true });
    await harness.admin.command("task.stop", { workspaceId: off, taskId });
  });

  it("counts what the goal met and verified once it is done, and keeps the count when the bytes are gone", async () => {
    driver.script({ dev: () => ({ result: "The cause is the missing index.", files: { "cause.md": "index" } }), checker: (turn) => (turn.offer.task.goalCheck ? { output: { pass: true, score: 1, findings: "ok", criteria: [{ id: "c1", status: "met", evidence: "cause.md" }], uncertainty: [] } } : pass()) });
    const taskId = await start();
    await driver.drain();
    const done = await task(taskId);
    // The file, the accepted result and the criterion met are three pieces of evidence; the result alone was none.
    expect([done.state, done.progress]).toEqual(["done", expect.objectContaining({ criteria: { met: 1, total: 1 }, evidence: 3, fresh: 1, tokensSinceEvidence: 0 })]);
    harness.governor.gov.db.prepare("DELETE FROM attempt_events").run();
    harness.governor.gov.db.prepare("DELETE FROM artifact_links").run();
    expect((await task(taskId)).progress).toMatchObject({ evidence: 3 });
  });
});

describe("an attempt that repeats itself", () => {
  it("fails as stalled, is not tried again, and is looked into; Insights counts it apart", async () => {
    driver.script({ dev: () => ({ outcome: "failed", result: "", failure: { reason: "stalled", cause: "stalled", detail: "the call bash was made 8 times with the same input and the same result, with nothing new in between", infrastructure: false } }) });
    const taskId = await start();
    await driver.step();
    const failed = await look(taskId);
    expect([failed.state, failed.attempts.length, failed.attempts[0]?.failure?.reason]).toEqual(["failed", 1, "stalled"]);
    const insights = await harness.admin.query("insights", { workspaceId, days: 7, timeZone: "UTC" });
    expect(insights.failures.map((failure) => failure.bucket)).toContain("stalled");
  });
});
