import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { MAX_REPLY_TOKENS, MODEL_DEFAULTS, type JsonValue, type ResumeCall } from "@brain/contracts";
import { EngineEventStream } from "./event-stream";
import { engineFailureDetail, QUOTA_TEXT } from "./failure-detail";
import { decodeModelJson, holdsCompleteObject } from "./json-reply";
import { finalTurnNotice, overAllowanceReason, wrapUpReason } from "./limits";
import { loadLibrary, probeLibrary } from "./library";
import type { EngineAdapter, EngineEvent, EngineResume, EngineSessionSpec, EngineUsage, NativeToolNames } from "./port";
import { answerFor, boundedFileText, boundedToolText, engineToolDescription, ToolRequests } from "./tool-calls";

const PACKAGE = "@earendil-works/pi-coding-agent";

/** Pi's own tools at each level: reading and searching, then editing and the shell. */
const PI_NATIVE: NativeToolNames = { none: [], read: ["read", "grep", "find", "ls"], all: ["read", "grep", "find", "ls", "edit", "write", "bash"] };

/** The offer names a route, not a model, so the window is not known here; this is what compaction assumes. */
const PROVIDER = "brain";

type PiSession = {
  dispose: () => void; abort: () => Promise<void>; abortRetry: () => void; compact: () => Promise<unknown>; prompt: (text: string, options?: { images?: Array<{ type: "image"; data: string; mimeType: string }> }) => Promise<void>; steer: (text: string) => Promise<unknown>;
  messages: readonly unknown[]; getContextUsage: () => { tokens: number | null } | undefined;
  getSessionStats: () => { assistantMessages: number; tokens: { input: number; output: number; cacheRead: number; total: number }; cost: number };
  subscribe: (listener: (event: SessionEvent) => void) => void;
  agent: { onPayload?: (payload: unknown, model: unknown) => Promise<unknown> | unknown; prepareNextTurnWithContext?: (turn: unknown, signal?: AbortSignal) => Promise<unknown> | unknown };
};

type SessionEvent = {
  type: string; errorMessage?: string; toolCallId?: string; toolName?: string; args?: unknown; isError?: boolean; aborted?: boolean;
  /** What a tool answered, or what a compaction made: a compaction that failed has none. */
  result?: { content?: Array<{ type: string; text?: string }> } | string;
  message?: { role?: string; stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> };
};

/** The text of a native tool's result, as the vendor session reports it. */
function resultText(result: SessionEvent["result"]): string {
  if (typeof result === "string") return result;
  return (result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
}

/**
 * Pi (the pi coding agent SDK). The model is the Governor's gateway, as an OpenAI-compatible provider written to this attempt's own
 * models file. Pi's own tools are enabled at the agent's native level and work in the working copy; workspace tools are custom tools
 * whose calls go to the runner.
 */
const windowOf = (spec: EngineSessionSpec): number => spec.model.contextTokens ?? MODEL_DEFAULTS.context_tokens;
/** The share of the window at which a conversation is compacted. */
const compactAtOf = (spec: EngineSessionSpec): number => spec.model.compactAt ?? MODEL_DEFAULTS.compact_at;

/** Sets variables of this process and returns what puts the earlier values back. */
function withEnv(added: Readonly<Record<string, string>>): () => void {
  const before = Object.keys(added).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, added);
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** What the model is sent of a tool's answer is bounded like the answers of workspace tools: Pi's own tools may return far more than a conversation can carry again with every turn. */
function boundToolMessages(payload: unknown): unknown {
  const messages = (payload as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return payload;
  /** The first line each `read` of a file asked for, by the call's id. */
  const reads = new Map<string, number>();
  for (const message of messages as Array<{ role?: string; content?: unknown; tool_call_id?: string; tool_calls?: ReadonlyArray<{ id: string; function?: { name?: string; arguments?: string } }> }>) {
    for (const { id, function: call } of message.tool_calls ?? []) {
      const offset = call?.name === "read" ? (decodeModelJson(call.arguments ?? "")?.value as { offset?: unknown } | undefined)?.offset : undefined;
      if (call?.name === "read") reads.set(id, typeof offset === "number" && offset > 0 ? Math.floor(offset) : 1);
    }
    if (message.role !== "tool" || typeof message.content !== "string") continue;
    const from = reads.get(message.tool_call_id ?? "");
    message.content = from === undefined ? boundedToolText(message.content) : boundedFileText(message.content, from);
  }
  return payload;
}

/** The part of Pi's session manager a reopened session needs. */
interface PiSessionFile {
  buildSessionContext(): { messages: unknown[] };
  getBranch(): Array<{ type: string; message?: { role?: string; stopReason?: string; toolCallId?: string; content?: unknown } }>;
  appendMessage(message: unknown): string;
  getSessionFile(): string | undefined;
}

/**
 * Answers every tool call the saved conversation left without a result, from what is on record: Pi would otherwise tell the model that
 * there was no result, and the model would make the call again. Calls of a reply that ended in an error or was cut off are not sent to the
 * model at all, so they are not answered.
 */
function answerOpenCalls(session: PiSessionFile, calls: readonly ResumeCall[]): void {
  const open = new Map<string, string>();
  for (const { type, message } of session.getBranch()) {
    if (type !== "message" || !message) continue;
    if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" && Array.isArray(message.content)) {
      for (const part of message.content as Array<{ type?: string; id?: string; name?: string }>) if (part.type === "toolCall" && part.id) open.set(part.id, part.name ?? "");
    } else if (message.role === "toolResult" && message.toolCallId) open.delete(message.toolCallId);
  }
  for (const [id, name] of open) {
    const answer = answerFor(calls, id, PI_NATIVE.all.includes(name));
    session.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: answer.text }], isError: !answer.ok, timestamp: Date.now() });
  }
}

