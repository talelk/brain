import { ok, strictEqual } from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { getTask, makeWorkspace } from "../core/work";
import { clock, faults, harness, modelUrl, toRest } from "../e2e/world";
import { inWorld, type Scenario } from "./scenario";

/** The model's window, in tokens; the scripted model counts four characters a token. */
const WINDOW = 20_000;
const TURNS = 240;
/** Simulated time each model reply takes: 240 replies make eight hours. */
const TURN_MS = 2 * 60_000;
/**
 * One slice of work, in real time, and the time a scripted reply takes: short enough that the work is cut and reopened a few times, long
 * enough that every slice moves it on even on a slow machine (a slice that moves nothing on ends as out of time, as it should).
 */
const SLICE_MS = 6_000;
const REPLY_MS = 40;

export const longTask: Scenario = {
  id: "long-task",
  title: "8-hour task",
  required: "Complete without context overflow",
  method: `One task whose work takes ${TURNS} model replies over eight simulated hours, each leaving about 700 tokens in the conversation, against a model whose window is ${WINDOW.toLocaleString("en")} tokens and which refuses a request larger than that. The agent is run by a real engine library (Pi), and its work is cut into short slices while it runs. Pass: no request is refused for its size, the conversation is compacted, the task completes, and every step is recorded exactly once.`,
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    let turn = 0;
    let summaries = 0;
    let largest = 0;
    let refused = 0;
    const reply = (response: ServerResponse, delta: object, finish: string, prompt: number): void => {
      const chunk = (choices: unknown[], extra: object = {}): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices, ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${chunk([{ index: 0, delta, finish_reason: null }])}${chunk([{ index: 0, delta: {}, finish_reason: finish }])}${chunk([], { usage: { prompt_tokens: prompt, completion_tokens: 200, total_tokens: prompt + 200 } })}data: [DONE]\n\n`);
    };
    faults.model = (body, response) => {
      const tokens = Math.ceil(body.length / 4);
      if (tokens > WINDOW) {
        refused += 1;
        response.writeHead(400, { "content-type": "application/json" });
        return void response.end(JSON.stringify({ error: { message: `This model's maximum context length is ${WINDOW} tokens. Your messages resulted in ${tokens} tokens.`, code: "context_length_exceeded" } }));
      }
      largest = Math.max(largest, tokens);
      if (body.includes("You are a context summarization assistant")) { summaries += 1; return reply(response, { role: "assistant", content: `Parts up to ${turn} are noted.` }, "stop", tokens); }
      turn += 1;
      clock.advance(TURN_MS);
      if (turn > TURNS) return reply(response, { role: "assistant", content: `All ${TURNS} parts are done.` }, "stop", tokens);
      // Slow enough that a slice ends while the work is under way.
      setTimeout(() => reply(response, { role: "assistant", content: `Looking at part ${turn}. ${"detail ".repeat(220)}`, tool_calls: [{ index: 0, id: `call_${turn}`, type: "function", function: { name: "task_note", arguments: JSON.stringify({ text: `part ${turn}: ${"finding ".repeat(100)}` }) } }] }, "tool_calls", tokens), REPLY_MS);
    };
    const { workspaceId } = await makeWorkspace(harness, "Long", {
      brain: `[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "${modelUrl}"\nmodel = "scripted"\ncontext_tokens = ${WINDOW}\ninput_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n[limits]\nstagnation_tokens = 0\n`,
    });
    await harness.admin.command("file.write", { workspaceId, files: [
      { path: "agents/surveyor/agent.toml", content: 'description = "Surveys."\nengine = ["pi"]\ntools = ["task.note"]\n[limits]\nturns = 0\ntokens = 0\n' },
      { path: "agents/surveyor/prompt.md", content: "Survey.\n" },
      { path: "plays/long.toml", content: 'title = "Long"\n[[step]]\nid = "work"\nagent = "surveyor"\ngoal = "Look at every part and note what you find."\n' },
    ] });
    const started = clock.now;
    const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "long" });
    await toRest("long task", { engines: ["pi", "fixture"], sliceMs: SLICE_MS });
    const task = await getTask(harness.admin, workspaceId, taskId);
    strictEqual(task.state, "done", JSON.stringify(task.attempts.map((attempt) => [attempt.kind, attempt.state, attempt.failure?.detail])));
    strictEqual(refused, 0, "a request passed the model's window");
    ok(summaries > 0, "the conversation was never compacted");
    ok(clock.now - started >= 8 * 3_600_000, "less than eight hours passed");
    const notes = (harness.governor.gov.db.prepare("SELECT text FROM notes WHERE root_id=?").all(taskId) as Array<{ text: string }>).map((note) => Number(/^part (\d+):/u.exec(note.text)?.[1]));
    strictEqual(new Set(notes).size, notes.length, "a part was noted twice");
    strictEqual(notes.length, TURNS);
    const slices = task.attempts.filter((attempt) => attempt.yield === "slice").length;
    ok(slices > 0, "the work was never cut into slices");
    return { measures: { "simulated hours": Math.round((clock.now - started) / 360_000) / 10, "model replies": turn, "largest request (tokens)": largest, "window (tokens)": WINDOW, "compactions": summaries, "slices": slices, "requests refused for size": refused, "parts done twice": 0 } };
  }),
};
