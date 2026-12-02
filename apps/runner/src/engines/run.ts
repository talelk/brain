import { type AttemptEventBody, type AttemptFailure, type AttemptUsage, type FailureCause, type JsonValue, MODEL_DEFAULTS, type YieldReason } from "@brain/contracts";
import { failureKind, quotaRetryAfterMs } from "./failure-detail";
import { decodeModelJson, wholeJsonObject } from "./json-reply";
import { LIBRARY_FAILURE } from "./library";
import { overAllowanceReason } from "./limits";
import { repeatedNote, Repeats, warns } from "./repeats";
import type { EngineAdapter, EngineSessionSpec } from "./port";
import { SANDBOX_REFUSAL } from "./sandboxed";
import type { Yields } from "./yields";
import { directionText, type Steering } from "./steering";

/** Why the runner aborted an attempt or ended its session; carried as the reason of the abort signal. `yield`: the session was ended on purpose, which aborts no attempt. */
export type AbortCause = "stopped" | "lease" | "timeout" | "yield";
const abortCause = (signal: AbortSignal): AbortCause | undefined => (signal.aborted ? (["stopped", "lease", "timeout", "yield"] as const).find((cause) => cause === signal.reason) ?? "stopped" : undefined);
/** The share of its time after which a slice is asked to end at its next turn boundary. */
const SLICE_ASKED_AT = 0.9;

export interface SessionRequest {
  readonly engine: EngineAdapter;
  readonly spec: EngineSessionSpec;
  /** Carries out a workspace or Brain-run tool call and returns the text the model is shown. */
  readonly executeTool: (tool: string, input: JsonValue, signal: AbortSignal, engineCallId?: string) => Promise<string>;
  /** The session named its file, or compacted its conversation. */
  readonly onSession?: (file: string, compacted: boolean) => void;
  /** A turn ended: what the attempt has used by now. */
  readonly onTurn?: (usage: AttemptUsage & { readonly turns: number }) => void;
  readonly emit: (event: AttemptEventBody) => void;
  /** The message the model is writing, as far as it has got (an engine that streams): shown while it is written, never recorded. */
  readonly draft?: (text: string) => void;
  /** The attempt's abort signal; its reason is an `AbortCause`. */
  readonly signal: AbortSignal;
  /** What earlier sessions of this attempt used: usage is reported as the attempt's total. */
  readonly usedBefore?: AttemptUsage & { readonly turns: number };
  /** How the session is asked to end before its work does. */
  readonly yields?: Yields;
  /** The directions given while it runs, for an engine that takes words. */
  readonly steering?: Steering;
  /** Takes the save point of a session ended where it is: before it is cancelled, so that nothing the cancelling writes is saved. */
  readonly seal?: () => Promise<void>;
  /**
   * The session's time is one slice of the work: near its end it is asked to yield, and at its end it yields where it is when the work moved
   * on (`progressed`). Without it, or with no progress, the end of its time fails it.
   */
  readonly slice?: { readonly progressed: () => Promise<boolean> };
  /** True when the session left the task waiting (a question, sub-tasks): what it wrote last is not the task's answer. */
  readonly unfinished?: () => boolean;
  /** The calls of the attempt that repeat themselves; one count for all its sessions. */
  readonly repeats?: Repeats;
}

export interface SessionResult {
  readonly ok: boolean;
  /** The agent's answer: what it wrote as its final message. */
  readonly text: string;
  readonly usage: AttemptUsage & { readonly turns: number };
  readonly failure?: AttemptFailure;
  readonly output?: JsonValue;
  /** The session ended on purpose before its work did. */
  readonly yielded?: YieldReason;
}

const NO_USE = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 };
/** The Governor shows a failure's detail to a person; the runner never sends more than this of an engine's message. */
const DETAIL_CHARS = 500;

function failed(reason: AttemptFailure["reason"], detail: string, infrastructure = false, cause?: FailureCause): AttemptFailure {
  return { reason, detail: detail.replace(/\s+/gu, " ").trim().slice(0, DETAIL_CHARS), infrastructure, ...(cause ? { cause } : {}) };
}

