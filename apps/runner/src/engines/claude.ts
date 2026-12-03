import { readFileSync } from "node:fs";
import { MAX_REPLY_TOKENS, type JsonValue } from "@brain/contracts";
import { z } from "zod";
import type { ZodTypeAny } from "zod";
import { EngineEventStream } from "./event-stream";
import { engineFailureDetail } from "./failure-detail";
import { loadLibrary, probeLibrary } from "./library";
import { overCostCap } from "./limits";
import type { EngineAdapter, EngineEvent, EngineSessionSpec, NativeToolNames } from "./port";
import { boundedToolText, engineToolDescription, ToolRequests } from "./tool-calls";

const PACKAGE = "@anthropic-ai/claude-agent-sdk";
const MCP_PREFIX = "mcp__brain__";

/** Claude Code's own tools at each level: reading and searching, then editing and the shell. */
const CLAUDE_NATIVE: NativeToolNames = { none: [], read: ["Read", "Glob", "Grep"], all: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"] };

/** The top-level properties of a tool's input schema as the SDK's tool definition takes them: each keeps its description and its allowed values. */
function shapeOf(schema: Record<string, JsonValue>): Record<string, ZodTypeAny> {
  const properties = (schema["properties"] as Record<string, Record<string, JsonValue>> | undefined) ?? {};
  const required = new Set((schema["required"] as string[] | undefined) ?? []);
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, value] of Object.entries(properties)) {
    // A schema an outside server wrote may use what zod does not read; the call is checked against the schema itself anyway.
    let one: ZodTypeAny;
    try { one = z.fromJSONSchema(value as Parameters<typeof z.fromJSONSchema>[0]); } catch { one = z.unknown(); }
    shape[key] = required.has(key) ? one : one.optional();
  }
  return shape;
}

type ContentBlock = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean; content?: string | Array<{ type: string; text?: string }> };
type SdkMessage = {
  type: string; subtype?: string; is_error?: boolean; result?: string; total_cost_usd?: number;
  message?: { id?: string; content?: ContentBlock[] | string; usage?: SdkMessage["usage"] };
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  /** A `stream_event` (with `includePartialMessages`): a piece of the reply the model is writing. `parent_tool_use_id` is set for a subagent's. */
  event?: { type?: string; content_block?: { type?: string; text?: string }; delta?: { type?: string; text?: string } };
  parent_tool_use_id?: string | null;
};

/**
 * The address the SDK is given. It appends `/v1/messages` itself, and the gateway serves the Anthropic form at `<gateway>/messages` with
 * `<gateway>` ending in `/v1`, so that last `/v1` is left to the SDK.
 */
const anthropicBase = (gatewayUrl: string): string => gatewayUrl.replace(/\/v1\/?$/u, "");