export class PiEngine implements EngineAdapter {
  readonly id = "pi";
  readonly capabilities = { nativeResume: true, yields: true, steers: true, images: true };
  /** Words given while the session runs that it has not taken yet, by their text, and the ones that wait for it to open. */
  private readonly steered = new Map<string, number>();
  private listening = false;
  /** Asked to end before the model is next called, and whether it did. */
  private yielding = false;
  private yielded = false;
  /** The empty replies Pi writes where a session was ended to yield: the model was not asked, so they are no turns. */
  private unasked = 0;
  /** Whether the session that is open is a reopened one, which is told what happened rather than given its task again. */
  private reopened = false;
  /** What a resumed session counts that is not this attempt's use; less than nothing where a new session goes on from what the attempt had used. */
  private base = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0, total: 0 };
  private session: PiSession | null = null;
  private stream = new EngineEventStream();
  private requests: ToolRequests | undefined;
  private output = "";
  private failure: { reason: "limit" | "error"; detail: string } | undefined;
  private tokensAtLastCheck = 0;
  private toolsEnded = false;
  private keepAnswer = false;
  /** Takes back what a session added to this process's environment, which Pi's shell tool passes on to its commands. */
  private restoreEnv: (() => void) | undefined;

  async probe() { return probeLibrary(this.id, PACKAGE); }

  private push(event: EngineEvent): void { this.stream.push(event); }

  /**
   * Makes room in a reopened conversation for the note it is about to be given. Before a session's first request Pi looks only at the size its
   * last reply gave, not at what came after it nor at the note, so one that would pass its share of the window with them is compacted here, as
   * is one that outgrew the window. One that cannot be compacted goes on as it is while it fits, and else gives way to a new session from the record.
   */
  private async makeRoom(spec: EngineSessionSpec, { compact = false, note, used }: EngineResume, signal: AbortSignal): Promise<void> {
    const holds = await this.holdsWith(note);
    if (!compact && holds <= windowOf(spec) * compactAtOf(spec)) return;
    try {
      await this.session!.compact();
    } catch (error) {
      signal.throwIfAborted();
      if (!compact && holds <= windowOf(spec)) return;
      this.push({ kind: "text", channel: "diagnostic", text: `The saved session could not be compacted (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}): a new one starts from the record.` });
      this.session!.dispose();
      const { resume: _resume, ...anew } = spec;
      this.reopened = false;
      this.session = await this.openSession(anew);
      // The new session counts on from what the attempt had used.
      this.countFrom(used);
    }
  }

  /** How many tokens the open conversation holds with `note` added. Pi knows no size after a compaction until the model replies again: its messages are then measured one by one. */
  private async holdsWith(note: string): Promise<number> {
    const { estimateTokens } = await loadLibrary<typeof import("@earendil-works/pi-coding-agent")>(PACKAGE);
    const sizeOf = (message: unknown): number => estimateTokens(message as Parameters<typeof estimateTokens>[0]);
    const held = this.session!.getContextUsage()?.tokens ?? this.session!.messages.reduce<number>((sum, message) => sum + sizeOf(message), 0);
    return held + sizeOf({ role: "user", content: note });
  }

  /** The saved conversation with its open calls answered, or undefined, said in the events, when Pi cannot go on from it. */
  private reopen(spec: EngineSessionSpec, open: () => PiSessionFile): PiSessionFile | undefined {
    try {
      const session = open();
      // A compacted conversation may hold its task only in the summary, which Pi keeps under a role of its own.
      if (!(session.buildSessionContext().messages as Array<{ role?: string }>).some((message) => message.role === "user" || message.role === "compactionSummary")) throw new Error("it holds no conversation");
      answerOpenCalls(session, spec.resume?.calls ?? []);
      return session;
    } catch (error) {
      this.push({ kind: "text", channel: "diagnostic", text: `The saved session could not be reopened (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}): a new one starts from the record.` });
      return undefined;
    }
  }

  private async openSession(spec: EngineSessionSpec): Promise<PiSession> {
    const agentDir = join(spec.stateDir, "pi");
    const sessionsDir = join(agentDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const cwd = spec.workDir ?? spec.stateDir;
    // The attempt's own models file, named explicitly: the gateway address and this attempt's token, never another attempt's.
    const modelsFile = join(agentDir, "models.json");
    writeFileSync(modelsFile, JSON.stringify({
      providers: {
        [PROVIDER]: {
          name: "Brain model gateway", baseUrl: spec.model.baseUrl, api: "openai-completions", apiKey: spec.model.token,
          models: [{
            id: spec.model.name, name: spec.model.name, reasoning: true, input: spec.seesPictures || (spec.images && spec.images.length > 0) ? ["text", "image"] : ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: windowOf(spec), maxTokens: spec.limits.maxOutputTokens ?? (spec.limits.maxTokens > 0 ? Math.min(spec.limits.maxTokens, MAX_REPLY_TOKENS, Math.max(8192, spec.limits.maxTokens - 4096)) : MAX_REPLY_TOKENS),
          }],
        },
      },
    }, null, 2), { mode: 0o600 });
    const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await loadLibrary<typeof import("@earendil-works/pi-coding-agent")>(PACKAGE);
    // A provider's Retry-After is read, not slept on: the wait is the Governor's to schedule. A failure that named no delay gets one quick retry.
    const settings = SettingsManager.create(cwd, agentDir);
    // Pi compacts the conversation when it passes `window - reserveTokens`: the share of the window left free is room for the next tool result and reply.
    const window = windowOf(spec);
    settings.applyOverrides({ retry: { provider: { maxRetries: 1, maxRetryDelayMs: 1 } }, compaction: { enabled: true, reserveTokens: Math.round(window * (1 - compactAtOf(spec))), keepRecentTokens: Math.min(20_000, Math.round(window * 0.1)) } });
    const runtime = await ModelRuntime.create({ modelsPath: modelsFile, authPath: join(agentDir, "auth.json") });
    const model = runtime.getModel(PROVIDER as never, spec.model.name as never);
    if (!model) {
      if (spec.model.name === "") throw new Error("This workspace has no model to call: connect one under Settings, General, or define one in the admin workspace");
      // Pi drops a provider whose models file it cannot read or validate; its own error says why, and the ids it did load show a name mismatch.
      const known = runtime.getModels(PROVIDER).map((entry) => entry.id).join(", ") || "none";
      throw new Error(`Pi did not find the gateway model "${spec.model.name}" in its models file (models loaded: ${known}; Pi says: ${runtime.getError() ?? "no error"})`);
    }
    const requests = new ToolRequests(spec.tools, (event) => this.push(event), { ...(spec.limits.maxTurns > 0 ? { maxCalls: spec.limits.maxTurns } : {}), refuse: () => this.allowanceStop(spec) });
    this.requests = requests;
    const customTools = requests.entries().map(([name, tool]) => ({
      name, label: tool.name, description: engineToolDescription(tool), parameters: tool.inputSchema,
      execute: async (toolCallId: string, params: unknown) => {
        // A call may end the session (it waits for a person): the reply that made it is reported first.
        this.reportUsage();
        return { content: [{ type: "text", text: await requests.execute(name, params as JsonValue, toolCallId) }] };
      },
    }));
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: spec.instructions });
    await resourceLoader.reload();
    // The allowlist is the whole tool set: Pi's own tools at the agent's level and the workspace tools, nothing else.
    const enabled = [...PI_NATIVE[spec.native], ...requests.names()];
    const resume = spec.resume;
    // The saved session names the folders of the run that wrote it: this run's are given.
    const saved = resume ? this.reopen(spec, () => SessionManager.open(resume.sessionFile, sessionsDir, cwd) as unknown as PiSessionFile) : undefined;
    this.reopened = saved !== undefined;
    const sessionManager = saved ?? (SessionManager.create(cwd, sessionsDir) as unknown as PiSessionFile);
    const { session } = await createAgentSession({
      model, thinkingLevel: "low", modelRuntime: runtime, cwd, agentDir, sessionManager, settingsManager: settings, resourceLoader,
      ...(enabled.length > 0 ? { tools: enabled } : { noTools: "all" }), ...(customTools.length > 0 ? { customTools } : {}),
    } as never);
    const opened = session as unknown as PiSession;
    this.guardRequests(opened);
    this.guardTurnBoundary(opened, spec);
    const file = sessionManager.getSessionFile();
    const named = file ? relative(spec.stateDir, file) : undefined;
    if (named) this.push({ kind: "session", file: named });
    opened.subscribe((event) => {
      if (event.type === "compaction_end" && event.result !== undefined && named) this.push({ kind: "session", file: named, compacted: true });
      this.observe(event, spec);
    });
    return opened;
  }

  /** What the model said, how each of its messages ended and what Pi's own tools did, as the vendor session reports it. */
  private observe(event: SessionEvent, spec: EngineSessionSpec): void {
    // A quota or rate limit is not retried in place: the Governor waits for the reset.
    if (event.type === "auto_retry_start" && QUOTA_TEXT.test(event.errorMessage ?? "")) queueMicrotask(() => this.session?.abortRetry());
    const native = event.toolName !== undefined && PI_NATIVE[spec.native].includes(event.toolName);
    if (event.type === "tool_execution_start" && native) this.push({ kind: "native.call", callId: event.toolCallId ?? "", name: event.toolName!, input: (event.args ?? {}) as JsonValue });
    if (event.type === "tool_execution_end" && native) this.push({ kind: "native.result", callId: event.toolCallId ?? "", ok: event.isError !== true, output: boundedToolText(resultText(event.result)) });
    // The words the model has written of the reply it is writing, as far as it has got: shown while they are written, recorded when the message ends.
    if (event.type === "message_update" && event.message?.role === "assistant" && !this.yielded) this.push({ kind: "draft", text: (event.message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("") });
    if (event.type === "message_end" && event.message?.role === "user") this.took(event.message.content);
    if (event.type !== "message_end" || event.message?.role !== "assistant") return;
    if (this.yielded) { this.unasked += 1; return; }
    const message = event.message;
    // The first cause stands: an attempt stopped for its allowance ends with an "aborted" message that must not hide that reason.
    if (!this.keepAnswer && (message.stopReason === "error" || message.stopReason === "aborted")) this.failure ??= { reason: "error", detail: message.errorMessage ?? `Pi stopped: ${message.stopReason}` };
    // The answer is the last message the model wrote: what it said while it was still calling tools is narration.
    const text = (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    const narration = (message.content ?? []).some((part) => part.type === "toolCall");
    // A reply cut in the middle is no answer, and Pi asks again: it is kept in the record as what was said on the way, never as the result.
    if (!this.keepAnswer && (message.stopReason === "error" || message.stopReason === "aborted")) {
      if (text) this.push({ kind: "text", channel: "diagnostic", text });
      return;
    }
    // A whole reply after one that was cut: what was wrong is over. Left standing it would switch the limits off and fail a finished answer.
    if (this.failure?.reason === "error") this.failure = undefined;
    this.output = text;
    if (text) this.push({ kind: "text", channel: narration ? "diagnostic" : "assistant", text });
    // A reasoning model can spend its whole output allowance thinking and never write the answer; say so instead of "no output".
    if (message.stopReason === "length" && !this.output.trim()) this.failure = { reason: "error", detail: "the model used its whole output limit before writing an answer" };
  }

  /** A user message the session now holds: when it is words given while it ran, they were taken. */
  private took(content: Array<{ type: string; text?: string }> | undefined): void {
    const text = (content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    const id = this.steered.get(text);
    if (id === undefined) return;
    this.steered.delete(text);
    this.push({ kind: "heard", id });
  }

  /**
   * What the attempt has used: the vendor session's totals, which count every reply the conversation holds, less what a resumed one holds that
   * the attempt did not use. Money is 0: the gateway prices the calls, the runner does not know the prices.
   */
  private usage() {
    const stats = this.session?.getSessionStats();
    const all = { inputTokens: stats?.tokens.input ?? 0, outputTokens: stats?.tokens.output ?? 0, cachedInputTokens: stats?.tokens.cacheRead ?? 0, microUsd: Math.ceil((stats?.cost ?? 0) * 1_000_000), turns: (stats?.assistantMessages ?? 0) - this.unasked, total: stats?.tokens.total ?? 0 };
    return Object.fromEntries(Object.entries(all).map(([name, value]) => [name, Math.max(0, value - this.base[name as keyof typeof all])])) as typeof all;
  }

  /** Counts a resumed session on from `used`, what the attempt had used already: nothing, for a session another attempt wrote. */
  private countFrom(used: EngineUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0 }): void {
    const held = this.usage();
    const total = used.inputTokens + used.outputTokens + used.cachedInputTokens;
    this.base = { inputTokens: held.inputTokens - used.inputTokens, outputTokens: held.outputTokens - used.outputTokens, cachedInputTokens: held.cachedInputTokens - used.cachedInputTokens, microUsd: held.microUsd - used.microUsd, turns: held.turns - used.turns, total: held.total - total };
  }

  private reportUsage(): void {
    const { total: _total, ...usage } = this.usage();
    this.push({ kind: "usage", ...usage });
  }

  /**
   * Asked at every turn boundary and before each workspace tool call. Within the limits: nothing. Nearly used up: tools are taken away and
   * the model is told to write its answer. Past them while still working: the session is stopped with the numbers as the reason.
   */
  private allowanceStop(spec: EngineSessionSpec): string | undefined {
    if (this.failure) return "This attempt is ending. Do not call more tools.";
    const now = this.usage();
    const use = { tokens: now.total, microUsd: now.microUsd, turns: now.turns, lastTurnTokens: now.total - this.tokensAtLastCheck };
    this.tokensAtLastCheck = now.total;
    const over = overAllowanceReason(use, spec.limits);
    if (over) {
      // An answer that is already a complete JSON object is the deliverable: stopping loses nothing, so it is kept. Any other text
      // cannot be told from a half-written one, so the attempt fails with the numbers as its reason.
      if (holdsCompleteObject(this.output)) this.keepAnswer = true; else this.failure = { reason: "limit", detail: over };
      void this.session?.abort().catch(() => undefined);
      return "This attempt's allowance is used up. Do not call more tools.";
    }
    const wrapUp = wrapUpReason(use, spec.limits);
    if (wrapUp) this.endTools(spec, wrapUp);
    return wrapUp;
  }

  /**
   * Once tools have ended, every further request to the model goes out without a tool list. The vendor session would send an empty list
   * and an OpenAI-compatible server rejects that: the field must be absent.
   */
  private guardRequests(session: PiSession): void {
    const inherited = session.agent.onPayload;
    session.agent.onPayload = async (payload, model) => {
      const base = boundToolMessages((await inherited?.(payload, model)) ?? payload);
      if (!this.toolsEnded || base === null || typeof base !== "object") return base;
      const { tools: _tools, tool_choice: _choice, ...rest } = base as Record<string, unknown>;
      return rest;
    };
  }

  /** The turn boundary (after a turn, before the next request): where the limits are judged for a session that only uses Pi's own tools. */
  private guardTurnBoundary(session: PiSession, spec: EngineSessionSpec): void {
    const inherited = session.agent.prepareNextTurnWithContext;
    session.agent.prepareNextTurnWithContext = async (turn, signal) => {
      this.reportUsage();
      this.allowanceStop(spec);
      // A session asked to yield ends here, before the next request. One told to write its answer, or ending already, goes on to its end.
      if (this.yielding && !this.toolsEnded && !this.failure) {
        this.yielded = true;
        void session.abort().catch(() => undefined);
        return undefined;
      }
      return inherited?.(turn, signal);
    };
  }

  /** Takes the tools away and tells the model, once, how many tokens are left: its next turn can only be the answer. */
  private endTools(spec: EngineSessionSpec, why: string): void {
    if (this.toolsEnded) return;
    this.toolsEnded = true;
    void this.session?.steer(finalTurnNotice(why, spec.limits.maxTokens - this.usage().total)).catch(() => undefined);
  }

  private async complete(spec: EngineSessionSpec, stream: EngineEventStream, signal: AbortSignal): Promise<void> {
    try {
      this.session = await this.openSession(spec);
      if (spec.resume) this.countFrom(spec.resume.used);
      // What a reopened conversation holds already is no turn of this run: the first look at the limits counts on from it.
      this.tokensAtLastCheck = this.usage().total;
      if (this.reopened) await this.makeRoom(spec, spec.resume!, signal);
      // Words given while the session was opening are queued before the model is first asked.
      this.listening = true;
      for (const text of this.steered.keys()) await this.session!.steer(text);
      // The instructions are the session's system prompt already; sending them again as the first message would send them every turn.
      // The pictures of the goal go with the first message of a new conversation; a reopened one holds them already.
      const images = this.reopened ? [] : (spec.images ?? []).map((image) => ({ type: "image" as const, data: readFileSync(image.file).toString("base64"), mimeType: image.mediaType }));
      // Stopped while the session was opened or compacted: there was no request to cut off, and none is made.
      signal.throwIfAborted();
      await this.session!.prompt(this.reopened ? spec.resume!.note : spec.task, images.length > 0 ? { images } : undefined);
      // What was used is reported whether or not the attempt succeeded: a stopped attempt spent its tokens too.
      this.reportUsage();
      if (this.failure) throw new Error(this.failure.detail);
      stream.push({ kind: "stopped", reason: this.yielded ? "yielded" : "completed" });
    } catch (error) {
      if (this.yielded && !this.failure) { this.reportUsage(); stream.push({ kind: "stopped", reason: "yielded" }); return; }
      const limit = this.failure?.reason === "limit";
      stream.push({ kind: "stopped", reason: limit ? "limit" : "error", detail: limit ? this.failure!.detail : engineFailureDetail(error instanceof Error ? error.message : "Pi execution failed") });
    } finally {
      stream.close();
    }
  }

  async start(spec: EngineSessionSpec, signal: AbortSignal): Promise<void> {
    this.session?.dispose();
    this.session = null;
    this.restoreEnv?.();
    this.restoreEnv = withEnv(spec.commandEnv ?? {});
    this.output = "";
    this.failure = undefined;
    this.tokensAtLastCheck = 0;
    this.toolsEnded = false;
    this.keepAnswer = false;
    this.reopened = false;
    this.yielding = false;
    this.yielded = false;
    this.unasked = 0;
    this.steered.clear();
    this.listening = false;
    this.base = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, microUsd: 0, turns: 0, total: 0 };
    this.stream = new EngineEventStream();
    signal.addEventListener("abort", () => { void this.cancel(); }, { once: true });
    void this.complete(spec, this.stream, signal);
  }

  events(signal: AbortSignal): AsyncIterable<EngineEvent> { return this.stream.read(signal); }

  async yield(): Promise<void> { this.yielding = true; }

  async steer(id: number, text: string): Promise<void> {
    this.steered.set(text, id);
    // One that is not open yet is given them when it is.
    if (this.listening) await this.session?.steer(text);
  }

  async toolResult(callId: string, text: string): Promise<void> {
    if (!this.requests) throw new Error("no Pi session is running");
    this.requests.complete(callId, text);
  }

  async cancel(): Promise<void> {
    this.requests?.clear();
    await this.session?.abort().catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.requests?.clear();
    this.session?.dispose();
    this.session = null;
    this.restoreEnv?.();
    this.restoreEnv = undefined;
    this.stream.close();
  }
}
