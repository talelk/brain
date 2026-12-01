import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { deliveriesSettled, deliverNotifications } from "../../apps/governor/src/integrations/outbox";
import { casPath, readArtifact } from "../../apps/governor/src/trust/artifacts";
import { manifestOf } from "../../apps/governor/src/workspace/store";
import { step } from "../core/work";
import { tempDir } from "../runner/git-repo";
import {
  answer, asked, atGate, clock, closeWorld, counting, db, decide, eventNumbers, faults, harness, launcherSocket, lostTokens, mcpCalls, openWorld, pendingApproval, received, record, repeated, report, resumed, runnerState, runs, savepoint, shape, start, startRunner, takeBack, tickets, toRest, workspaceId,
} from "./world";

/**
 * Crash injection (docs/architecture.md section 11): the real Governor, git store, runner and launcher, the runner a process of its own
 * that is killed, the Governor stopped and started again, a model whose connection drops, and no fault switch in the product. A tool marks
 * each time it runs and may kill the runner that started it; the test learns what happened from messages, exits, requests and the record,
 * never from a pause (world.ts). What a killed runner had saved is gone on from: its save points; an effect it cut is never made again unless that is
 * safe. One case is one `test()`.
 */
beforeAll(openWorld);
afterAll(async () => {
  process.stdout.write(`${report()}\n`);
  await closeWorld();
});

