import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { JsonValue } from "@brain/contracts";
import { EngineEventStream } from "./event-stream";
import type { EngineAdapter, EngineEvent, EngineSessionSpec, EngineUsage } from "./port";
import { SCHEMA_LEAD } from "../task-text";
import { CORRECTION_HEADER } from "./run";
import { answerFor, engineToolName, ToolRequests } from "./tool-calls";

/**
 * The fixture engine: an engine without a model, for tests and for trying a workspace out. It does what a script tells it, and the
 * script is written in the texts a real model would read: the agent's prompt (`prompt.md`) and the task text (the goal of a Play step,
 * a note, an earlier result). Every line that starts with `FIXTURE` is one command; prompt lines run first, then task lines, in order.
 *
 *   FIXTURE [@<kind>] [#<round>] <command> <arguments>
 *
 * `@<kind>` keeps the line for attempts of that kind only (`@work`, `@plan`, `@check`, `@judge`, and `@replan` for a plan that changes a
 * goal's plan, where `@plan` lines do not apply). A goal is shown to the agent that
 * checks the result as well, so a line in a goal that is meant for the worker is written `FIXTURE @work ...`.
 * `@correction` keeps the line for the corrective session: a plan, check or judge answer that is not the required JSON gets one more
 * session that must return it. That session sees the agent's prompt but not the goal, so a `@correction` line goes in the prompt; no
 * `@<kind>` line applies in it.
 * `#<round>` keeps the line for that round only; `#2+` for round 2 and every later one. Rounds start at 1.
 *
 * Commands:
 *   reply <text>            The final answer. The last `reply` or `json` that applies wins.
 *   json <json>             The final answer is this JSON value (a planner's plan, a checker's verdict, a router's answer).
 *   write <path> <text>     Native tool: writes the file, relative to the working directory (`/work`). Needs `native = "all"`.
 *   delete <path>           Native tool: removes the file. Needs `native = "all"`.
 *   read <path>             Native tool: reads the file. Needs `native = "read"` or `"all"`.
 *   out <name> <text>       Writes a file the agent wants kept (`/out`); the runner uploads it as an artifact.
 *   tool <name> <json>      Calls the workspace or Brain-run tool `<name>` with that input, exactly as a model would.
 *   see                     What a model that sees pictures was sent with the task, as `%last%`: "N images: name (type, bytes), ...", or "no images".
 *   usage <in> <out> [usd]  Adds input tokens, output tokens and micro-dollars to what the session reports (to reach a limit).
 *   stream <ms> <text>      Like `reply`, and the answer is written a word at a time, `<ms>` apart, as a draft that shows while it is written (an engine that streams the model's words).
 *   say <text>              Says <text> now as a message of the answer and goes on (an engine that writes some words, calls a tool, then writes more); the final answer is what a later `reply` says.
 *   sleep <ms>              Waits (a long attempt, a stop, a lease renewal, the end of a slice).
 *   fail <reason>           Ends the session as an engine failure with that reason.
 *
 * In `<text>`, `\n` is a line break and `\\` a backslash; `%last%` is the text the last `tool` or `read` returned, `%round%`
 * the round and, in a change of a plan, `%task:<title>%` the id of the goal's task of that title (written with `%` because `{{ }}` in a Play's goal belongs to the Play). `write`, `delete`, `read` and `tool` each count as
 * one turn.
 *
 * It yields as a real engine does: asked to, it ends before its next command, and the session that goes on runs the rest. Words given while
 * it runs (`steer`) are taken before its next command or its answer: it says so, and runs the FIXTURE lines they hold.
 *
 * It keeps a session file as a real engine does (`<state>/fixture/sessions/`): a header, a line when it calls a tool and a line when a
 * command is done. A resumed session (`resume`) runs no command it holds as done, and a tool call it holds without a result is answered
 * from the record and not made again, unless it never reached Brain.
 *
 * Without a `reply` or `json` the answer depends on the kind: `fixture: done` for work, or the plainest JSON that fits when the step
 * declares outputs (and for a correction `fixture: done`, which therefore fails); a plan of one task for the workspace's
 * `worker` agent (or its first agent) for plan; `{"pass": true, "score": 1, "findings": "fixture check"}` for check, with every criterion
 * met when it checks a goal; and the first candidate for judge. The kind, the round, the agents and the candidates are read from the task text the runner composes
 * (`task-text.ts`).
 *
 * Example, a Play step checked twice:
 *   goal = """Write the note.
 *   FIXTURE @work write notes/a.md round %round%
 *   FIXTURE @work reply wrote the note
 *   FIXTURE @check #1 json {"pass": false, "score": 0.3, "findings": "say more"}
 *   FIXTURE @check #2+ json {"pass": true, "score": 0.9, "findings": "fine"}"""
 */

