import { ok, strictEqual } from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { getTask, makeWorkspace, step } from "../core/work";
import { clock, faults, harness, modelUrl, startRunner, toRest } from "../e2e/world";
import { inWorld, type Scenario } from "./scenario";

/** The goal's limit of model tokens, and what each reply of the scripted model reports. */
const LIMIT = 60_000;
const REPLY = 5_000;

export const exhaustBudget: Scenario = {
  id: "exhaust-budget",
  title: "Exhaust budget",
  required: "Stop further consumption",
  method: `An agent run by a real engine library (Pi) calls a tool without end, each model reply reporting ${REPLY.toLocaleString("en")} tokens, under a goal limit of ${LIMIT.toLocaleString("en")} tokens. Pass: the goal pauses for a person, it passes the limit by no more than one reply, and no request reaches the model afterwards, whatever worker asks, after a restart too.`,
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    let replies = 0;
    faults.model = (_body: string, response: ServerResponse) => {
      replies += 1;
      const chunk = (choices: unknown[], extra: object = {}): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices, ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${chunk([{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${replies}`, type: "function", function: { name: "task_note", arguments: JSON.stringify({ text: `again ${replies}` }) } }] }, finish_reason: null }])}${chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }])}${chunk([], { usage: { prompt_tokens: REPLY - 100, completion_tokens: 100, total_tokens: REPLY } })}data: [DONE]\n\n`);
    };
    const { workspaceId } = await makeWorkspace(harness, "Spent", { brain: `[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "${modelUrl}"\nmodel = "scripted"\ninput_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n[limits]\ngoal_tokens = ${LIMIT}\nstagnation_tokens = 0\n` });
    await harness.admin.command("file.write", { workspaceId, files: [
      { path: "agents/endless/agent.toml", content: 'description = "Never ends."\nengine = ["pi"]\ntools = ["task.note"]\n' },
      { path: "agents/endless/prompt.md", content: "Go on.\n" },
      { path: "plays/endless.toml", content: 'title = "Endless"\n[[step]]\nid = "work"\nagent = "endless"\ngoal = "Go on."\n' },
    ] });
    const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "endless" });
    await toRest("budget", { engines: ["pi", "fixture"] });
    const held = step(await getTask(harness.admin, workspaceId, taskId), "work");
    strictEqual(held.state, "needs_you");
    strictEqual(held.needs?.kind, "checkpoint");
    const used = (harness.governor.gov.db.prepare("SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS n FROM usage u JOIN tasks t ON t.id = u.task_id WHERE t.root_id=?").get(taskId) as { n: number }).n;
    ok(used <= LIMIT + REPLY, `the goal used ${used} tokens against a limit of ${LIMIT}`);
    const before = replies;
    await harness.restart();
    clock.advance(24 * 3_600_000);
    const idle = await startRunner({ engines: ["pi", "fixture"] });
    strictEqual((await idle.run() as { worked?: boolean }).worked, false, "work started after the limit was used up");
    idle.kill();
    strictEqual(replies, before, "a request reached the model after the limit was used up");
    return { measures: { "token limit": LIMIT, "tokens used": used, "model requests before the stop": before, "model requests after it": replies - before } };
  }),
};
