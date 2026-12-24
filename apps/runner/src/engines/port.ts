import type { Effect, JsonSchema, JsonValue, NativeLevel, ResumeCall } from "@brain/contracts";

/**
 * The engine port: what the runner asks of a model harness (pi, claude, an ACP agent, the fixture) for one attempt. It belongs to the
 * runner because nothing else implements or calls it. An adapter normalizes its vendor's types at this boundary; the runner turns what
 * the adapter reports into the attempt events of the protocol.
 */

/** A workspace or Brain-run tool as the engine offers it to the model. `name` is the tool's own name (`git.open-pr`); see `engineToolName` for what the model calls. */
export interface EngineTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly effect: Effect;
}

/** Where the model is: the Governor's gateway (OpenAI-compatible), the attempt's token for it, and the route name sent as the model name. */
/** The model an attempt calls, through the Governor's gateway. `contextTokens` is its window and `compactAt` the share of it at which an engine that keeps a conversation compacts it. */
export interface EngineModel { readonly baseUrl: string; readonly token: string; readonly name: string; readonly contextTokens?: number; readonly compactAt?: number }

export interface EngineLimits {
  readonly timeoutMs: number; readonly maxTokens: number; readonly maxMicroUsd: number; readonly maxTurns: number;
  /** The most one model reply may write, thinking included, when the attempt needs more than the engine's default: a check or judge on a reasoning model. */
  readonly maxOutputTokens?: number;
}

/** A picture the model is sent with the task: a file the engine reads (under the state directory, as the engine sees it), with no metadata of its camera or editor. */
export interface EngineImage { readonly name: string; readonly file: string; readonly mediaType: string }

export interface EngineSessionSpec {
  readonly attemptId: string;
  /** The agent's prompt. */
  readonly instructions: string;
  readonly task: string;
  readonly model: EngineModel;
  /** The level the engine's own tools are enabled at. The runner passes anything but `none` only to an engine that runs sandboxed, or to the fixture. */
  readonly native: NativeLevel;
  /** Environment variables of the commands the engine's own tools run, beside what the sandbox sets; none unless the agent has `model_in_commands`. */
  readonly commandEnv?: Readonly<Record<string, string>>;
  /** The working directory of the engine's own tools, as the engine sees it (`/work` in a sandbox). Absent when the attempt has no working copy the engine may see. */
  readonly workDir?: string;
  /** Where files the agent wants kept go, as the engine sees it (`/out` in a sandbox). */
  readonly outDir: string;
  /** A directory the engine may keep its own files in for this attempt (`/state` in a sandbox). */
  readonly stateDir: string;
  readonly tools: readonly EngineTool[];
  /** The pictures the model is sent with the task. Only for an engine with `images`, and only when the agent's model declares that it accepts them. */
  readonly images?: readonly EngineImage[];
  /** The agent's model declares that it accepts pictures: the engine's own `read` of a picture file shows it to the model. */
  readonly seesPictures?: boolean;
  readonly limits: EngineLimits;
  /** Only for an engine with `nativeResume`: reopen this session and go on in it. `task` is still the whole task, for a session that cannot be reopened. */
  readonly resume?: EngineResume;
}

export interface EngineResume {
  /** The saved session, as the engine sees it. The engine goes on writing this file. */
  readonly sessionFile: string;
  /** The workspace-tool calls on record, to answer those the session left unanswered. */
  readonly calls: readonly ResumeCall[];
  /** What the reopened session is told: that it was interrupted and what has happened since. */
  readonly note: string;
  /**
   * What this attempt had used by the save point it is offered again with: its totals count on from that. Absent for another attempt, which
   * starts from nothing. Whatever else the session holds is not this attempt's use.
   */
  readonly used?: EngineUsage;
  /** The conversation outgrew the model's window: it is compacted before the session goes on. */
  readonly compact?: boolean;
}