interface Command { readonly name: string; readonly args: string }

const LINE = /^[ \t>*-]*FIXTURE[ \t]+(.*)$/gmu;
const KINDS = new Set(["work", "plan", "replan", "check", "judge", "correction"]);

/** The attempt's kind and round, as the first line of the composed task text states them. */
function attemptHeader(task: string): { kind: string; round: number } {
  if (task.startsWith(CORRECTION_HEADER)) return { kind: "correction", round: 1 };
  const header = /^\[(work|plan|check|judge) attempt, round (\d+)\]/mu.exec(task);
  const kind = header?.[1] === "plan" && task.includes("\n# Change the plan\n") ? "replan" : (header?.[1] ?? "work");
  return { kind, round: header ? Number(header[2]) : 1 };
}

/** The commands of a text that apply to an attempt of this kind and round, in order. */
export function fixtureCommands(text: string, kind: string, round: number): Command[] {
  const commands: Command[] = [];
  for (const match of text.matchAll(LINE)) {
    let words = (match[1] ?? "").trim();
    let applies = true;
    for (;;) {
      const scope = /^([@#])(\S+)[ \t]+/u.exec(words);
      if (!scope) break;
      words = words.slice(scope[0].length);
      if (scope[1] === "@") applies &&= KINDS.has(scope[2]!) && scope[2] === kind;
      else {
        const wanted = /^(\d+)(\+?)$/u.exec(scope[2]!);
        applies &&= wanted !== null && (wanted[2] ? round >= Number(wanted[1]) : round === Number(wanted[1]));
      }
    }
    const space = words.search(/[ \t]/u);
    const name = space < 0 ? words : words.slice(0, space);
    if (applies && name) commands.push({ name, args: space < 0 ? "" : words.slice(space + 1).trim() });
  }
  return commands;
}

const unescaped = (text: string): string => text.replace(/\\(n|\\)/gu, (_all, what: string) => (what === "n" ? "\n" : "\\"));
const splitFirst = (args: string): [string, string] => { const space = args.search(/[ \t]/u); return space < 0 ? [args, ""] : [args.slice(0, space), args.slice(space + 1).trim()]; };

function defaultAnswer(kind: string, task: string): string {
  if (kind === "check") {
    const judged = task.split("## Acceptance criteria: judge every one\n")[1];
    const criteria: Array<{ id: string; status: string; evidence: string }> = [];
    for (const line of judged?.split("\n") ?? []) { const id = /^- (c\d+): /u.exec(line)?.[1]; if (!id) break; criteria.push({ id, status: "met", evidence: "fixture evidence" }); }
    return JSON.stringify({ pass: true, score: 1, findings: "fixture check", ...(criteria.length > 0 ? { criteria, uncertainty: [] } : {}) });
  }
  if (kind === "judge") return JSON.stringify({ keep: /^## Candidate (\S+)/mu.exec(task)?.[1] ?? "", findings: "fixture judge" });
  if (kind === "replan") return JSON.stringify({ summary: "fixture: nothing changes", keep: [], redo: [], drop: [], add: [] });
  if (kind === "plan") {
    const lines = task.split("\n");
    const agents: string[] = [];
    for (let at = lines.indexOf("## Agents") + 1; at > 0 && lines[at]?.startsWith("- "); at++) agents.push(lines[at]!.slice(2).split(/[ :]/u)[0]!);
    const goal = /^# Goal\n+([^\n]*)/mu.exec(task)?.[1] ?? "the goal";
    return JSON.stringify({ summary: "fixture plan", tasks: [{ title: goal.slice(0, 60) || "Do the work", goal, agent: agents.includes("worker") ? "worker" : agents[0] ?? "worker", after: [] }] });
  }
  const schema = task.split(`${SCHEMA_LEAD}\n`)[1]?.split("\n")[0];
  if (kind === "work" && schema !== undefined) return JSON.stringify(sample(JSON.parse(schema) as Schema));
  return "fixture: done";
}

interface Schema { readonly type?: string; readonly enum?: readonly JsonValue[]; readonly properties?: Readonly<Record<string, Schema>> }
/** The plainest value a schema of Brain's outputs takes: the first allowed one, yes, nothing, or empty. */
function sample(schema: Schema): JsonValue {
  if (schema.enum?.[0] !== undefined) return schema.enum[0];
  if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, inner]) => [name, sample(inner)]));
  return schema.type === "boolean" ? true : schema.type === "array" ? [] : schema.type === "string" ? "fixture" : 0;
}

