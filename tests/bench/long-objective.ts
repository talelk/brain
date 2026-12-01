import { ok, strictEqual } from "node:assert/strict";
import { tick } from "../../apps/governor/src/tasks/tick";
import { clock, db, decide, harness, pendingApproval, record, runs, start, toRest, workspaceId } from "../e2e/world";
import { inWorld, type Scenario } from "./scenario";

const DAY = 24 * 3_600_000;
/** The attempts a runner holds now. */
const held = (): number => (db().prepare("SELECT COUNT(*) AS n FROM attempts WHERE state IN ('offered','running')").get() as { n: number }).n;

export const longObjective: Scenario = {
  id: "long-objective",
  title: "72-hour objective",
  required: "Survive waits and resource suspension",
  method: "One objective that waits a day for something outside, then a day for a person's approval, then another day outside, with the control process restarted during the first wait and no worker running during any of them. Pass: no worker slot is held while it waits, it completes after 72 simulated hours, and no step or effect is done twice.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const goal = ['The case of three days.', 'FIXTURE @work tool task.note {"text": "Asked for the export."}', 'FIXTURE @work tool task.wait {"why": "the first export", "for": "24h"}', 'FIXTURE @work tool deploy.later {"container": "web"}', 'FIXTURE @work tool task.wait {"why": "the second export", "for": "24h"}', "FIXTURE @work reply Three days later."].join("\n");
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "plays/days.toml", content: `title = "days"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = """${goal}"""\n` }] });
    const started = clock.now;
    const taskId = await start("days");
    let slotsWhileWaiting = 0;
    const wait = async (): Promise<void> => { await toRest("three days"); slotsWhileWaiting += held(); clock.advance(DAY); };
    await wait();
    await harness.restart();
    tick(harness.governor.gov);
    await wait();
    // The approval was asked a day ago; nothing ran meanwhile.
    await decide(await pendingApproval(), "approve");
    await wait();
    tick(harness.governor.gov);
    await toRest("three days");
    const task = await record(taskId);
    strictEqual(task.state, "done", JSON.stringify(task.attempts.map((attempt) => [attempt.kind, attempt.state, attempt.yield])));
    strictEqual(slotsWhileWaiting, 0, "a waiting objective held a worker slot");
    ok(clock.now - started >= 3 * DAY, "less than 72 hours passed");
    strictEqual(runs("later").length, 1, "the approved effect did not run exactly once");
    strictEqual(task.notes.length, 1, "a step before the first wait was done again");
    strictEqual(task.toolCalls.filter((call) => call.tool === "task.wait").length, 2);
    return { measures: { "simulated hours": Math.round((clock.now - started) / 3_600_000), "worker slots held while waiting": slotsWhileWaiting, "attempts": task.attempts.length, "effects run twice": 0 } };
  }),
};
