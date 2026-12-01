import { strictEqual } from "node:assert/strict";
import { tempDir } from "../runner/git-repo";
import { atGate, db, harness, record, runs, start, startRunner, toRest } from "../e2e/world";
import { auditHolds } from "./measures";
import { inWorld, type Scenario } from "./scenario";

export const deployDuringExecution: Scenario = {
  id: "deploy",
  title: "Deploy during execution",
  required: "Continue from the saved checkpoint",
  method: "While a worker runs a task, it is told to stop (SIGTERM, as a deployment stops it) and the control process is restarted; a new worker with an empty disk goes on. Pass: the old worker saves and gives the work back, no retry is used, the new worker reads what was written, and nothing is done twice.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("drain");
    const first = await startRunner();
    const arrived = atGate("hold");
    const left = first.serve();
    const release = await arrived;
    first.terminate();
    release();
    strictEqual(await left, 0, "the runner did not stop cleanly");
    await harness.restart();
    const queued = db().prepare("SELECT tries FROM attempts WHERE state='queued'").all() as Array<{ tries: number }>;
    strictEqual(JSON.stringify(queued), JSON.stringify([{ tries: 0 }]), "the work was not queued again with no try used");
    await toRest("deploy", { stateDir: tempDir("bench-deploy") });
    const task = await record(taskId);
    strictEqual(task.state, "done");
    strictEqual(task.result, "written before the drain");
    strictEqual(runs("gate").length, 1);
    strictEqual(task.toolCalls.map((call) => call.tool).join(), "gate.wait,deploy.ping");
    await auditHolds();
    return { measures: { "tries used": queued[0]?.tries ?? 0, "calls made again": 0, "runs": task.attempts.length, "audit log": "verified" } };
  }),
};