const blockText = (content: ContentBlock["content"]): string => (typeof content === "string" ? content : (content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join(""));

/**
 * Claude (the Claude Agent SDK). It calls the Governor's gateway as its Anthropic endpoint (`<gateway>/messages`) with the attempt's token. Its own tools are
 * the `tools` option at the agent's native level, with the working copy as working directory; workspace tools are an in-process MCP
 * server whose calls go to the runner. Nothing else is allowed: no settings files, no other built-in tool.
 */
export class ClaudeEngine implements EngineAdapter {
  readonly id = "claude";
  readonly capabilities = { nativeResume: false, yields: true, steers: false, images: true };
  /** Asked to end before the model is next called. */
  private yielding = false;
  private abort: AbortController | null = null;
  private stream = new EngineEventStream();
  private query: { close(): void } | undefined;
  private requests: ToolRequests | undefined;

  async probe() { return probeLibrary(this.id, PACKAGE); }

  private async complete(spec: EngineSessionSpec, stream: EngineEventStream, abort: AbortController): Promise<void> {
    const push = (event: EngineEvent): void => stream.push(event);
    let turns = 0;
    let output = "";
    // What each reply used, by its id: a session ended before its result message still reports what it spent.
    const replies = new Map<string, NonNullable<SdkMessage["usage"]>>();
    const spent = (): void => {
      const sum = (field: keyof NonNullable<SdkMessage["usage"]>): number => [...replies.values()].reduce((total, usage) => total + (usage[field] ?? 0), 0);
      push({ kind: "usage", inputTokens: sum("input_tokens") + sum("cache_creation_input_tokens"), outputTokens: sum("output_tokens"), cachedInputTokens: sum("cache_read_input_tokens"), microUsd: 0, turns });
    };
    try {
      const { query, tool, createSdkMcpServer } = await loadLibrary<typeof import("@anthropic-ai/claude-agent-sdk")>(PACKAGE);
      const requests = new ToolRequests(spec.tools, push, { ...(spec.limits.maxTurns > 0 ? { maxCalls: spec.limits.maxTurns } : {}) });
      this.requests = requests;
      const tools = requests.entries().map(([name, entry]) => tool(name, engineToolDescription(entry), shapeOf(entry.inputSchema as Record<string, JsonValue>), async (args) => {
        // A call may end the session (it waits for a person): the replies up to it are reported first.
        spent();
        return { content: [{ type: "text" as const, text: await requests.execute(name, args as JsonValue) }] };
      }));
      const mcpServer = tools.length ? createSdkMcpServer({ name: "brain", version: "1", tools }) : undefined;
      const native = CLAUDE_NATIVE[spec.native];
      const calls = new Set<string>();
      // With pictures the task is one message of text and image blocks, given as a stream of one message; without, it is the text as always.
      const first = (): AsyncIterable<unknown> => (async function* () {
        yield {
          type: "user", parent_tool_use_id: null, session_id: "",
          message: { role: "user", content: [{ type: "text", text: spec.task }, ...(spec.images ?? []).map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: readFileSync(image.file).toString("base64") } }))] },
        };
      })();
      const execution = query({
        prompt: (spec.images && spec.images.length > 0 ? first() : spec.task) as never,
        options: {
          model: spec.model.name, cwd: spec.workDir ?? spec.stateDir, ...(spec.limits.maxTurns > 0 ? { maxTurns: spec.limits.maxTurns } : {}), systemPrompt: spec.instructions,
          // `tools` is the whole set of built-in tools the model is offered; `allowedTools` lets exactly those and the workspace tools run, and
          // `dontAsk` refuses anything else instead of asking a person who is not there.
          tools: [...native], allowedTools: [...native, ...requests.names().map((name) => `${MCP_PREFIX}${name}`)], settingSources: [], permissionMode: "dontAsk",
          ...(mcpServer ? { mcpServers: { brain: mcpServer } } : {}),
          // The pieces of the reply as the model writes them, to show the message as it is written (the whole message still comes as before).
          includePartialMessages: true,
          ...(spec.limits.maxMicroUsd > 0 ? { maxBudgetUsd: spec.limits.maxMicroUsd / 1_000_000 } : {}),
          // The SDK process gets this environment and no other: the gateway and the attempt's token, never a key of the runner's.
          env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", HOME: spec.stateDir, ANTHROPIC_BASE_URL: anthropicBase(spec.model.baseUrl), ANTHROPIC_API_KEY: spec.model.token, ANTHROPIC_AUTH_TOKEN: spec.model.token,
            // A model call that fails is made once more and no more: the SDK would otherwise try for minutes while the attempt holds its slot,
            // and when to try again is the Governor's to say.
            CLAUDE_CODE_MAX_RETRIES: "1",
            // Nor is the model asked for a title of a session nobody looks at.
            CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(spec.limits.maxTokens > 0 ? Math.min(spec.limits.maxTokens, spec.limits.maxOutputTokens ?? MAX_REPLY_TOKENS) : spec.limits.maxOutputTokens ?? MAX_REPLY_TOKENS), DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", ...spec.commandEnv,
            ...Object.fromEntries(["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "no_proxy", "NO_PROXY"].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : []))) },
          abortController: abort,
        } as never,
      });
      this.query = execution;
      let completed = false;
      let resultText = "";
      /** The words of the reply being written. */
      let writing = "";
      for await (const message of execution) {
        const m = message as unknown as SdkMessage;
        const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
        if (m.type === "stream_event" && !m.parent_tool_use_id) {
          const piece = m.event;
          if (piece?.type === "message_start") writing = "";
          // Each text block is recorded as a message of its own, so each begins its own draft.
          else if (piece?.type === "content_block_start" && piece.content_block?.type === "text") writing = piece.content_block.text ?? "";
          else if (piece?.type === "content_block_delta" && piece.delta?.type === "text_delta") { writing += piece.delta.text ?? ""; push({ kind: "draft", text: writing }); }
          continue;
        }
        if (m.type === "assistant") {
          turns += 1;
          if (m.message?.usage) replies.set(m.message.id ?? String(turns), m.message.usage);
          const callsTool = blocks.some((block) => block.type === "tool_use");
          for (const block of blocks) {
            // What the model says before a tool call is narration; the answer is what it writes in a message that calls none.
            if (block.type === "text" && block.text) { if (!callsTool) output += block.text; push({ kind: "text", channel: callsTool ? "diagnostic" : "assistant", text: block.text }); }
            if (block.type === "tool_use" && block.id && block.name && !block.name.startsWith(MCP_PREFIX)) { calls.add(block.id); push({ kind: "native.call", callId: block.id, name: block.name, input: (block.input ?? {}) as JsonValue }); }
          }
        }
        if (m.type === "user") {
          for (const block of blocks) if (block.type === "tool_result" && block.tool_use_id && calls.delete(block.tool_use_id)) push({ kind: "native.result", callId: block.tool_use_id, ok: block.is_error !== true, output: boundedToolText(blockText(block.content)) });
          // The tools of a reply have answered: the turn boundary, where a session asked to yield ends.
          if (this.yielding && calls.size === 0) {
            spent();
            push({ kind: "stopped", reason: "yielded" });
            abort.abort();
            return;
          }
        }
        if (m.type === "result") {
          const inputTokens = (m.usage?.input_tokens ?? 0) + (m.usage?.cache_creation_input_tokens ?? 0), outputTokens = m.usage?.output_tokens ?? 0, cachedInputTokens = m.usage?.cache_read_input_tokens ?? 0;
          const microUsd = Math.ceil((m.total_cost_usd ?? 0) * 1_000_000);
          push({ kind: "usage", inputTokens, outputTokens, cachedInputTokens, microUsd, turns });
          if (m.subtype === "error_max_turns" || m.subtype === "error_max_budget_usd") { push({ kind: "stopped", reason: "limit", detail: `Claude stopped at the agent's limit (${m.subtype})` }); return; }
          // A run that ends in an error of the API is named "success" by the SDK: its words alone say what happened.
          if (m.subtype !== "success" || m.is_error) throw new Error(`Claude run did not succeed${m.subtype === "success" ? "" : `: ${m.subtype ?? "unknown result"}`}${typeof m.result === "string" ? `: ${m.result}` : ""}`);
          if (!output.trim() && ((spec.limits.maxTokens > 0 && inputTokens + outputTokens + cachedInputTokens > spec.limits.maxTokens) || overCostCap(microUsd, spec.limits.maxMicroUsd))) { push({ kind: "stopped", reason: "limit", detail: "Claude used the agent's allowance before it wrote an answer" }); return; }
          completed = true;
          if (typeof m.result === "string") resultText = m.result;
        }
      }
      if (!completed) throw new Error("Claude stream ended without a result");
      if (!output.trim() && resultText) push({ kind: "text", channel: "assistant", text: resultText });
      push({ kind: "stopped", reason: "completed" });
    } catch (error) {
      push({ kind: "stopped", reason: abort.signal.aborted ? "cancelled" : "error", detail: engineFailureDetail(error instanceof Error ? error.message : "Claude SDK run failed") });
    } finally {
      stream.close();
    }
  }

  async yield(): Promise<void> { this.yielding = true; }

  async steer(): Promise<void> { /* The SDK session takes no words while it runs: it is ended and goes on with them. */ }

  async start(spec: EngineSessionSpec, signal: AbortSignal): Promise<void> {
    this.yielding = false;
    this.stream = new EngineEventStream();
    const abort = new AbortController();
    this.abort = abort;
    signal.addEventListener("abort", () => abort.abort(), { once: true });
    void this.complete(spec, this.stream, abort);
  }

  events(signal: AbortSignal): AsyncIterable<EngineEvent> { return this.stream.read(signal); }

  async toolResult(callId: string, text: string): Promise<void> {
    if (!this.requests) throw new Error("no Claude session is running");
    this.requests.complete(callId, text);
  }

  async cancel(): Promise<void> {
    this.requests?.clear();
    this.abort?.abort();
    this.query?.close();
    this.query = undefined;
  }

  async dispose(): Promise<void> {
    await this.cancel();
    this.stream.close();
  }
}
