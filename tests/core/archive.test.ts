import type { JobOffer } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archiveIdle, OPEN_GOALS } from "../../apps/governor/src/tasks/archive";
import { forgetEnded } from "../../apps/governor/src/trust/retention";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** Archiving (docs/model.md, "The limits of a goal"): an unfinished goal nothing happens to is stopped, saying so, and a retry takes it up again. */
const DAY = 86_400_000;
const clock = testClock();
let harness: Harness;
let driver: Driver;
let workspaceId: string;
const play = 'title = "Ask"\n[[step]]\nid = "ask"\nagent = "dev"\ngoal = "Ask."\napprove = true\n';

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Archive", { agents: { dev: {}, planner: {} }, brain: "[limits]\narchive_after_days = 3\n", plays: { ask: play } }));
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Asked.", planner: () => ({ output: { summary: "plan", tasks: [{ title: "do", goal: "Do it.", agent: "dev", after: [] }] } }) });
});
afterAll(() => harness.close());

/** Days pass, and the admin signs in again. */
let admin: Client;
const later = async (days: number): Promise<void> => { clock.advance(days * DAY); admin = await harness.signIn("ada@example.com"); };
const task = (taskId: string) => getTask(admin, workspaceId, taskId);
const create = async (input: { play: string } | { goal: string }): Promise<string> => (await admin.command("task.create", { workspaceId, ...input })).taskId;
const archive = () => archiveIdle(harness.governor.gov);
const archived = (taskId: string) => harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.archived'").all(`task:${taskId}`) as Array<{ payload: string }>;

