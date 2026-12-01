import { ok, strictEqual } from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { db, faults, harness, record, start, startRunner, toRest, workspaceId } from "../e2e/world";
import { dieOnce } from "./measures";
import { inWorld, type Scenario } from "./scenario";

export const switchEngine: Scenario = {
  id: "switch-engine",
  title: "Switch engine",
  required: "Continue through portable context",
  method: "A task starts on one agent engine, which makes a call with an effect before its worker is killed; the next worker offers only another engine (Pi), which cannot reopen the first engine's session. Pass: the second engine is given the goal and what was done, the task completes, and the effect is not made again. Changed files carried to another engine are covered by the scenario Switch runner and by the crash suite.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const goal = ["The case of two engines.", "FIXTURE @work tool state.look {}", 'FIXTURE @work tool deploy.ping {"target": "ping"}', "FIXTURE @work tool crash.portable {}", "FIXTURE @work reply Done."].join("\n");
    await harness.admin.command("file.write", { workspaceId, files: [
      { path: "agents/mover/agent.toml", content: 'description = "Moves between engines."\nengine = ["pi", "fixture"]\ntools = ["state.look", "deploy.ping", "crash.portable"]\n' },
      { path: "agents/mover/prompt.md", content: "Move.\n" },
      { path: "plays/mover.toml", content: `title = "mover"\n[[step]]\nid = "work"\nagent = "mover"\ngoal = """${goal}"""\n` },
    ] });
    const requests: string[] = [];
    faults.model = (body: string, response: ServerResponse) => {
      requests.push(body);
      const chunk = (delta: object, finish: string | null, extra: object = {}): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${chunk({ role: "assistant", content: "Finished by the second engine." }, null)}${chunk({}, "stop", { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}data: [DONE]\n\n`);
    };
    const taskId = await start("mover");
    await dieOnce("switch engine", { engines: ["fixture"] });
    const lost = (db().prepare("SELECT id FROM attempts WHERE kind='work'").get() as { id: string }).id;
    // The next worker offers the second engine only; the check that follows is left to any.
    const second = await startRunner({ engines: ["pi"] });
    strictEqual((await second.run()).died, false);
    second.kill();
    await toRest("switch engine");
    const task = await record(taskId);
    strictEqual(task.state, "done", JSON.stringify(task.attempts.map((attempt) => [attempt.kind, attempt.state, attempt.failure?.detail])));
    strictEqual(task.attempts[0]?.engine, "pi", "the second engine did not take the work over");
    const first = requests[0] ?? "";
    ok(first.includes("The case of two engines."), "the goal was not handed over");
    ok(first.includes("deploy.ping"), "what was done was not handed over");
    const said = (db().prepare("SELECT detail FROM (SELECT json_extract(body_json, '$.detail') AS detail FROM attempt_events WHERE attempt_id=? AND kind='status') WHERE detail LIKE 'going on from%'").all(lost) as Array<{ detail: string }>).map((row) => row.detail);
    ok(said.some((line) => line.includes("a new session built from the record")), said.join("; "));
    const calls = task.toolCalls.filter((call) => call.tool === "deploy.ping").length;
    strictEqual(calls, 1, "the effect was made again");
    return { measures: { "engines": "fixture, then pi", "handed over": "goal and calls", "effects run twice": calls - 1, "size of the first request (tokens)": Math.ceil(first.length / 4) } };
  }),
};