/** What an engine's own failure is for the task: a model that refused or did not answer is not the task's doing, so the attempt may be retried as it is. */
export function engineFailure(detail: string, turnTokens = Number.POSITIVE_INFINITY, window: number = MODEL_DEFAULTS.context_tokens): AttemptFailure {
  if (detail.includes(SANDBOX_REFUSAL) || detail.includes(LIBRARY_FAILURE)) return failed("runner", detail, true, "setup");
  const kind = failureKind(detail);
  if (kind === "overflow") {
    // A model that says its window overflowed when no turn of the conversation came near it is wrong about it: the endpoint's fault, tried again, not the task's.
    if (turnTokens < window / 2) return failed("engine", `${detail} (the conversation's largest turn was ${turnTokens} tokens, far under the window of ${window}; tried again as a fault of the endpoint)`, true, "endpoint");
    return failed("engine", detail, false, "overflow");
  }
  if (kind === "model-refused") {
    const wait = quotaRetryAfterMs(detail);
    return { ...failed("model-refused", detail, true, "rate-limit"), ...(wait === undefined ? {} : { retryAfterMs: wait }) };
  }
  // A model that spent its whole output allowance thinking is a flake of the model, not a fault of the task: the attempt is tried again.
  const flake = kind === "endpoint" || detail.includes("whole output limit");
  return failed("engine", detail, flake, flake ? "endpoint" : undefined);
}

