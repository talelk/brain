import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll } from "vitest";

/**
 * A scripted model gateway on loopback (OpenAI-compatible chat completions, streamed). No model is involved: it answers each request
 * with the next step of the script, a tool call or the final text, refuses it, or drops the connection after the words of `cut`.
 */
export type Step = { tool: string; args: Record<string, unknown> } | { text: string } | { fail: string } | { cut: string };
export interface Message { role: string; content?: unknown; tool_call_id?: string }
export interface Seen { authorization: string | undefined; model: unknown; tools: string[]; path: string; messages: Message[] }

/** Every server a gateway of this file started; closed when the file's tests are over. */
const servers: Server[] = [];
afterAll(() => { for (const server of servers.splice(0)) server.close(); });

export const textOf = (message: Message | undefined): string => (typeof message?.content === "string" ? message.content : ((message?.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join(""));

export async function gateway(steps: Step[]): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}") as { model?: unknown; tools?: Array<{ function?: { name?: string } }>; messages?: Message[] };
      const step = steps[seen.length] ?? { text: "nothing left in the script" };
      seen.push({ authorization: request.headers.authorization, model: body.model, tools: (body.tools ?? []).map((tool) => tool.function?.name ?? ""), path: request.url ?? "", messages: body.messages ?? [] });
      if ("fail" in step) { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: step.fail } })); return; }
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: `c${seen.length}`, object: "chat.completion.chunk", created: 1, model: "main", choices, ...extra })}\n\n`;
      if ("cut" in step) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(chunk([{ index: 0, delta: { role: "assistant", content: step.cut }, finish_reason: null }]), () => { setTimeout(() => response.destroy(), 50); });
        return;
      }
      const delta = "tool" in step
        ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        : { role: "assistant", content: step.text };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(chunk([{ index: 0, delta, finish_reason: null }]) + chunk([{ index: 0, delta: {}, finish_reason: "tool" in step ? "tool_calls" : "stop" }]) + chunk([], { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) + "data: [DONE]\n\n");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

/** A tool Brain runs, which a scripted session calls once per step that has a note. */
export const NOTE_TOOL = { name: "task.note", description: "Writes a note.", effect: "read" as const, runs: "brain" as const, inputSchema: { type: "object", properties: { text: { type: "string" } } } };
/** A window of 20,000 tokens: Pi compacts once the conversation passes 14,000 and keeps about the last 2,000. */
export const smallWindow = (gatewayUrl: string) => ({ gatewayUrl, routes: [{ provider: "openai-compatible" as const, route: "main", contextTokens: 20_000, compactAt: 0.7 }] });

export interface CompactingStep {
  say?: string;
  note?: string;
  /** How many tokens the gateway says the conversation holds. */
  context?: number;
  /** The request is refused, once this has settled, in the words of `error`. */
  fail?: () => Promise<void>;
  error?: string;
}

const long = (marker: string, chars: number): string => `${marker} ${"word ".repeat(chars / 5)}`;
/** Three notes of a session long enough to be compacted: its third reply says the conversation passed the share at which Pi compacts. */
export const LONG_STEPS: CompactingStep[] = [{ say: long("EARLY-NARRATION", 4_000), note: "one" }, { say: long("LATER-NARRATION", 10_000), note: "two" }, { note: "three", context: 15_000 }];

/**
 * A gateway for a session long enough to be compacted: Pi's own requests for a summary are told apart and answered (refused when there is
 * no summary), every other request takes the next step. `seen` holds the messages of the requests that took a step; `asked` is told of each
 * request for a summary, before it is answered.
 */
export async function compactingGateway(steps: CompactingStep[], summary: string | undefined, asked?: () => void): Promise<{ baseUrl: string; seen: Message[][]; summaries: () => number }> {
  const seen: Message[][] = [];
  let summaries = 0;
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      const refuse = (message = "the model went away"): void => { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message } })); };
      const reply = (delta: object, reason: string, context: number): void => {
        const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices, ...extra })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(chunk([{ index: 0, delta, finish_reason: null }]) + chunk([{ index: 0, delta: {}, finish_reason: reason }]) + chunk([], { usage: { prompt_tokens: context, completion_tokens: 20, total_tokens: context + 20 } }) + "data: [DONE]\n\n");
      };
      if (raw.includes("You are a context summarization assistant")) {
        summaries += 1;
        asked?.();
        if (summary === undefined) refuse(); else reply({ role: "assistant", content: summary }, "stop", 100);
        return;
      }
      const taken = seen.push((JSON.parse(raw) as { messages?: Message[] }).messages ?? []);
      const step = steps[taken - 1] ?? { say: "Done." };
      if (step.fail) { void step.fail().then(() => refuse(step.error)); return; }
      if (step.note === undefined) { reply({ role: "assistant", content: step.say }, "stop", step.context ?? 100); return; }
      reply({ role: "assistant", content: step.say ?? null, tool_calls: [{ index: 0, id: `call_${taken}`, type: "function", function: { name: "task_note", arguments: JSON.stringify({ text: step.note }) } }] }, "tool_calls", step.context ?? 100);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, summaries: () => summaries };
}