/** A command a saved session holds as done, with what `%last%` was and what had been used after it. */
interface Done { readonly last: string; readonly usage: EngineUsage }
/** Where a new session of this kind is kept: the corrective session of an attempt has a file of its own. */
const sessionName = (kind: string): string => `fixture/sessions/${kind === "correction" ? "correction" : "session"}.jsonl`;

/** The commands a saved session holds as done, and the engine's call ids of the tools it was calling. */
function savedSession(file: string): { done: Map<number, Done>; calling: Set<number> } {
  const done = new Map<number, Done>();
  const calling = new Set<number>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    const entry = JSON.parse(line) as { type: string; index: number } & Done;
    if (entry.type === "call") calling.add(entry.index);
    else if (entry.type === "done") done.set(entry.index, entry);
  }
  return { done, calling };
}

export class FixtureEngine implements EngineAdapter {
  readonly id = "fixture";
  readonly capabilities = { nativeResume: true, yields: true, steers: true, images: true };
  /** Words given while the session runs, waiting for its next command. */
  private directions: Array<{ readonly id: number; readonly text: string }> = [];
  /** Asked to end before its next command. */
  private yielding = false;
  private stream = new EngineEventStream();
  private requests: ToolRequests | undefined;
  private abort: AbortController | undefined;

  async probe() { return { id: this.id, ready: true }; }

  async start(spec: EngineSessionSpec, signal: AbortSignal): Promise<void> {
    const stream = new EngineEventStream();
    const abort = new AbortController();
    this.stream = stream;
    this.abort = abort;
    this.yielding = false;
    this.directions = [];
    signal.addEventListener("abort", () => abort.abort(), { once: true });
    this.requests = new ToolRequests(spec.tools, (event) => stream.push(event));
    void this.run(spec, stream, abort.signal, this.requests);
  }

