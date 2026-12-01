import { strictEqual } from "node:assert/strict";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { clock, db, decide, harness, pendingApproval, record, runs, start, toRest } from "../e2e/world";
import { inWorld, type Scenario } from "./scenario";

export const approvalNextDay: Scenario = {
  id: "approval-next-day",
  title: "Approval received next day",
  required: "Resume without a live waiting container",
  method: "A call that needs a person's approval is approved 24 simulated hours later, with no worker running meanwhile. Pass: no worker or sandbox holds the task while it waits, exactly the approved call is carried out once, and the work goes on from where it was.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("later");
    await toRest("approval");
    const waiting = (db().prepare("SELECT COUNT(*) AS n FROM attempts WHERE state IN ('queued','offered','running')").get() as { n: number }).n;
    strictEqual(waiting, 0, "an attempt was live while the task waited");
    clock.advance(24 * 3_600_000);
    sweepAttempts(harness.governor.gov);
    await decide(await pendingApproval(), "approve");
    await toRest("approval");
    const task = await record(taskId);
    strictEqual(task.state, "done");
    strictEqual(runs("later").length, 1);
    return { measures: { "hours waited": 24, "live attempts while waiting": waiting, "approved call runs": runs("later").length, "attempts": task.attempts.length } };
  }),
};