describe("crash injection", () => {
  test("the runner killed five times: the attempt completes, and every run's events and calls are on record", async () => {
    const taskId = await start("five");
    expect(await toRest("five kills")).toBe(5);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Survived: {\"ran\":true}" });
    expect(runs("crash.five")).toHaveLength(6);
    const [work, ...rest] = task.attempts;
    expect(rest.map((attempt) => attempt.kind)).toEqual(["check"]);
    // Six runs of one attempt: each has call ids of its own, and its events follow those of the run before. Each run after the first goes
    // on after the note the first one wrote, so the call that kills is the first it makes.
    expect(task.toolCalls.filter((call) => call.tool === "crash.five").map((call) => call.id)).toEqual(counting(6).map((fence) => `${work?.id}:${work?.id}-f${fence}-call-${fence === 1 ? 2 : 1}`));
    expect(task.notes.map((note) => note.text)).toEqual(["Looked."]);
    const numbers = eventNumbers(work?.id ?? "");
    expect(numbers).toEqual(counting(numbers.length));
    expect((db().prepare("SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id=? AND kind='tool.call' AND json_extract(body_json, '$.tool')='crash.five'").get(work?.id) as { n: number }).n).toBe(6);
    // The tokens used before the first save were counted lost once, not once for every kill: each later run adds only its own first reply.
    expect(lostTokens(work?.id ?? "")).toBeGreaterThanOrEqual(1100);
    expect(lostTokens(work?.id ?? "")).toBeLessThan(5 * 1100);
    expect(work?.savepointAt).toEqual(expect.any(Number));
  });

  test("killed five times along the work, each time during a call with an effect: its check finds it happened, and nothing done is done again", async () => {
    const taskId = await start("steps");
    expect(await toRest("five kills along the work")).toBe(5);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "All five." });
    const [work] = task.attempts;
    // Each cut call is unknown until its check, an act of its own, finds the mark left under its operation id.
    expect(task.attempts.map((attempt) => attempt.kind)).toEqual(["work", "act", "act", "act", "act", "act", "check"]);
    for (const word of ["one", "two", "three", "four", "five"]) expect(runs(`step.${word}`)).toEqual(["ran"]);
    const effects = task.toolCalls.filter((call) => call.effect === "write");
    expect(effects.map((call) => [call.outcome, call.reconciled?.by, call.reconciled?.happened])).toEqual(effects.map(() => ["succeeded", "check", true]));
    expect(repeated(work?.id ?? "")).toBe(0);
    expect(resumed(work?.id ?? "")).toHaveLength(5);
    expect(resumed(work?.id ?? "").every((line) => line.endsWith("the fixture session is reopened"))).toBe(true);
    const kept = task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name);
    expect(kept).toEqual([1, 2, 3, 4, 5].map((number) => `step${number}.md`));
    const patch = task.artifacts.filter((artifact) => artifact.kind === "patch").at(-1);
    const diff = new TextDecoder().decode(readArtifact(harness.governor.gov, patch?.digest as `sha256:${string}`));
    for (const number of [1, 2, 3, 4, 5]) expect(diff).toContain(`b/shop/step${number}.txt`);
    // A finished task keeps no engine session and no saved copy of /out, and none was ever shown.
    expect(db().prepare("SELECT 1 FROM artifact_links WHERE task_id=? AND kind='session'").get(work?.taskId)).toBeUndefined();
    expect(task.artifacts.some((artifact) => artifact.kind === ("session" as string))).toBe(false);
  });

  test("another runner with an empty state folder goes on with the same files, /out and session", async () => {
    const taskId = await start("other");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = db().prepare("SELECT id, runner_id AS runner FROM attempts WHERE state='running'").get() as { id: string; runner: string };
    takeBack("other runner");
    expect(await toRest("other runner", { stateDir: tempDir("crash-other") })).toBe(0);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "kept across runners" });
    expect((db().prepare("SELECT runner_id AS runner FROM attempts WHERE id=?").get(lost.id) as { runner: string }).runner).not.toBe(lost.runner);
    expect(resumed(lost.id)).toMatchObject([expect.stringContaining("1 changed files, 1 saved files): the fixture session is reopened") as string]);
    expect(task.toolCalls.filter((call) => call.tool === "deploy.ping")).toHaveLength(1);
    expect(repeated(lost.id)).toBe(0);
    expect(task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name)).toEqual(["notes.md"]);
  });

  test("an engine that cannot reopen the session goes on from the record, on the saved files, and says so", async () => {
    const taskId = await start("portable");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = (db().prepare("SELECT id FROM attempts WHERE state='running'").get() as { id: string }).id;
    takeBack("engine without resume");
    // The next runner runs the agent on its other engine, which reopens no session.
    expect(await toRest("engine without resume", { fixtureFor: ["codex"] })).toBe(0);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(resumed(lost)).toMatchObject([expect.stringContaining("with a new session built from the record: codex cannot reopen a session") as string]);
    // The new session starts the script over and finds what the lost run had written.
    expect(runs("state").slice(-2)).toEqual(["absent", "written before the switch"]);
  });

  test("a corrupted save point is not used: the work goes on from the record and says so", async () => {
    const taskId = await start("corrupt");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = (db().prepare("SELECT id FROM attempts WHERE state='running'").get() as { id: string }).id;
    takeBack("corrupted save point");
    const path = casPath(harness.dataDir, savepoint(lost).session?.digest as `sha256:${string}`);
    const bytes = readFileSync(path);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    writeFileSync(path, bytes);
    expect(await toRest("corrupted save point", { stateDir: tempDir("crash-corrupt") })).toBe(0);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(resumed(lost)).toMatchObject([expect.stringContaining("with a new session built from the record: the saved session is damaged") as string]);
    const patch = task.artifacts.filter((artifact) => artifact.kind === "patch").at(-1);
    expect(new TextDecoder().decode(readArtifact(harness.governor.gov, patch?.digest as `sha256:${string}`))).toContain("b/shop/notes.txt");
  });

  test("a Brain-run tool called before a crash is not called again by the resumed session: its work is done once", async () => {
    const taskId = await start("note");
    expect(await toRest("brain tool")).toBe(1);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(runs("crash.once")).toHaveLength(2);
    expect(task.notes.map((note) => note.text)).toEqual(["Seen once."]);
    expect(task.toolCalls.filter((call) => call.tool === "task.note")).toHaveLength(1);
  });

  test("a runner killed during a call a person approved: a person says it happened, an identical call is answered from the record, and a second one waits for a new decision", async () => {
    const taskId = await start("asked");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    expect(await crashed).toEqual({ died: true });
    takeBack("approved call");
    // Nothing of the task starts until a person says whether the restart happened.
    const work = await asked(taskId, "deploy.restart");
    const idle = await startRunner();
    expect(await idle.run()).toEqual({ died: false, worked: false });
    idle.kill();
    await answer(work, true);
    const second = await startRunner({ waitMs: 30_000 });
    const rerun = second.run();
    await decide(await pendingApproval(), "reject");
    expect(await rerun).toEqual({ died: false, worked: true });
    second.kill();
    await toRest("approved call");
    expect(runs("restart-staging")).toEqual(["ran"]);
    const task = await record(taskId);
    expect(task.approvals.map((approval) => approval.state).sort()).toEqual(["approved", "rejected"]);
    expect(task.toolCalls.map((call) => [call.outcome, (call.output as { replayed?: unknown } | null)?.replayed !== undefined])).toEqual([["succeeded", false], ["rejected", true], ["rejected", false]]);
  });

  test("a runner killed while it carries out a held call: the call runs once, a person says whether it happened, and the work goes on", async () => {
    const taskId = await start("held");
    const waiting = await startRunner();
    expect(await waiting.run()).toEqual({ died: false, worked: true });
    waiting.kill();
    await decide(await pendingApproval(), "approve");
    expect(await toRest("held call")).toBe(1);
    await answer(await asked(taskId, "deploy.restart"), true);
    await toRest("held call");
    expect(runs("restart-db")).toEqual(["ran"]);
    const task = await record(taskId);
    expect(shape(task)).toEqual([["work", "held"], ["act", "failed"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "deploy.restart", outcome: "succeeded", reconciled: { happened: true, by: "person" } }]);
    expect(task.state).toBe("done");
  });

  test("an idempotent script cut off during its effect is made again with the same operation id, which does it once", async () => {
    const taskId = await start("once");
    expect(await toRest("idempotent script")).toBe(1);
    expect(runs("effect")).toEqual(["ran"]);
    const operations = runs("operations");
    expect(operations).toHaveLength(2);
    expect(new Set(operations).size).toBe(1);
    expect(operations[0]).toMatch(/^op_[0-9a-f]{32}$/u);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(shape(task)).toEqual([["work", "succeeded"], ["act", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "effect.once", outcome: "succeeded", reconciled: { happened: true, by: "repeat" } }]);
  });

  test("an idempotent MCP tool cut off while its server answers is called again with the same operation id", async () => {
    const taskId = await start("ticket");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    expect(await crashed).toEqual({ died: true });
    takeBack("idempotent MCP tool");
    await toRest("idempotent MCP tool");
    expect([mcpCalls.length, tickets.size]).toEqual([2, 1]);
    expect(new Set(mcpCalls.map((call) => call.operation))).toEqual(new Set([expect.stringMatching(/^op_[0-9a-f]{32}$/u) as string]));
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(task.toolCalls).toMatchObject([{ tool: "tickets.create", outcome: "succeeded", reconciled: { happened: true, by: "repeat" } }]);
  });

  test("a host command cut off is run once, and its check, another host command, says whether it happened", async () => {
    const taskId = await start("hosted");
    expect(await toRest("host command", { launcherSocket })).toBe(1);
    expect(runs("host")).toEqual(["ping"]);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(shape(task)).toEqual([["work", "succeeded"], ["act", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls[0]).toMatchObject({ tool: "host.mark", outcome: "succeeded", reconciled: { happened: true, by: "check", name: "host.marked" } });
  });

  test("a call Brain carries out, cut off by a stop of the Governor, is posted once: a person says whether it arrived", async () => {
    const taskId = await start("message");
    let posts = 0;
    let failPost = (): void => undefined;
    const arrived = new Promise<void>((done) => { faults.heldPost = (fail) => { posts += 1; failPost = fail; done(); }; });
    const runner = await startRunner();
    const running = runner.run();
    await arrived;
    await harness.restart();
    faults.heldPost = undefined;
    // The old Governor's request fails once the new one is there; what it answers reaches the runner as a failure of the call.
    failPost();
    expect(await running).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("brain call");
    expect(posts).toBe(1);
    expect(received.filter((one) => one.body.includes("crash-message"))).toEqual([]);
    await answer(await asked(taskId, "message.send"), true);
    await toRest("brain call");
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(task.toolCalls).toMatchObject([{ tool: "message.send", outcome: "succeeded", reconciled: { happened: true, by: "person" } }]);
  });

  test("a model connection dropped in the middle of a reply: the attempt is tried again from where it was saved", async () => {
    const taskId = await start("modeled");
    const work = (): { id: string; state: string } | undefined => db().prepare("SELECT a.id, a.state FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work' ORDER BY a.rowid LIMIT 1").get(taskId) as { id: string; state: string } | undefined;
    faults.dropModel = () => work()?.state === "running" && (db().prepare("SELECT COUNT(*) AS n FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work'").get(taskId) as { n: number }).n === 1;
    const runner = await startRunner({ engines: ["pi", "fixture"] });
    expect(await runner.run()).toEqual({ died: false, worked: true });
    const dropped = (await record(taskId)).attempts[0];
    expect(dropped).toMatchObject({ state: "failed", failure: { cause: "endpoint", infrastructure: true } });
    // The half of the reply that arrived is no result of anything.
    expect(dropped?.result ?? "").toBe("");
    clock.advance(10_000);
    expect(await runner.run()).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("model drop");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "A whole answer." });
    expect(shape(task).slice(0, 2)).toEqual([["work", "failed"], ["work", "succeeded"]]);
    expect(faults.modelRequests).toBeGreaterThanOrEqual(2);
    expect(task.heal).toBeNull();
  });

  test("a recovered attempt starts from what it had pushed to the git store, not from the base commit", async () => {
    const taskId = await start("state");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    takeBack("pushed state");
    // The runner was stopped with a git command of its mirror unfinished: the lock it left stops nothing.
    writeFileSync(join(runnerState, "repos", workspaceId, "shop.git", "refs", "heads", "main.lock"), "");
    await toRest("pushed state");
    const task = await record(taskId);
    expect(task.state).toBe("done");
    // The first look was before the crash and is not made again; the second finds the file the lost run wrote.
    expect(runs("state").slice(-2)).toEqual(["absent", "written before the crash"]);
  });

  test("the Governor stopped and started while an attempt runs: the attempt goes on and completes, run once", async () => {
    const taskId = await start("gate");
    const runner = await startRunner();
    const arrived = atGate("hold");
    const running = runner.run();
    const release = await arrived;
    // The Governor stops. The tool ends while it is away, and the runner's first report is refused.
    let refused = (): void => undefined;
    const noticed = new Promise<void>((done) => (refused = done));
    faults.unreachable = { refused: () => refused() };
    release();
    await noticed;
    await harness.restart();
    faults.unreachable = undefined;
    expect(await running).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("governor restart");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Through." });
    expect(task.attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "gate.wait", outcome: "succeeded" }]);
    expect(runs("gate")).toEqual(["ran"]);
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true });
  });

  test("a webhook receiver that is down across a restart of the Governor gets the Teams card and the event after it, in order", async () => {
    // What earlier cases left to be sent goes first.
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    received.length = 0;
    faults.receiverDown = true;
    const first = await start("plain");
    const second = await start("plain");
    await toRest("webhook down");
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    expect(received).toEqual([]);
    await harness.restart();
    faults.receiverDown = false;
    clock.advance(3600_000);
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    const events = received.filter((one) => one.url.startsWith("https://ci.")).map((one) => JSON.parse(one.body) as { id: string; subject: string });
    expect(events.map((event) => event.subject)).toEqual([first, second]);
    const numbers = [first, second].map((taskId) => (db().prepare("SELECT seq FROM events WHERE subject=? AND type='task.done'").get(`task:${taskId}`) as { seq: number }).seq);
    expect(events.map((event) => Number(event.id))).toEqual(numbers);
    const cards = received.filter((one) => one.url.startsWith("https://teams.")).map((one) => one.body);
    expect(cards.map((card) => [first, second].find((taskId) => card.includes(`/w/crash/tasks/${taskId}`)))).toEqual([first, second]);
  });

  test("an approval answered the next day: no runner holds the work meanwhile, and exactly the approved call runs, once", async () => {
    const taskId = await start("later");
    await toRest("approval next day");
    const held = await record(taskId);
    expect(step(held, "work").state).toBe("needs_you");
    expect(held.attempts).toMatchObject([{ state: "held", yield: "approval" }]);
    expect(db().prepare("SELECT 1 FROM attempts WHERE state IN ('queued','offered','running')").get()).toBeUndefined();
    clock.advance(24 * 3600_000);
    sweepAttempts(harness.governor.gov);
    await decide(await pendingApproval(), "approve");
    await toRest("approval next day");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Restart handled." });
    expect(runs("later")).toEqual(["ran"]);
    expect(task.attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "held"], ["act", "succeeded"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(resumed(task.attempts[2]?.id ?? "")).toMatchObject([expect.stringContaining("the fixture session is reopened") as string]);
    expect(task.toolCalls).toMatchObject([{ tool: "deploy.later", outcome: "succeeded" }]);
  });

  test("a runner told to stop with SIGTERM saves and gives its work back: another goes on at once, no try used and nothing done twice", async () => {
    const taskId = await start("drain");
    const first = await startRunner();
    const arrived = atGate("hold");
    const left = first.serve();
    const release = await arrived;
    const before = runs("gate").length;
    first.terminate();
    release();
    expect(await left).toBe(0);
    const drained = await record(taskId);
    expect(drained.attempts).toMatchObject([{ state: "held", yield: "drain", failure: null }, { state: "queued" }]);
    const queued = db().prepare("SELECT tries, available_at_ms AS at FROM attempts WHERE state='queued'").all() as Array<{ tries: number; at: number }>;
    expect(queued).toEqual([{ tries: 0, at: clock.now }]);
    await toRest("drain", { stateDir: tempDir("crash-drain") });
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "written before the drain" });
    expect(runs("gate")).toHaveLength(before);
    expect(task.toolCalls.map((call) => call.tool)).toEqual(["gate.wait", "deploy.ping"]);
    expect(task.heal).toBeNull();
  });

  test("a goal that used up its limit starts nothing more, whatever runner asks, until a person raises it", async () => {
    const taskId = await start("spent");
    await toRest("budget exhausted");
    const held = step(await record(taskId), "work");
    expect(held).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget", limit: "goal.tokens", value: 40_000 } });
    const idle = await startRunner();
    expect(await idle.run()).toEqual({ died: false, worked: false });
    idle.kill();
    await harness.restart();
    expect(step(await record(taskId), "work").state).toBe("needs_you");
    await harness.admin.command("task.checkpoint", { workspaceId, taskId: held.id, raise: { tokens: 100_000 } });
    await toRest("budget exhausted");
    expect((await record(taskId)).state).toBe("done");
  });

  test("a wait outlives a restart of the Governor: no runner holds the work meanwhile, it wakes once at its time and nothing is done twice", async () => {
    const taskId = await start("waiting");
    const runner = await startRunner();
    expect(await runner.run()).toEqual({ died: false, worked: true });
    expect(await runner.run()).toEqual({ died: false, worked: false });
    runner.kill();
    await harness.restart();
    clock.advance(3600_000);
    expect(await toRest("wait over a restart")).toBe(0);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Waited." });
    expect(shape(task)).toEqual([["work", "held"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls.map((call) => call.tool)).toEqual(["task.note", "task.wait"]);
    expect(task.toolCalls[1]?.output).toMatchObject({ status: "woken", by: "time" });
    expect((db().prepare("SELECT COUNT(*) AS n FROM events WHERE type='task.woken' AND subject=?").get(`task:${task.attempts[0]?.taskId}`) as { n: number }).n).toBe(1);
    expect(task.notes.map((note) => note.text)).toEqual(["Asked for the export."]);
    expect(resumed(task.attempts[1]?.id ?? "")).toMatchObject([expect.stringContaining("the fixture session is reopened") as string]);
  });

  test("one flipped byte in stored content is refused on read, by a person and by a runner", async () => {
    const taskId = await start("report");
    await toRest("flipped byte");
    const artifact = (await record(taskId)).artifacts.find((one) => one.name === "report.md");
    const digest = artifact?.digest ?? "";
    const flip = (of: string): void => { const path = casPath(harness.dataDir, of); const bytes = readFileSync(path); bytes[0] = (bytes[0] ?? 0) ^ 1; writeFileSync(path, bytes); };
    expect((await harness.admin.fetch(`/v1/artifacts/${digest}`)).status).toBe(200);
    flip(digest);
    expect(() => readArtifact(harness.governor.gov, digest)).toThrow("no longer matches");
    expect((await harness.admin.fetch(`/v1/artifacts/${digest}`)).status).toBe(404);
    flip(digest);
    // The agent's prompt: a runner that has no copy is refused it, and does not run the agent on other words.
    const { snapshot } = db().prepare("SELECT active_snapshot AS snapshot FROM workspaces WHERE id=?").get(workspaceId) as { snapshot: string };
    const prompt = manifestOf(harness.governor.gov, snapshot as never).agents["plain"]?.prompt.digest ?? "";
    flip(prompt);
    const next = await start("plain");
    const empty = await startRunner({ stateDir: tempDir("crash-empty") });
    expect(await empty.run()).toEqual({ died: false, worked: true });
    empty.kill();
    const failed = (await record(next)).attempts[0];
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed?.failure?.detail).toContain("blob");
    flip(prompt);
    await harness.admin.command("task.stop", { workspaceId, taskId: next });
    expect(step(await record(next), "work").state).toBe("stopped");
  });
});
