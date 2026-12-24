import type { JsonValue, ResumeCall } from "@brain/contracts";
import type { EngineEvent, EngineTool } from "./port";

/** Names an engine's own tools may have; a workspace tool that would be called the same gets a prefix. */
const NATIVE_NAMES = new Set(["read", "grep", "find", "ls", "edit", "write", "bash", "glob", "shell", "patch"]);

/**
 * What the model calls a workspace tool. Model APIs take letters, digits, `_` and `-` only, so the dots of a tool name become
 * underscores (`git.open-pr` is `git_open-pr`); the description starts with the real name, which is the one prompts use.
 */
export function engineToolName(name: string): string {
  const plain = name.replace(/\./gu, "_");
  return NATIVE_NAMES.has(plain.toLowerCase()) ? `tool_${plain}` : plain;
}

/**
 * The prompts name tools by their real names, but the model's API knows them by the engine's name: a model that calls `memory.search` is told
 * the tool does not exist. This text, added to the instructions, says which name to call for every tool whose two names differ.
 */
export function toolNameNote(tools: ReadonlyArray<{ readonly name: string }>): string {
  const renamed = tools.filter((tool) => engineToolName(tool.name) !== tool.name);
  if (renamed.length === 0) return "";
  return `\n\n## Tool names\nCall each tool by the name this session lists: ${renamed.map((tool) => `\`${tool.name}\` is called \`${engineToolName(tool.name)}\``).join(", ")}. A call by any other name fails with "not found".`;
}

export const engineToolDescription = (tool: EngineTool): string => `[${tool.name}] ${tool.description}`.trim();

/**
 * What one tool answer may weigh in the model's context. The model sees at most this much of it, because every character is sent again with
 * every later turn of the attempt.
 */
const TOOL_RESULT_CHARS = 16_000;

/**
 * The text a model is shown for a tool answer: as it is when short, else its beginning and a plain note of what was left out, together no
 * longer than the bound, so that bounding it again changes nothing. `keepWhole` keeps the whole answer where the agent can read it and gives
 * that place, or nothing; `remark` is always shown, after the answer.
 */
export function boundedToolText(output: JsonValue, { keepWhole, remark = "" }: { keepWhole?: () => string | undefined; remark?: string } = {}): string {
  const text = typeof output === "string" ? output : JSON.stringify(output) ?? "null";
  if (text.length + remark.length <= TOOL_RESULT_CHARS) return text + remark;
  const file = keepWhole?.();
  const rest = file === undefined ? "Ask for something narrower if the rest matters." : `The whole answer is in the file ${file}: search it, or read it part by part, to its end when all of it matters.`;
  const note = `\n[cut: only the beginning of an answer of ${text.length} characters is shown. ${rest}]${remark}`;
  return text.slice(0, TOOL_RESULT_CHARS - note.length) + note;
}

/** The part of a file a model is shown when it read more than the bound from line `from` on: whole lines, and the line to go on from. */
export function boundedFileText(text: string, from: number): string {
  if (text.length <= TOOL_RESULT_CHARS) return text;
  const end = text.lastIndexOf("\n", TOOL_RESULT_CHARS - 100);
  // The first line alone is longer than the bound: no line number leads into it.
  if (end <= 0) return boundedToolText(text);
  const shown = text.slice(0, end);
  const next = from + shown.split("\n").length;
  return `${shown}\n\n[Lines ${from}-${next - 1} are shown. Use offset=${next} to continue.]`;
}

/** A whole tool answer as a file to read line by line: a text field stands as it is written, not as one line of JSON. */
export function wholeToolText(output: JsonValue): string {
  if (typeof output === "string") return output;
  if (output === null || typeof output !== "object" || Array.isArray(output)) return JSON.stringify(output, null, 2);
  return Object.entries(output).map(([name, value]) => (typeof value === "string" ? `${name}: ${value.includes("\n") ? "\n" : ""}${value}` : `${name}: ${JSON.stringify(value, null, 2)}`)).join("\n");
}

/**
 * What a reopened session is told of a call it holds without a result: how the record says it ended. One of the engine's own tools has no
 * record of its end here, and one of the others without a record never reached Brain.
 */
export function answerFor(calls: readonly ResumeCall[], engineCallId: string, native: boolean): { readonly ok: boolean; readonly text: string } {
  const call = [...calls].reverse().find((entry) => entry.engineCallId === engineCallId);
  if (!call) {
    return { ok: false, text: native ? "Interrupted: whether this finished is not known. Check its effect before repeating it." : "Interrupted before this call reached Brain: it was not made. Make it again if you still need it." };
  }
  const output = boundedToolText(call.output);
  if (call.state === "unknown") return { ok: false, text: `The outcome of this call is unknown: it was started, and whether it happened is not known. Do not call it again until that is resolved; check what it did.\n${output}` };
  if (call.state === "succeeded") return { ok: true, text: output };
  return { ok: false, text: call.state === "rejected" ? `This call was not made: ${output}` : `The call failed: ${output}` };
}

export interface ToolRequestPolicy {
  /** Calls a session may make; the next one is refused, not carried out. */
  readonly maxCalls?: number;
  /** A reason to refuse every further call right now (the attempt's allowance is nearly used); the model is told to write its answer. */
  readonly refuse?: () => string | undefined;
}

/**
 * The workspace-tool calls of one engine session. A call the model makes becomes a `tool.request` event; the runner carries it out
 * (validation, approval, sandbox) and answers through `complete`, and the model gets that text. A refused call never leaves the engine.
 */
export class ToolRequests {
  private readonly tools = new Map<string, EngineTool>();
  private readonly pending = new Map<string, (text: string) => void>();
  private asked = 0;

  constructor(tools: readonly EngineTool[], private readonly push: (event: EngineEvent) => void, private readonly policy: ToolRequestPolicy = {}) {
    for (const tool of tools) this.tools.set(engineToolName(tool.name), tool);
  }

  /** The tools by the name the model calls them. */
  entries(): Array<readonly [string, EngineTool]> { return [...this.tools]; }
  names(): string[] { return [...this.tools.keys()]; }
  has(engineName: string): boolean { return this.tools.has(engineName); }

  async execute(engineName: string, input: JsonValue, engineCallId?: string): Promise<string> {
    const tool = this.tools.get(engineName);
    if (!tool) return JSON.stringify({ refused: true, error: `There is no tool ${engineName} in this task.` });
    const stop = this.policy.refuse?.();
    if (stop) return JSON.stringify({ refused: true, error: stop });
    this.asked += 1;
    if (this.policy.maxCalls !== undefined && this.asked > this.policy.maxCalls) {
      return JSON.stringify({ refused: true, error: "The tool-call budget is used up. Stop calling tools now and write the answer from what you already have, saying what you could not check." });
    }
    const callId = `request-${this.asked}`;
    const answered = new Promise<string>((resolve) => this.pending.set(callId, resolve));
    this.push({ kind: "tool.request", callId, tool: tool.name, input, ...(engineCallId ? { engineCallId } : {}) });
    try { return await answered; } finally { this.pending.delete(callId); }
  }

  complete(callId: string, text: string): void {
    const resolve = this.pending.get(callId);
    if (!resolve) throw new Error("the tool result does not match a pending request");
    resolve(text);
  }

  /** The session is ending: a call still waiting is answered so nothing hangs on it. */
  clear(): void {
    for (const resolve of this.pending.values()) resolve(JSON.stringify({ refused: true, error: "The session ended before this call was answered." }));
    this.pending.clear();
  }
}
