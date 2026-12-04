import { EventType, type StreamChunk } from "./library";
import type { AttemptDraft, AttemptEvent, JsonValue, TaskState } from "@brain/contracts";

/**
 * Brain's record of a question put to a goal, as the stream of chunks the chat library draws messages from (docs/architecture.md, "The
 * interaction layer"). Pure: the record goes in, chunks come out, and nothing here reads or writes anything. One `Projector` follows one
 * question (an Ask goal). It is told, again and again, what the record holds; it says only what it has not said, so a record read twice,
 * read in pieces or read from the start again gives the same messages. The library keeps the messages as a cache; the record is Brain's.
 *
 * What becomes of the record's events: an answer-channel text is a text of the one assistant message of the question (a draft being written
 * is that text as far as it has got); a tool call is a tool-call part with its result (`{ outcome, output }` as JSON); `goal.show` becomes
 * the library's client tool that its action names, offered once its call has succeeded; narration, usage, status and save points are not
 * part of a conversation.
 */

/** The client tools of a conversation: each presents something of the goal and changes nothing. */
export const CLIENT_TOOLS = { evidence: "showEvidence", plan: "showPlan", step: "highlightStep", document: "openDocument", work: "filterWork" } as const;
type ShowAction = keyof typeof CLIENT_TOOLS;
const SHOW_TOOL = "goal.show";

/** The assistant message of a question, and the user message that asked it. */
export const answerId = (goal: string): string => `a:${goal}`;
export const questionId = (goal: string): string => `u:${goal}`;

export interface AttemptSlice {
  readonly id: string;
  /** Only the attempts that do the work answer; the others are not read. */
  readonly kind: string;
  readonly running: boolean;
  /** Every event read so far (any part of the record, any order, repeats allowed). */
  readonly events: readonly AttemptEvent[];
  readonly draft?: AttemptDraft | undefined;
}
export interface AskSlice {
  readonly goal: string;
  readonly state: TaskState;
  readonly result: string | null;
  /** The reason a goal that did not finish gives, in the record's words. */
  readonly failure?: string | undefined;
  readonly attempts: readonly AttemptSlice[];
  /** Every attempt was read to its end after it ended. */
  readonly settled: boolean;
}

/** Whether the question stands for the library as over: it answered, failed, was stopped, or waits for a person (the goal's page says so). */
const over = (state: TaskState): boolean => state === "done" || state === "failed" || state === "stopped" || state === "needs_you";

interface Open { readonly id: string; shown: string }
interface Run { seq: number; texts: number; open?: Open | undefined }

let clockTick = 0;
const stamp = (): number => (clockTick += 1);
const make = (chunk: { readonly type: EventType; readonly [field: string]: unknown }): StreamChunk => ({ ...chunk, timestamp: stamp() }) as unknown as StreamChunk;

/** What a tool call hands the library as its input: the JSON text, whole. */
const jsonText = (value: JsonValue): string => JSON.stringify(value);
const objectOf = (value: JsonValue): { readonly [key: string]: JsonValue } => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { readonly [key: string]: JsonValue }) : {});

export class Projector {
  readonly runId: string;
  private readonly runs = new Map<string, Run>();
  /** Calls whose start was said, by the record's call id: their answer is told when it comes. */
  private readonly said = new Map<string, { readonly tool: string; readonly input: JsonValue }>();
  private started = false;
  private ended = false;
  private rounds = 0;
  private spoke = false;
  private wrote = false;

  constructor(readonly threadId: string, readonly goal: string) { this.runId = `ask-${goal}`; }

  /** Whether the run was said to be over, and nothing newer has come to say otherwise. */
  get finished(): boolean { return this.ended; }

  private runIdNow(): string { return this.rounds === 0 ? this.runId : `${this.runId}:${this.rounds}`; }

