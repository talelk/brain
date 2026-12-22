import { callHoldsImages, withoutImages } from "@brain/contracts/images";
import { readCapped } from "../body-limit";
import { gatewayStats } from "../health/metrics";
import { secretName, WRAP_UP_SHARE, type AttemptUsage } from "@brain/contracts";
import type { Context } from "hono";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { markChanged } from "../events";
import { errorFields, log } from "../log";
import { payloadOf, taskOf } from "../tasks/store";
import { readSecret } from "../trust/secrets";
import { levelOf, modelsAt, type ClearedModel } from "./cleared";
import { candidatesOf } from "./offer";
import { namedModel } from "../tasks/routing";
import { capOf, meterUsage, spentBesides } from "../trust/usage";
import { activeManifest, manifestOf } from "../workspace/store";
import { attemptOfModelToken } from "./routes";

/**
 * The model gateway (docs/architecture.md section 6). An engine, and the commands of an agent with `model_in_commands`, reach a model only
 * here, with the token of the attempt: OpenAI-style at
 * `/model/v1/chat/completions`, Anthropic-style at `/model/v1/messages`, and for commands the same two under `/model/v1/commands`, which
 * stop earlier. The Governor forwards to the workspace's models of that kind in
 * order (the agent's own first), of those that may be sent what the goal holds, moves to the next when one refuses for quota or is not
 * available, keeps the keys to itself, and adds the
 * token counts and the cost of each answer to the attempt's usage: the cost the model server reports, or else the token counts at the
 * model's prices in `brain.toml` (nothing when it has none). It keeps no request and no answer.
 */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/** What stands where a picture was, for a model that did not say it accepts pictures. */
const IMAGE_LEFT_OUT = "[A picture was here. This model is not declared to accept images (images = true on its [[model]] entry), so none was sent.]";
const CALL_TIMEOUT_MS = 10 * 60_000;
type Provider = "openai-compatible" | "anthropic";
type Reported = { usage?: Record<string, unknown>; message?: { usage?: Record<string, unknown> } } | null;
const usageOf = (value: unknown): Record<string, unknown> | undefined => (value as Reported)?.usage ?? (value as Reported)?.message?.usage;
const refusal = (status: number, message: string): Response => Response.json({ error: { message, type: status === 401 ? "invalid_api_key" : "gateway_refused", code: null } }, { status });

/** Adds to `into` what one JSON answer (or one frame of a stream) says about usage, in either vendor's words. */
function readUsage(value: unknown, into: AttemptUsage): AttemptUsage {
  const usage = usageOf(value);
  if (!usage || typeof usage !== "object") return into;
  const count = (name: string): number | undefined => (typeof usage[name] === "number" ? Math.max(0, Math.round(usage[name])) : undefined);
  const next = { ...into };
  const cached = (usage["prompt_tokens_details"] as { cached_tokens?: unknown } | undefined)?.cached_tokens;
  if (count("prompt_tokens") !== undefined) Object.assign(next, { inputTokens: count("prompt_tokens"), outputTokens: count("completion_tokens") ?? next.outputTokens, cachedInputTokens: typeof cached === "number" ? cached : next.cachedInputTokens });
  if (count("input_tokens") !== undefined) Object.assign(next, { inputTokens: (count("input_tokens") ?? 0) + (count("cache_read_input_tokens") ?? 0) + (count("cache_creation_input_tokens") ?? 0), cachedInputTokens: count("cache_read_input_tokens") ?? 0 });
  if (count("output_tokens") !== undefined) next.outputTokens = count("output_tokens") ?? 0;
  // A model server that prices its own calls says so in `usage.cost`, in dollars.
  if (typeof usage["cost"] === "number") next.microUsd = Math.round(usage["cost"] * 1_000_000);
  return next;
}

