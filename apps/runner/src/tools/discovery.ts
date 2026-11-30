import { DISCOVERY_ABOVE, DISCOVERY_FOUND, DISCOVERY_MATCHES, wordsOf, type JsonValue, type NativeLevel, type OfferTool } from "@brain/contracts";
import { isJsonObject } from "../engines/json-reply";
import type { EngineTool } from "../engines/port";
import { engineToolName } from "../engines/tool-calls";

/**
 * Progressive tool discovery (docs/model.md, "An agent"). An agent with many workspace tools is not given every form at once: its session
 * lists the tools of the task board and of memory, those the task names, and the best matches of its words, with two tools of the runner's
 * own. `tools_find` describes others of the agent's tools; `tools_call` calls any of them by name, and that call is checked, approved and
 * recorded under the tool's own name, as a direct one. Nothing here grants a tool: both see the agent's tools and no other.
 */
const FIND_TOOL = "tools_find";
const CALL_TOOL = "tools_call";

const META: readonly EngineTool[] = [
  {
    name: FIND_TOOL, effect: "read",
    description: "Finds more of your tools by what they do: say what you need in a few words. It answers the name, description and input of each tool found, to be called with tools_call.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "What the tool should do, or part of its name" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: CALL_TOOL, effect: "write",
    description: "Calls one of your tools by its name, with the input its form asks for (as tools_find shows it). The call is checked, approved and recorded exactly as a direct one.",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "The tool's name" }, input: { type: "object", description: "The tool's input" } }, required: ["name", "input"], additionalProperties: false },
  },
];

export interface Discovery {
  /** The agent's tools the session lists with their forms. */
  readonly shown: readonly OfferTool[];
  /** The runner's own two, listed beside them. */
  readonly meta: readonly EngineTool[];
  /** What the agent's instructions say of the tools that are not listed. */
  readonly note: string;
  /** Answers one call of the session: a search, a call by name, or any other as it is. `call` carries out a tool of the agent. */
  execute(tool: string, input: JsonValue, call: (tool: string, input: JsonValue) => Promise<string>): Promise<string>;
}

const words = (text: string): ReadonlySet<string> => wordsOf(text.replace(/[._-]/gu, " "));
const wordsOfTool = (tool: OfferTool): ReadonlySet<string> => words(`${tool.name} ${tool.description}`);
/** How many of the words asked a tool's name and description hold, a word of its name counting twice. */
function score(asked: ReadonlySet<string>, tool: OfferTool): number {
  const held = wordsOfTool(tool);
  const named = words(tool.name);
  return [...asked].reduce((sum, word) => sum + (held.has(word) ? 1 : 0) + (named.has(word) ? 1 : 0), 0);
}
/** The tools that match some of the words, best first, then by name. */
const ranked = (asked: ReadonlySet<string>, tools: readonly OfferTool[]): OfferTool[] =>
  tools.map((tool) => ({ tool, score: score(asked, tool) })).filter((one) => one.score > 0).sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name)).map((one) => one.tool);

/** Whether a text names a tool: its name standing alone, a full stop after it allowed. */
const names = (text: string, tool: string): boolean => new RegExp(`(?<![\\w.-])${tool.replace(/\./gu, "\\.")}(?![\\w-]|\\.\\w)`, "u").test(text);
const parsed = (value: JsonValue): JsonValue => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as JsonValue; } catch { return value; }
};

/**
 * How a session presents an agent's tools; undefined when it lists them all: the agent says `tool_discovery = "all"`, or has no more than
 * `DISCOVERY_ABOVE`. What it lists depends only on the tools and the task's words, so a reopened session lists the same.
 */
export function discover(tools: readonly OfferTool[], mode: "auto" | "all", task: { readonly title: string; readonly goal: string }, native: NativeLevel = "none"): Discovery | undefined {
  if (mode === "all" || tools.length <= DISCOVERY_ABOVE) return undefined;
  const text = `${task.title}\n${task.goal}`;
  const always = tools.filter((tool) => tool.name.startsWith("task.") || tool.name.startsWith("memory.") || names(text, tool.name));
  const matched = ranked(words(text), tools.filter((tool) => !always.includes(tool))).slice(0, DISCOVERY_MATCHES);
  const shown = tools.filter((tool) => always.includes(tool) || matched.includes(tool));
  const hidden = tools.filter((tool) => !shown.includes(tool));
  const note = hidden.length === 0 ? "" : `\n\n## More tools\nYou have ${hidden.length} more tools that are not listed${native === "none" ? "" : " beside your own"}: ${hidden.map((tool) => tool.name).join(", ")}. See what one takes with ${FIND_TOOL}, then call it with ${CALL_TOOL}.`;
  const byName = (name: string): string => tools.find((tool) => tool.name === name || engineToolName(tool.name) === name)?.name ?? name;
  const described = (tool: OfferTool): JsonValue => ({ name: tool.name, description: tool.description, effect: tool.effect, input: tool.inputSchema as JsonValue });
  return {
    shown, meta: META, note,
    async execute(tool, input, call) {
      if (tool === FIND_TOOL) {
        const query = isJsonObject(input) && typeof input["query"] === "string" ? input["query"] : "";
        const found = ranked(words(query), hidden).concat(hidden.filter((one) => query.trim() !== "" && one.name.includes(query.trim()))).filter((one, index, all) => all.indexOf(one) === index).slice(0, DISCOVERY_FOUND);
        return JSON.stringify(found.length > 0 ? { tools: found.map(described) } : { tools: [], note: "Nothing matches. These are the tools that are not listed; search with a part of a name.", names: hidden.map((one) => one.name) });
      }
      if (tool !== CALL_TOOL) return call(tool, input);
      const name = isJsonObject(input) && typeof input["name"] === "string" ? input["name"] : "";
      if (name === "") return JSON.stringify({ refused: true, error: `${CALL_TOOL} takes the name of a tool and its input.` });
      // A model that writes the input as a text of JSON meant the object it holds.
      return call(byName(name), parsed((isJsonObject(input) ? input["input"] : undefined) ?? {}));
    },
  };
}