  /** What the record holds that has not been said yet, in the order it happened. */
  push(slice: AskSlice): StreamChunk[] {
    const out: StreamChunk[] = [];
    // A goal that waited for a person and goes on is a new run of the library's: the one it had was told to be over.
    if (this.ended && !over(slice.state)) { this.ended = false; this.started = false; this.rounds += 1; }
    if (this.ended) return out;
    const begin = (): void => { if (!this.started) { this.started = true; out.push(make({ type: EventType.RUN_STARTED, threadId: this.threadId, runId: this.runIdNow() })); } };
    const work = slice.attempts.filter((attempt) => attempt.kind === "work");
    for (const attempt of work) {
      const run = this.runs.get(attempt.id) ?? { seq: 0, texts: 0 };
      this.runs.set(attempt.id, run);
      const events = [...attempt.events].sort((a, b) => a.seq - b.seq);
      for (const event of events) {
        if (event.seq <= run.seq) continue;
        run.seq = event.seq;
        if (event.kind === "text" && event.channel === "assistant") { begin(); this.say(out, attempt.id, run, event.text, true); }
        else if (event.kind === "tool.call") { begin(); this.call(out, event.callId, event.tool, event.input); }
        else if (event.kind === "tool.result") { begin(); this.answer(out, event.callId, event.outcome, event.output); }
      }
      // The message being written: it began after the last event of the record, and is the text that event will be.
      if (attempt.running && attempt.draft && attempt.draft.text !== "" && attempt.draft.after >= run.seq) { begin(); this.say(out, attempt.id, run, attempt.draft.text, false); }
    }
    if (over(slice.state) && slice.settled && !work.some((attempt) => attempt.running)) {
      begin();
      // A question that was answered with no text of its own (an engine that gives only a result) is answered by its result.
      if (slice.state === "done" && !this.spoke && slice.result !== null && slice.result.trim() !== "") this.say(out, "result", { seq: 0, texts: 0 }, slice.result, true);
      for (const run of this.runs.values()) this.close(out, run);
      this.ended = true;
      const runId = this.runIdNow();
      if (slice.state === "failed" || slice.state === "stopped") out.push(make({ type: EventType.RUN_ERROR, message: slice.failure ?? (slice.state === "stopped" ? "stopped" : "failed"), code: slice.state, runId }));
      else out.push(make({ type: EventType.RUN_FINISHED, threadId: this.threadId, runId }));
    }
    return out;
  }

  /** Says a text of the answer, as far as it has not been said: the rest of a draft already shown, or a whole new text. */
  private say(out: StreamChunk[], from: string, run: Run, text: string, final: boolean): void {
    const id = answerId(this.goal);
    const open = run.open;
    if (open) {
      if (text.startsWith(open.shown)) {
        const rest = text.slice(open.shown.length);
        if (rest !== "") out.push(make({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta: rest }));
        open.shown = text;
      } else if (final) {
        // What the record holds is not what was being written: it follows, whole, as the next paragraph.
        this.close(out, run);
        this.say(out, from, run, text, final);
        return;
      }
      if (final) this.close(out, run);
      return;
    }
    if (!final && text === "") return;
    out.push(make({ type: EventType.TEXT_MESSAGE_START, messageId: id, role: "assistant" }));
    out.push(make({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta: `${this.wrote ? "\n\n" : ""}${text}` }));
    this.wrote = true;
    this.spoke = this.spoke || final;
    if (final) { out.push(make({ type: EventType.TEXT_MESSAGE_END, messageId: id })); run.texts += 1; }
    else run.open = { id, shown: text };
  }

  private close(out: StreamChunk[], run: Run): void {
    if (!run.open) return;
    out.push(make({ type: EventType.TEXT_MESSAGE_END, messageId: run.open.id }));
    run.open = undefined;
    run.texts += 1;
    this.spoke = true;
  }

  private call(out: StreamChunk[], callId: string, tool: string, input: JsonValue): void {
    if (this.said.has(callId)) return;
    this.said.set(callId, { tool, input });
    // The presentation tools are said when they have succeeded, with what Brain checked of them, not what a model wrote.
    if (tool === SHOW_TOOL) return;
    out.push(make({ type: EventType.TOOL_CALL_START, toolCallId: callId, toolCallName: tool, parentMessageId: answerId(this.goal) }));
    out.push(make({ type: EventType.TOOL_CALL_ARGS, toolCallId: callId, delta: jsonText(input) }));
    out.push(make({ type: EventType.TOOL_CALL_END, toolCallId: callId }));
  }

  private answer(out: StreamChunk[], callId: string, outcome: string, output: JsonValue): void {
    const call = this.said.get(callId);
    if (!call) return;
    this.said.delete(callId);
    if (call.tool === SHOW_TOOL) {
      if (outcome !== "succeeded") return;
      const shown = objectOf(output);
      const action = shown["action"];
      if (typeof action !== "string" || !(action in CLIENT_TOOLS)) return;
      const { action: _action, goal: _goal, note: _note, ...rest } = shown;
      out.push(make({ type: EventType.TOOL_CALL_START, toolCallId: callId, toolCallName: CLIENT_TOOLS[action as ShowAction], parentMessageId: answerId(this.goal) }));
      out.push(make({ type: EventType.TOOL_CALL_ARGS, toolCallId: callId, delta: jsonText(rest) }));
      out.push(make({ type: EventType.TOOL_CALL_END, toolCallId: callId }));
      return;
    }
    out.push(make({ type: EventType.TOOL_CALL_RESULT, messageId: `r:${callId}`, toolCallId: callId, content: jsonText({ outcome, output }), role: "tool" }));
  }
}
