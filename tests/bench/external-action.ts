import { strictEqual } from "node:assert/strict";
import { answer, asked, decide, faults, harness, launcherSocket, mcpCalls, pendingApproval, record, runs, start, startRunner, takeBack, tickets, toRest } from "../e2e/world";
import { duplicates } from "./measures";
import { inWorld, type Scenario } from "./scenario";

export const externalAction: Scenario = {
  id: "external-action",
  title: "Crash during external action",
  required: "Prevent duplicate effects or reconcile",
  method: "The worker is killed after each of four kinds of external effect took place and before its end was reported: an idempotent script, an idempotent MCP tool, a host command with a check, and a message the control process itself posts (it is stopped instead). Pass: each effect takes place once; the unknown call is settled by repeating it with the same operation id, by asking a check, or by asking a person.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const settled: string[] = [];
    const how = async (taskId: string, tool: string): Promise<void> => {
      const task = await record(taskId);
      strictEqual(task.state, "done", `${tool}: ${task.state}`);
      const call = task.toolCalls.find((one) => one.tool === tool);
      strictEqual(call?.reconciled?.happened, true, `${tool} was not settled`);
      settled.push(`${tool} by ${call.reconciled.by}`);
    };
    const once = await start("once");
    await toRest("external");
    await how(once, "effect.once");

    const ticket = await start("ticket");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    strictEqual((await crashed).died, true);
    takeBack("external");
    await toRest("external");
    await how(ticket, "tickets.create");

    const hosted = await start("hosted");
    await toRest("external", { launcherSocket });
    await how(hosted, "host.mark");

    const message = await start("message");
    let posts = 0;
    let failPost = (): void => undefined;
    const arrived = new Promise<void>((done) => { faults.heldPost = (fail) => { posts += 1; failPost = fail; done(); }; });
    const runner = await startRunner();
    const running = runner.run();
    await arrived;
    await harness.restart();
    faults.heldPost = undefined;
    failPost();
    await running;
    runner.kill();
    await toRest("external");
    await answer(await asked(message, "message.send"), true);
    await toRest("external");
    await how(message, "message.send");

    const twice = duplicates("effect", "host") + (tickets.size - 1) + (posts - 1);
    strictEqual(twice, 0, "an effect took place twice");
    return { measures: { "external effects": 4, "taken place twice": twice, "idempotent script runs": runs("operations").length, "MCP calls for one ticket": mcpCalls.length, "settled": settled.join(", ") } };
  }),
};