/** One engine session from start to its terminal event, with the agent's limits and the attempt's time limit enforced. */
async function runSession(request: SessionRequest): Promise<SessionResult> {
  const { engine, spec, emit } = request;
  const before = request.usedBefore ?? NO_USE;
  let usage = before;
  let text = "";
  let failure: AttemptFailure | undefined;
  let stopped: { reason: string; detail?: string } | undefined;
  /** The most input one turn used so far: how big the conversation really was, whatever an error says of it. */
  let turnTokens = 0;
  let totalSeen = 0;
  const window = spec.model.contextTokens ?? MODEL_DEFAULTS.context_tokens;
  const session = new AbortController();
  const onAbort = (): void => session.abort(request.signal.reason);
  if (request.signal.aborted) onAbort(); else request.signal.addEventListener("abort", onAbort, { once: true });
  const { yields, slice } = request;
  /** The session is ended where it is, once its save point is taken. */
  const end = async (): Promise<void> => {
    await request.seal?.().catch(() => undefined);
    session.abort("yield" satisfies AbortCause);
  };
  const asked = (): void => { if (engine.capabilities.yields && !yields!.atOnce) void engine.yield().catch(() => undefined); };
  const forced = (): void => void end();
  const askAt = slice && yields ? setTimeout(() => yields.ask("slice"), spec.limits.timeoutMs * SLICE_ASKED_AT) : undefined;
  const timer = setTimeout(() => {
    void (async () => {
      if (yields && slice && await slice.progressed().catch(() => false)) yields.force("slice");
      else session.abort("timeout" satisfies AbortCause);
    })();
  }, spec.limits.timeoutMs);
  /** A session that is still working past the agent's limits is stopped; one whose answer is being written is not. */
  const overLimit = (): boolean => {
    const over = overAllowanceReason({ tokens: usage.inputTokens + usage.outputTokens + usage.cachedInputTokens, microUsd: usage.microUsd, turns: usage.turns }, spec.limits);
    if (over && !failure) { failure = failed("limit", over); void engine.cancel().catch(() => undefined); }
    return over !== undefined;
  };
  const repeats = request.repeats ?? new Repeats();
  /** The engine's own calls that have no result yet. */
  const open = new Map<string, { name: string; input: JsonValue }>();
  /** Counts a call that was answered, and ends a session that goes round in circles. */
  const answered = (tool: string, input: JsonValue, answer: string): number => {
    const count = repeats.note(tool, input, answer);
    if (repeats.stalled && !failure) { failure = failed("stalled", repeats.stalled, false, "stalled"); void engine.cancel().catch(() => undefined); }
    return count;
  };
  try {
    await engine.start(spec, session.signal);
    request.steering?.attach((direction) => void engine.steer(direction.id, directionText(direction)).catch(() => undefined));
    yields?.asked.addEventListener("abort", asked, { once: true });
    if (yields?.asked.aborted) asked();
    yields?.forced.addEventListener("abort", forced, { once: true });
    // Forced while the session was starting.
    if (yields?.forced.aborted) forced();
    for await (const event of engine.events(session.signal)) {
      switch (event.kind) {
        case "text": if (event.channel === "assistant") text += event.text; emit(event); break;
        case "draft": request.draft?.(event.text); break;
        case "native.call": emit(event); open.set(event.callId, event); overLimit(); break;
        case "native.result": {
          emit(event);
          const call = open.get(event.callId);
          // What an engine's own tool answers cannot be added to: the record says that it repeats, and the limit still holds.
          if (call && !failure) { const count = answered(call.name, call.input, event.output); if (warns(count)) emit({ kind: "text", channel: "diagnostic", text: `${call.name}:${repeatedNote(count)}` }); }
          break;
        }
        case "tool.request": {
          let answer = overLimit() || failure ? JSON.stringify({ refused: true, error: "This attempt's allowance is used up." }) : await request.executeTool(event.tool, event.input, session.signal, event.engineCallId);
          if (!failure) { const count = answered(event.tool, event.input, answer); if (warns(count)) answer += repeatedNote(count); }
          // A session that now waits for a person ends here: the call's answer is not sent, and the work that goes on is given it.
          if (yields?.atOnce) { await request.seal?.(); stopped = { reason: "yielded" }; }
          else await engine.toolResult(event.callId, answer);
          break;
        }
        case "session": request.onSession?.(event.file, event.compacted === true); break;
        case "heard": request.steering?.took(event.id); emit({ kind: "text", channel: "diagnostic", text: "A direction given while it works was taken." }); break;
        case "usage":
          turnTokens = Math.max(turnTokens, event.inputTokens - totalSeen);
          totalSeen = event.inputTokens;
          usage = { inputTokens: before.inputTokens + event.inputTokens, outputTokens: before.outputTokens + event.outputTokens, cachedInputTokens: before.cachedInputTokens + event.cachedInputTokens, microUsd: before.microUsd + event.microUsd, turns: before.turns + event.turns };
          emit({ kind: "usage", inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens, microUsd: usage.microUsd });
          request.onTurn?.(usage);
          break;
        case "stopped": stopped = event; break;
      }
      if (stopped) break;
    }
  } catch (error) {
    failure ??= engineFailure(error instanceof Error ? error.message : "the engine failed", turnTokens, window);
  } finally {
    request.steering?.detach();
    clearTimeout(timer);
    clearTimeout(askAt);
    yields?.asked.removeEventListener("abort", asked);
    yields?.forced.removeEventListener("abort", forced);
    request.signal.removeEventListener("abort", onAbort);
    await Promise.race([engine.dispose().catch(() => undefined), new Promise((resolve) => { setTimeout(resolve, 2000).unref(); })]);
  }
  const cause = abortCause(session.signal);
  // What a session that was ended on purpose reports of its own end is no failure; a limit that stopped it stands.
  if (yields?.reason && (cause === "yield" || (cause === undefined && stopped?.reason === "yielded")) && !failure) return { ok: true, text, usage, yielded: yields.reason };
  if (cause === "timeout") failure = failed("timeout", `the attempt ran longer than ${Math.round(spec.limits.timeoutMs / 1000)} seconds and was stopped`);
  else if (cause === "lease") failure = failed("runner", "the lease on the attempt was lost", true, "runner-lost");
  else if (cause === "stopped") failure = failed("stopped", "the attempt was stopped");
  else if (!failure) {
    if (!stopped) failure = failed("engine", "the engine's event stream ended without a result");
    else if (stopped.reason === "limit") failure = failed("limit", stopped.detail ?? "the agent's limits were reached");
    else if (stopped.reason === "timeout") failure = failed("timeout", stopped.detail ?? "the engine timed out");
    else if (stopped.reason !== "completed") failure = engineFailure(stopped.detail ?? `the engine ended with ${stopped.reason}`, turnTokens, window);
    else if (!text.trim()) failure = failed("engine", "the agent finished without writing an answer");
  }
  return { ok: failure === undefined, text, usage, ...(failure ? { failure } : {}) };
}