/** A `retry-after` header as milliseconds from now: seconds, or an HTTP date. */
function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds < 0 ? undefined : Math.round(seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

async function forward(gov: Gov, c: Context, provider: Provider, fromCommand = false): Promise<Response> {
  const received = performance.now();
  let measured = false;
  const request = c.req.raw;
  const token = /^Bearer (.+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? request.headers.get("x-api-key") ?? "";
  const attempt = attemptOfModelToken(gov, token);
  if (!attempt) return refusal(401, "The model token is not valid: its attempt is not running any more");
  const task = taskOf(gov.db, attempt.task_id);
  const manifest = manifestOf(gov, task.snapshot_digest);
  // The gateway itself holds the two money limits, because an engine may report no cost at all.
  const cap = capOf(activeManifest(gov, attempt.workspace_id));
  if (cap > 0 && spentBesides(gov, attempt.workspace_id, attempt.id) >= cap) return refusal(403, "The workspace's daily spend cap is used up; this call was not sent");
  const agent = manifest.agents[attempt.agent];
  // What the attempt may use, fixed at its claim: what is left of its agent's limits, and its share of its goal's. An engine may count
  // nothing, an unpriced model makes no spend, and the calls of an agent's commands are in no engine's count: here both hold, call by call.
  const { tokens = 0, microUsd: limit = 0 } = payloadOf(attempt).allowance ?? {};
  const metered = gov.db.prepare("SELECT metered_micro_usd AS micro, input_tokens + output_tokens AS tokens FROM usage WHERE attempt_id=?").get(attempt.id) as { micro: number; tokens: number } | undefined;
  const used = { tokens: metered?.tokens ?? 0, micro: metered?.micro ?? 0 };
  if (tokens > 0 && used.tokens >= tokens) return refusal(403, "This attempt has used up the tokens it may use (its agent's limit, or its share of its goal's); this call was not sent");
  if (limit > 0 && used.micro >= limit) return refusal(403, "This attempt has used up the money it may spend (its agent's limit, or its share of its goal's); this call was not sent");
  // Commands stop earlier, so what is left is the agent's own, to write its answer: an attempt whose commands used everything would end with none.
  if (fromCommand && agent?.model_in_commands && ((tokens > 0 && used.tokens >= tokens * WRAP_UP_SHARE) || (limit > 0 && used.micro >= limit * WRAP_UP_SHARE))) {
    return refusal(403, `The commands of this attempt have used their ${WRAP_UP_SHARE * 100}% of the tokens or money it may use; this call was not sent. The rest is left for the agent to write its answer`);
  }
  // Only the models that may be sent what the goal holds are tried: a call never falls back to a less cleared one.
  const level = levelOf(gov, task);
  const { allowed, withheld, from } = modelsAt(gov, attempt.workspace_id, manifest, level);
  // The model the attempt was given first, then the one its agent's route trusts, then the rest in the order of brain.toml.
  const models = candidatesOf(allowed, provider, payloadOf(attempt).route?.model, agent && namedModel(agent, allowed));
  if (models.length === 0) {
    if (!withheld.some((model) => model.provider === provider)) return refusal(404, `This workspace has no ${provider} model`);
    return refusal(403, `No ${provider} model of this workspace may be sent ${level} data, which this work holds; this call was not sent. An admin says what a model may receive with data = "${level}" on its [[model]] entry in brain.toml`);
  }
  const raw = await readCapped(request, MAX_REQUEST_BYTES);
  let call: Record<string, unknown>;
  try {
    if (!raw) throw new Error("too large");
    call = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    if (call === null || typeof call !== "object" || Array.isArray(call)) throw new Error("not an object");
  } catch {
    return refusal(400, "The request is not a JSON object the gateway takes");
  }
  // A stream always reports its token counts, so the call can be recorded.
  if (provider === "openai-compatible" && call["stream"] === true) call["stream_options"] = { ...(call["stream_options"] as object | undefined), include_usage: true };

  // A picture goes only to a model that says it accepts pictures (`images = true`). Every other model, the first of the order included, is sent words in its place: a conversation
  // gets to hold one when an engine's own tool reads an image file, and it goes on without the picture instead of failing.
  const holdsImages = callHoldsImages(call);
  const noPictures = holdsImages ? withoutImages(call, IMAGE_LEFT_OUT) : call;
  // The models that said they accept pictures are tried first for such a call, the others after them, with words.
  const tried = holdsImages ? [...models.filter((model) => model.images === true), ...models.filter((model) => model.images !== true)] : models;
  let last = refusal(502, "No model of this workspace could be reached");
  /** The soonest a model that refused for quota said it may be asked again. */
  let again: number | undefined;
  /** Whether every model asked was away: a call that was cut off or took too long says nothing of the model. */
  let away = true;
  for (const model of tried) {
    const key = model.key ? readSecret(gov, from?.id ?? attempt.workspace_id, secretName(model.key)) : undefined;
    if (model.key && key === undefined) {
      away = false;
      last = refusal(502, `The secret ${secretName(model.key)} of the model ${model.name} is not set`);
      continue;
    }
    const base = model.url.replace(/\/+$/u, "");
    const url = provider === "anthropic" ? `${base.replace(/\/v1$/u, "")}/v1/messages` : `${base}/chat/completions`;
    const headers: Record<string, string> = { "content-type": "application/json", accept: request.headers.get("accept") ?? "application/json" };
    if (provider === "anthropic") Object.assign(headers, { "anthropic-version": request.headers.get("anthropic-version") ?? "2023-06-01", ...(key ? { "x-api-key": key } : {}), ...(request.headers.get("anthropic-beta") ? { "anthropic-beta": request.headers.get("anthropic-beta") } : {}) });
    else if (key) headers["authorization"] = `Bearer ${key}`;
    const abort = AbortSignal.any([request.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
    let upstream: Response;
    const started = Date.now();
    if (!measured) { measured = true; gatewayStats.asked((performance.now() - received) / 1000); }
    try {
      upstream = await gov.fetch(url, { method: "POST", headers, body: JSON.stringify({ ...(model.images === true ? call : noPictures), model: model.model }), signal: abort, redirect: "error" });
    } catch (e) {
      log("warn", "gateway.upstream_unreachable", { attempt: attempt.id, model: model.name, ms: Date.now() - started, ...errorFields(e) });
      if (abort.aborted) away = false;
      last = refusal(502, `The model ${model.name} could not be reached`);
      continue;
    }
    // Out of quota, rate limited or down: the next model of the workspace is tried.
    if (upstream.status === 402 || upstream.status === 429 || upstream.status >= 500) {
      log("warn", "gateway.upstream_failed", { attempt: attempt.id, model: model.name, status: upstream.status, ms: Date.now() - started });
      if (upstream.status < 502 || upstream.status > 504) away = false;
      const after = upstream.headers.get("retry-after");
      const wait = retryAfterMs(after, gov.clock.nowMs());
      if (wait !== undefined && (upstream.status === 429 || upstream.status === 402)) again = Math.min(again ?? Number.POSITIVE_INFINITY, wait);
      last = new Response(await upstream.text(), { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", ...(after ? { "retry-after": after } : {}) } });
      continue;
    }
    // A model answered: what was noted of an earlier refusal no longer holds.
    gov.db.prepare("UPDATE attempts SET payload_json=json_remove(payload_json, '$.limited', '$.unreachable') WHERE id=? AND (json_type(payload_json, '$.limited') IS NOT NULL OR json_type(payload_json, '$.unreachable') IS NOT NULL)").run(attempt.id);
    return relay(gov, upstream, attempt.id, attempt.workspace_id, model);
  }
  // Every route refused: should the attempt fail for it, the retry waits at least this long.
  if (again !== undefined && gov.db.open) gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.limited', ?) WHERE id=?").run(gov.clock.nowMs() + again, attempt.id);
  if (gov.db.open) gov.db.prepare(away ? "UPDATE attempts SET payload_json=json_set(payload_json, '$.unreachable', json('true')) WHERE id=?" : "UPDATE attempts SET payload_json=json_remove(payload_json, '$.unreachable') WHERE id=?").run(attempt.id);
  return last;
}

/** Hands the model's answer on as it arrives, reading only its usage figures on the way. */
function relay(gov: Gov, upstream: Response, attemptId: string, workspaceId: string, model: ClearedModel): Response {
  const headers = new Headers();
  for (const name of ["content-type", "retry-after"]) if (upstream.headers.get(name)) headers.set(name, upstream.headers.get(name) as string);
  const streaming = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  const decoder = new TextDecoder();
  let used: AttemptUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0 };
  let costReported = false;
  let pending = "";
  const scan = (text: string, end: boolean): void => {
    pending += text;
    const frames = streaming ? pending.split("\n") : end ? [pending] : [];
    if (streaming) pending = end ? "" : (frames.pop() ?? "");
    for (const frame of frames) {
      const data = streaming ? (frame.startsWith("data:") && frame.includes("\"usage\"") ? frame.slice(5) : undefined) : frame;
      if (data === undefined) continue;
      try {
        const answer: unknown = JSON.parse(data);
        used = readUsage(answer, used);
        costReported ||= typeof usageOf(answer)?.["cost"] === "number";
      } catch { /* not JSON: it carries no figures */ }
    }
  };
  let recorded = false;
  const record = (): void => {
    if (recorded) return;
    recorded = true;
    gatewayStats.closed();
    scan(decoder.decode(), true);
    // A model server that says nothing of cost is priced here, per million tokens; a model with no prices costs nothing on record.
    if (!costReported) used = { ...used, microUsd: Math.round(used.inputTokens * (model.input_usd_per_mtok ?? 0) + used.outputTokens * (model.output_usd_per_mtok ?? 0)) };
    if (upstream.ok && gov.db.open) {
      meterUsage(gov.db, attemptId, model.name, used);
      markChanged(gov.db, workspaceId);
    }
  };
  const reader = upstream.body?.getReader();
  if (!reader) return new Response(null, { status: upstream.status, headers });
  gatewayStats.opened();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          record();
          return controller.close();
        }
        gatewayStats.relayed(chunk.value.byteLength);
        scan(decoder.decode(chunk.value, { stream: true }), false);
        controller.enqueue(chunk.value);
      } catch (e) {
        record();
        controller.error(e);
      }
    },
    cancel() {
      record();
      return reader.cancel().catch(() => undefined);
    },
  }), { status: upstream.status, headers });
}

export function registerGateway({ gov, app }: Governor): void {
  app.post("/model/v1/chat/completions", (c) => forward(gov, c, "openai-compatible"));
  app.post("/model/v1/messages", (c) => forward(gov, c, "anthropic"));
  app.post("/model/v1/commands/chat/completions", (c) => forward(gov, c, "openai-compatible", true));
  app.post("/model/v1/commands/messages", (c) => forward(gov, c, "anthropic", true));
}