/** What an engine can do beyond a session. */
export interface EngineCapabilities {
  /** It reports its session file (the `session` event) and reopens one given as `resume`. */
  readonly nativeResume: boolean;
  /** It ends a session at its next turn boundary when asked (`yield`). */
  readonly yields: boolean;
  /** It takes words while a session runs (`steer`), before the model is next called. */
  readonly steers: boolean;
  /** It sends pictures given in the session's `images` to the model as pictures (an ACP agent only when it says at `initialize` that it takes them). */
  readonly images: boolean;
}

/** What a session has used so far: totals, never deltas. `turns` counts the model's replies. */
export interface EngineUsage { readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number; readonly microUsd: number; readonly turns: number }

/** `yielded`: it was asked to end at a turn boundary and did, with its work unfinished. */
export type StopReason = "completed" | "yielded" | "cancelled" | "limit" | "timeout" | "error";

export type EngineEvent =
  /** `assistant` text is the answer; `diagnostic` is narration between tool calls and notes of the adapter. */
  | { readonly kind: "text"; readonly channel: "assistant" | "diagnostic"; readonly text: string }
  /** The engine ran one of its own tools. */
  | { readonly kind: "native.call"; readonly callId: string; readonly name: string; readonly input: JsonValue }
  | { readonly kind: "native.result"; readonly callId: string; readonly ok: boolean; readonly output: string }
  /**
   * The message the model is writing, whole as far as it has got, again each time it grows; an empty text says it ended. Only an engine that
   * streams the model's words says it: the others never do, and their messages appear whole in a `text` event when they end. Nothing of it is
   * recorded: the message is, in the `text` event that follows.
   */
  | { readonly kind: "draft"; readonly text: string }
  /** The model called a workspace or Brain-run tool: the runner carries it out and answers with `toolResult`. `engineCallId` is the id the session holds the call under. */
  | { readonly kind: "tool.request"; readonly callId: string; readonly tool: string; readonly input: JsonValue; readonly engineCallId?: string }
  /** The session took the words given to it with `steer` under this number. */
  | { readonly kind: "heard"; readonly id: number }
  /** The file the session is kept in, relative to the state directory; again, with `compacted`, each time the conversation was compacted. */
  | { readonly kind: "session"; readonly file: string; readonly compacted?: boolean }
  | ({ readonly kind: "usage" } & EngineUsage)
  /** The last event of a session. `detail` says why for anything but `completed`. */
  | { readonly kind: "stopped"; readonly reason: StopReason; readonly detail?: string };

/** `why`: what keeps an engine that is not ready from starting, where it is known. */
export interface EngineProbe { readonly id: string; readonly version?: string; readonly ready: boolean; readonly why?: string; /** For an engine that asks its agent: whether the agent takes pictures in a prompt. */ readonly images?: boolean }

/** One adapter serves one session at a time; `start` may be called again once a session has stopped (the corrective session of an attempt). */
export interface EngineAdapter {
  readonly id: string;
  readonly capabilities: EngineCapabilities;
  /** Whether the engine can start here: its library or binary is present (a library is not loaded to find out). The model is not asked; it is reached per attempt through the gateway. */
  probe(): Promise<EngineProbe>;
  start(spec: EngineSessionSpec, signal: AbortSignal): Promise<void>;
  /** The events of the session started last, ending after `stopped`. */
  events(signal: AbortSignal): AsyncIterable<EngineEvent>;
  /** The text the model is shown for the tool request `callId`. */
  toolResult(callId: string, text: string): Promise<void>;
  /**
   * Asks the session to end before the model is next called, with the stopped reason `yielded`. One that is writing its answer finishes it.
   * Nothing for an engine without `yields`.
   */
  yield(): Promise<void>;
  /**
   * Gives the running session words to take before the model is next called; it says `heard` with the number once it has. A session about to
   * end goes on to take them. Nothing for an engine without `steers`.
   */
  steer(id: number, text: string): Promise<void>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}

/** The native tool names of an engine at each level, in the engine's own spelling. */
export type NativeToolNames = Readonly<Record<NativeLevel, readonly string[]>>;