/** The JSON a kind's final answer must be: how to say it to the agent, and what is wrong with a decoded value (nothing when it is right). */
export interface AnswerFormat {
  readonly shape: string;
  readonly problems: (value: JsonValue) => readonly string[];
  /** A reply that starts "BLOCKED:" stands as it is: the agent says it cannot do the task, and the Governor reads that. */
  readonly blocked?: boolean;
}

const CORRECTION_CHARS = 30_000;
/** The first line of a corrective session's task; the fixture engine reads it to know it is asked for a correction. */
export const CORRECTION_HEADER = "[correction of the final answer]";
function correctiveTask(previous: string, format: AnswerFormat, problems: readonly string[]): string {
  const listed = problems.slice(0, 8).map((problem) => `- ${problem.slice(0, 300)}`).join("\n");
  return `${CORRECTION_HEADER}\nYour previous reply could not be used: the final answer of this task must be one JSON object of this form and nothing else:\n${format.shape}\n\nWhat is wrong with it:\n${listed}\n\nReply again with only the complete corrected JSON object: the same content, valid JSON, every double quote and backslash inside a string escaped, no text, code fence or comment around it.\n\nYour previous reply:\n${previous.trim().slice(0, CORRECTION_CHARS)}`;
}

function problemsOf(text: string, format: AnswerFormat): { value?: JsonValue; problems: readonly string[] } {
  const decoded = decodeModelJson(text);
  if (!decoded || decoded.value === null || typeof decoded.value !== "object" || Array.isArray(decoded.value)) return { problems: ["the reply is not a JSON object"] };
  return { value: decoded.value, problems: format.problems(decoded.value) };
}

/**
 * Runs the engine for an attempt. Without a format the answer is the result as written, and it is also the structured output when the
 * whole of it is a JSON object. With a format (plan, check, judge, a step with outputs) the answer must be that JSON: a reply that is not gets one corrective
 * session, which sees its own reply and what is wrong with it and has no tools; if that does not produce it either, the attempt fails
 * and says so. Both sessions count: usage is the attempt's total.
 */
export async function runEngine(request: SessionRequest, format?: AnswerFormat): Promise<SessionResult> {
  const first = await runSession({ ...request, repeats: request.repeats ?? new Repeats() });
  if (!first.ok || first.yielded || request.unfinished?.()) return first;
  if (!format) { const output = wholeJsonObject(first.text); return output === undefined ? first : { ...first, output }; }
  if (format.blocked && first.text.trimStart().startsWith("BLOCKED:")) return first;
  const judged = problemsOf(first.text, format);
  if (judged.problems.length === 0) return { ...first, output: judged.value! };
  // A reply that is not the required JSON is a flake of the model, not a fault of the task: the Governor tries again, three times in all, then a person looks.
  const wrong = (problems: readonly string[]): AttemptFailure => failed("engine", `the agent's final answer is not the required JSON (${format.shape}): ${problems.join("; ")}`, true, "bad-answer");
  // The correction is part of the same allowance: with little of it left the first reply stands and the attempt fails on it.
  const used = first.usage.inputTokens + first.usage.outputTokens + first.usage.cachedInputTokens;
  const allowance = request.spec.limits.maxTokens;
  if (request.signal.aborted || (allowance > 0 && used > allowance * 0.8)) return { ...first, ok: false, failure: wrong(judged.problems) };
  // The correction is a session of its own, never resumed and never the one saved.
  const { resume: _resume, ...spec } = request.spec;
  const { onSession: _onSession, slice: _slice, steering: _steering, ...rest } = request;
  const second = await runSession({
    ...rest, usedBefore: first.usage,
    spec: { ...spec, task: correctiveTask(first.text, format, judged.problems), tools: [], native: "none" },
  });
  if (second.yielded) return second;
  if (!second.ok) return second.failure?.reason === "engine" ? { ...second, text: first.text, failure: wrong(judged.problems) } : { ...second, text: first.text };
  const corrected = problemsOf(second.text, format);
  if (corrected.problems.length > 0) return { ...second, ok: false, text: first.text, failure: wrong(corrected.problems) };
  return { ...second, output: corrected.value! };
}
