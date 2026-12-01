import { ok, strictEqual } from "node:assert/strict";
import { clock, db, faults, record, start, startRunner, toRest } from "../e2e/world";
import { inWorld, type Scenario } from "./scenario";

export const interruptModel: Scenario = {
  id: "interrupt-model",
  title: "Interrupt model response",
  required: "Recover without corrupting state",
  method: "The model's reply is cut in the middle of the stream during a task run by a real engine library (Pi). Pass: the run fails as an infrastructure failure, the next one answers, the half reply appears in no result, and nothing is healed or lost.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("modeled");
    const works = (): number => (db().prepare("SELECT COUNT(*) AS n FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work'").get(taskId) as { n: number }).n;
    faults.dropModel = () => works() === 1 && (db().prepare("SELECT COUNT(*) AS n FROM attempts WHERE kind='work' AND state='running'").get() as { n: number }).n === 1;
    const runner = await startRunner({ engines: ["pi", "fixture"] });
    strictEqual((await runner.run()).died, false);
    const dropped = (await record(taskId)).attempts[0];
    strictEqual(dropped?.state, "failed");
    strictEqual(dropped.failure?.infrastructure, true, "a dropped connection was not the infrastructure's");
    clock.advance(10_000);
    strictEqual((await runner.run()).died, false);
    runner.kill();
    await toRest("model drop");
    const task = await record(taskId);
    strictEqual(task.state, "done");
    strictEqual(task.result, "A whole answer.");
    ok(!JSON.stringify(task.attempts).includes("Half an ans"), "the half reply was kept as a result");
    strictEqual(task.heal ?? null, null);
    return { measures: { "model requests": faults.modelRequests, "runs": task.attempts.filter((attempt) => attempt.kind === "work").length, "half replies kept": 0 } };
  }),
};
