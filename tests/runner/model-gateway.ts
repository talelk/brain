import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll } from "vitest";

/**
 * A scripted model gateway on loopback (OpenAI-compatible chat completions, streamed). No model is involved: it answers each request
 * with the next step of the script, a tool call or the final text, or refuses it.
 */
export type Step = { tool: string; args: Record<string, unknown> } | { text: string } | { fail: string };
export interface Message { role: string; content?: unknown; tool_call_id?: string }
export interface Seen { authorization: string | undefined; model: unknown; tools: string[]; path: string; messages: Message[] }

/** Every server a gateway of this file started; closed when the file's tests are over. */
export const servers: Server[] = [];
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
