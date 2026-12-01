import { strictEqual } from "node:assert/strict";
import { answer, asked, atGate, faults, harness, received, record, runs, start, startRunner, toRest } from "../e2e/world";
import { auditHolds } from "./measures";
import { inWorld, type Scenario } from "./scenario";

export const killGovernor: Scenario = {
  id: "kill-governor",
  title: "Kill Governor",
  required: "Restore orchestration consistently",
  method: "The control process is stopped and started while a worker runs a tool, and again while the control process itself is posting a message outside. Pass: both tasks complete, the tool ran once, the message is never posted twice (a person is asked whether it arrived), and the audit log verifies.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const gate = await start("gate");
    const first = await startRunner();
    const arrived = atGate("hold");
    const running = first.run();
    const release = await arrived;
    let refused = (): void => undefined;
    const noticed = new Promise<void>((done) => (refused = done));
    faults.unreachable = { refused: () => refused() };
    release();
    await noticed;
    await harness.restart();
    faults.unreachable = undefined;
    strictEqual((await running).died, false);
    first.kill();
    await toRest("governor");
    strictEqual((await record(gate)).state, "done");
    strictEqual(runs("gate").length, 1, "the tool ran again");

    const posted = await start("message");
    let posts = 0;
    let failPost = (): void => undefined;
    const posting = new Promise<void>((done) => { faults.heldPost = (fail) => { posts += 1; failPost = fail; done(); }; });
    const second = await startRunner();
    const sending = second.run();
    await posting;
    await harness.restart();
    faults.heldPost = undefined;
    failPost();
    strictEqual((await sending).died, false);
    second.kill();
    await toRest("governor");
    await answer(await asked(posted, "message.send"), true);
    await toRest("governor");
    strictEqual((await record(posted)).state, "done");
    strictEqual(posts, 1, "the message was posted again");
    strictEqual(received.filter((one) => one.body.includes("crash-message")).length, 0);
    await auditHolds();
    return { measures: { "restarts": 2, "goals completed": "2 of 2", "tool runs": 1, "messages posted": posts, "audit log": "verified" } };
  }),
};