describe("an unfinished goal nothing happens to", () => {
  it("is stopped after archive_after_days with the words that say so, proved, and revived by a retry", async () => {
    await later(0);
    const taskId = await create({ play: "ask" });
    await driver.drain();
    expect((await task(step(await task(taskId), "ask").id)).needs?.kind).toBe("sign-off");
    await later(2);
    expect(archive()).toBe(0);
    // Something happens: the count of days starts again.
    await admin.command("task.steer", { workspaceId, taskId, priority: "high" });
    await later(2);
    expect(archive()).toBe(0);
    await later(1.1);
    expect(archive()).toBe(1);
    const stopped = await task(taskId);
    expect([stopped.state, stopped.result]).toEqual(["stopped", "Archived: nothing happened for 3 days. Retry to continue"]);
    expect([archived(taskId).length, stopped.proof?.summary?.state, stopped.proof?.summary?.result]).toEqual([1, "stopped", "Archived: nothing happened for 3 days. Retry to continue"]);
    expect(archive()).toBe(0);
    // It has not finished its work: nothing it holds is forgotten, long past what an ended goal keeps, and no date says otherwise.
    await later(400);
    expect([await forgetEnded(harness.governor.gov), (await task(taskId)).proof?.bytesUntil, (await task(taskId)).proof?.proofUntil, (await task(taskId)).proof?.forgotten]).toEqual([0, null, null, false]);
    await admin.command("task.retry", { workspaceId, taskId });
    expect([(await task(taskId)).state, (await task(taskId)).result]).toEqual(["running", null]);
    await driver.drain();
    await admin.command("task.check", { workspaceId, taskId: step(await task(taskId), "ask").id, pass: true, findings: "" });
    expect((await task(taskId)).state).toBe("done");
    // What ended is never archived.
    await later(10);
    expect(archive()).toBe(0);
  });

  it("is named in Health and kept whole until a person closes it for good, after which retention applies as to any goal that ended", async () => {
    await later(0);
    const taskId = await create({ play: "ask" });
    await driver.drain();
    await later(4);
    expect(archive()).toBe(1);
    const health = async () => (await admin.query("health", { workspaceId })).archived;
    const named = await health();
    expect([named.goals.map((goal) => goal.taskId), named.count, (await task(taskId)).proof?.archived]).toEqual([[taskId], 1, true]);
    // A token drives work, but what lets Brain forget a goal's work is a person's word.
    const { token } = await admin.command("token.create", { workspaceId, name: "pipeline", role: "member" });
    const refused = await harness.anonymous.fetch("/v1/command", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ type: "task.stop", idempotencyKey: "close-by-token", input: { workspaceId, taskId } }) });
    expect([refused.status, (await refused.text()).includes("Only a person closes an archived goal for good")]).toEqual([403, true]);
    await later(30);
    // Health reads the archived goals at most once a minute, but a goal closed is named no longer.
    expect((await health()).count).toBe(1);
    await admin.command("task.stop", { workspaceId, taskId });
    const closed = await task(taskId);
    expect([closed.state, closed.result, closed.proof?.archived, closed.proof!.bytesUntil! - closed.proof!.at, (await health()).count]).toEqual(["stopped", "Closed for good after it was archived", undefined, 7 * DAY, 0]);
    // It is closed once: an ended goal is not stopped again.
    await expect(admin.command("task.stop", { workspaceId, taskId })).rejects.toMatchObject({ code: "CONFLICT" });
    // Retention counts from that word, not from the day it was archived.
    const forgot = async (): Promise<number> => { await forgetEnded(harness.governor.gov); return harness.governor.gov.db.prepare("SELECT 1 FROM events WHERE subject=? AND type='retention.forgot'").all(`task:${taskId}`).length; };
    expect(await forgot()).toBe(0);
    await later(8);
    expect(await forgot()).toBe(1);
  });

  it("brings a plan that nobody confirmed back to be confirmed, not to run", async () => {
    await later(0);
    const taskId = await create({ goal: "Plan something." });
    await driver.step();
    expect((await task(taskId)).needs?.kind).toBe("confirm-plan");
    await later(4);
    expect(archive()).toBe(1);
    await admin.command("task.retry", { workspaceId, taskId });
    expect([(await task(taskId)).needs?.kind, await driver.claim()]).toEqual(["confirm-plan", null]);
    await admin.command("task.confirm", { workspaceId, taskId });
    await driver.drain();
    expect((await task(taskId)).state).toBe("done");
  });

  it("is left alone while an attempt runs, waits for its time, or a call's outcome is not known, and with archive_after_days = 0", async () => {
    await later(0);
    const running = await create({ play: "ask" });
    const offer = (await driver.claim()) as JobOffer;
    await driver.ack(offer);
    await later(4);
    expect(archive()).toBe(0);
    // The attempt waits for a set time.
    harness.governor.gov.db.prepare("UPDATE attempts SET state='queued', runner_id=NULL, available_at_ms=? WHERE id=?").run(clock.nowMs() + 30 * DAY, offer.attemptId);
    expect(archive()).toBe(0);
    harness.governor.gov.db.prepare("UPDATE attempts SET available_at_ms=0 WHERE id=?").run(offer.attemptId);
    const { id } = harness.governor.gov.db.prepare("SELECT task_id AS id FROM attempts WHERE id=?").get(offer.attemptId) as { id: string };
    harness.governor.gov.db.prepare(`INSERT INTO tool_calls(id, workspace_id, task_id, attempt_id, tool, effect, input_json, input_digest, output_json, outcome, created_at_ms) VALUES ('unknown-1',?,?,?,'deploy.restart','write','{}','sha256:0','{"unknown":true}','failed',?)`).run(workspaceId, id, offer.attemptId, 0);
    expect(archive()).toBe(0);
    harness.governor.gov.db.prepare("DELETE FROM tool_calls WHERE id='unknown-1'").run();
    const { content } = await admin.query("file.read", { workspaceId, path: "brain.toml" });
    await admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: content.replace("archive_after_days = 3", "archive_after_days = 0") }] });
    expect(archive()).toBe(0);
    await admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content }] });
    // A queued attempt that is due and was never taken is no reason to keep a goal.
    expect(archive()).toBe(1);
    expect((await task(running)).state).toBe("stopped");
  });

  it("is found among the open goals of one workspace, by an index", () => {
    const plan = (harness.governor.gov.db.prepare(`EXPLAIN QUERY PLAN ${OPEN_GOALS}`).all(workspaceId, 0) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    expect(plan).toContain("tasks_workspace_state");
  });
});