  private async run(spec: EngineSessionSpec, stream: EngineEventStream, signal: AbortSignal, requests: ToolRequests): Promise<void> {
    const push = (event: EngineEvent): void => stream.push(event);
    const { kind, round } = attemptHeader(spec.task);
    let answer: string | undefined;
    let last = "";
    let index = 0;
    const usage = { inputTokens: Math.ceil((spec.instructions.length + (spec.resume?.note ?? spec.task).length) / 4), outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 1 };
    const sessionFile = spec.resume?.sessionFile ?? join(spec.stateDir, sessionName(kind));
    const keep = (entry: object): void => appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
    // A command a cancelled session cut off is not done.
    const finished = (): void => { if (!signal.aborted) keep({ type: "done", index, last, usage }); };
    const report = (): void => push({ kind: "usage", ...usage } satisfies EngineEvent & EngineUsage);
    /** The id of a task listed in a change of a plan, by its title: its heading is `## <id>: <title>`. */
    const idOf = (title: string): string | undefined => spec.task.split("\n").find((line) => line.startsWith("## t_") && line.endsWith(`: ${title}`))?.slice(3).split(":")[0];
    const text = (raw: string): string => unescaped(raw).replaceAll("%last%", last).replaceAll("%round%", String(round)).replace(/%task:([^%\n]+)%/gu, (whole, title: string) => idOf(title) ?? whole);
    /** A path of the script, kept inside the directory it is relative to. */
    const inside = (root: string | undefined, path: string, what: string): string => {
      if (!root) throw new Error(`the script uses ${what} but this attempt has no working copy`);
      const target = resolve(root, path);
      if (target !== root && !target.startsWith(root + sep)) throw new Error(`the script's ${what} path ${path} leaves the directory`);
      // A link in the working copy (a repository can commit one) must not carry the script out: no existing part of the path may be one.
      let walked = resolve(root);
      for (const part of relative(walked, target).split(sep).filter(Boolean)) {
        walked = join(walked, part);
        let link = false;
        try { link = lstatSync(walked).isSymbolicLink(); } catch { break; }
        if (link) throw new Error(`the script's ${what} path ${path} goes through a symbolic link`);
      }
      return target;
    };
    const nativeCall = (name: string, input: JsonValue, needs: "read" | "all", run: () => string): void => {
      if (spec.native === "none" || (needs === "all" && spec.native !== "all")) throw new Error(`the script uses ${name} but the agent's native tools are "${spec.native}"`);
      const callId = `native-${index}`;
      push({ kind: "native.call", callId, name, input });
      let ok = true;
      let output: string;
      try { output = run(); } catch (error) { ok = false; output = error instanceof Error ? error.message : String(error); }
      push({ kind: "native.result", callId, ok, output });
      last = output;
      usage.turns += 1;
      finished();
      report();
    };
    try {
      let saved: ReturnType<typeof savedSession> | undefined;
      if (spec.resume) {
        saved = savedSession(sessionFile);
        const { used } = spec.resume;
        // An attempt that goes on in its own session counts on from what it had used; another attempt starts from nothing.
        if (used) { usage.inputTokens += used.inputTokens; usage.outputTokens += used.outputTokens; usage.cachedInputTokens += used.cachedInputTokens; usage.microUsd += used.microUsd; usage.turns += used.turns; }
      } else {
        mkdirSync(dirname(sessionFile), { recursive: true });
        writeFileSync(sessionFile, `${JSON.stringify({ type: "session", engine: "fixture", version: 1 })}\n`);
      }
      push({ kind: "session", file: relative(spec.stateDir, sessionFile) });
      const commands = [...fixtureCommands(spec.instructions, kind, round), ...fixtureCommands(spec.task, kind, round)];
      /** Takes what was said while it ran, as a model reads it before it goes on. */
      const hear = (): void => {
        for (const direction of this.directions.splice(0)) {
          push({ kind: "heard", id: direction.id });
          push({ kind: "text", channel: "diagnostic", text: `heard: ${direction.text}` });
          commands.push(...fixtureCommands(direction.text.replace(/^- [^:]*: /gmu, ""), kind, round));
        }
      };
      for (let at = 0; ; at += 1) {
        if (signal.aborted) break;
        if (!this.yielding) hear();
        const command = commands[at];
        if (!command) break;
        // The turn boundary: a session asked to yield ends before the next command.
        if (this.yielding) { report(); push({ kind: "stopped", reason: "yielded" }); return; }
        index += 1;
        const [first, rest] = splitFirst(command.args);
        const done = saved?.done.get(index);
        if (done) {
          last = done.last;
          if (command.name === "reply") answer = text(command.args);
          if (command.name === "json") answer = JSON.stringify(JSON.parse(text(command.args)) as JsonValue);
          continue;
        }
        const engineCallId = `fixture-${index}`;
        if (saved?.calling.has(index) && spec.resume?.calls.some((call) => call.engineCallId === engineCallId)) {
          last = answerFor(spec.resume.calls, engineCallId, false).text;
          push({ kind: "text", channel: "diagnostic", text: `not calling ${first} again: the record says how it ended` });
          finished();
          continue;
        }
        switch (command.name) {
          case "reply": answer = text(command.args); break;
          case "say": push({ kind: "text", channel: "assistant", text: text(command.args) }); finished(); break;
          case "json": answer = JSON.stringify(JSON.parse(text(command.args)) as JsonValue); break;
          case "stream": {
            const [pause, words] = splitFirst(command.args);
            answer = text(words ?? "");
            let shown = "";
            for (const word of answer.split(/(?<=\s)/u)) {
              if (signal.aborted) break;
              shown += word;
              push({ kind: "draft", text: shown });
              await new Promise<void>((done) => { const timer = setTimeout(done, Number(pause) || 0); signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true }); });
            }
            break;
          }
          case "write": nativeCall("write", { path: first, content: text(rest) }, "all", () => { const file = inside(spec.workDir, first, "write"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text(rest)); return `wrote ${first}`; }); break;
          case "delete": nativeCall("delete", { path: first }, "all", () => { rmSync(inside(spec.workDir, first, "delete")); return `deleted ${first}`; }); break;
          case "read": nativeCall("read", { path: first }, "read", () => readFileSync(inside(spec.workDir, first, "read"), "utf8")); break;
          case "out": { const file = inside(spec.outDir, first, "out"); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text(rest)); finished(); break; }
          case "tool": {
            push({ kind: "text", channel: "diagnostic", text: `calling ${first}` });
            keep({ type: "call", index });
            // A call may end the session (it waits for a person): what was used up to it is reported first.
            report();
            last = await requests.execute(engineToolName(first), (rest ? JSON.parse(text(rest)) : {}) as JsonValue, engineCallId);
            usage.turns += 1;
            finished();
            report();
            break;
          }
          case "see": {
            const images = spec.images ?? [];
            last = images.length === 0 ? "no images" : `${images.length} images: ${images.map((image) => `${image.name} (${image.mediaType}, ${readFileSync(image.file).length} bytes)`).join(", ")}`;
            push({ kind: "text", channel: "diagnostic", text: last });
            finished();
            break;
          }
          case "usage": {
            const [input = 0, output = 0, microUsd = 0] = command.args.split(/\s+/u).map(Number);
            usage.inputTokens += input; usage.outputTokens += output; usage.microUsd += microUsd;
            finished();
            report();
            break;
          }
          case "sleep": await new Promise<void>((done) => { const timer = setTimeout(done, Number(command.args) || 0); signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true }); }); break;
          case "fail": throw new Error(command.args || "the fixture script failed");
          default: throw new Error(`unknown fixture command ${command.name}`);
        }
        if (command.name === "reply" || command.name === "json" || command.name === "stream" || command.name === "sleep") finished();
      }
      if (signal.aborted) { report(); push({ kind: "stopped", reason: "cancelled", detail: "the session was cancelled" }); return; }
      const final = answer ?? defaultAnswer(kind, spec.task);
      usage.outputTokens += Math.ceil(final.length / 4);
      push({ kind: "text", channel: "assistant", text: final });
      report();
      push({ kind: "stopped", reason: "completed" });
    } catch (error) {
      report();
      push({ kind: "stopped", reason: "error", detail: error instanceof Error ? error.message : String(error) });
    } finally {
      stream.close();
    }
  }

  events(signal: AbortSignal): AsyncIterable<EngineEvent> { return this.stream.read(signal); }

  async yield(): Promise<void> { this.yielding = true; }

  async steer(id: number, text: string): Promise<void> { this.directions.push({ id, text }); }

  async toolResult(callId: string, text: string): Promise<void> {
    if (!this.requests) throw new Error("no fixture session is running");
    this.requests.complete(callId, text);
  }

  async cancel(): Promise<void> {
    this.abort?.abort();
    this.requests?.clear();
  }

  async dispose(): Promise<void> { await this.cancel(); this.stream.close(); }
}
