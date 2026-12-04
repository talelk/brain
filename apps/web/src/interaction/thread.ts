import { StreamProcessor, type SubscribeConnectionAdapter, type StreamChunk, type UIMessage } from "./library";
import type { AttemptDraft, AttemptEvent, AttemptState, TaskState } from "@brain/contracts";
import { Projector, questionId, type AskSlice, type AttemptSlice } from "./projection";

/**
 * The conversation of a goal as the chat library is given it (docs/architecture.md, "The interaction layer"): a thread is the ordered list of
 * the Ask goals started about that goal, each read from Brain's record and projected into messages. This is the one adapter: nothing else
 * of the web app knows the library, and nothing here is the authority. It reads the record and starts a goal when a person asks; closing
 * it (`dispose`) stops reading, and stops nothing of the work.
 */

/** What the adapter needs of Brain; the web app's `source.ts` is the one that reads the Governor, a test gives its own. */
export interface AskRecord {
  readonly id: string;
  readonly state: TaskState;
  readonly question: string;
  readonly result: string | null;
  readonly failure?: string | undefined;
  /** What the question cost, as far as it is priced. */
  readonly microUsd: number;
  /** The documents that came with the question. */
  readonly documents: ReadonlyArray<{ readonly name: string; readonly present: boolean }>;
  readonly attempts: ReadonlyArray<{ readonly id: string; readonly taskId: string; readonly kind: string; readonly state: AttemptState }>;
}
export interface EventsPage { readonly events: readonly AttemptEvent[]; readonly more: boolean; readonly draft?: AttemptDraft | undefined }
export interface Source {
  /** The Ask goals about the goal, oldest first (the newest `MOST` of them). */
  asks(): Promise<readonly string[]>;
  ask(id: string): Promise<AskRecord>;
  events(attempt: { readonly id: string; readonly taskId: string }, after: number): Promise<EventsPage>;
  /** Starts a question and answers the goal that asks it. A refusal is thrown. */
  start(question: string, documents: ReadonlyArray<{ readonly name: string; readonly content: string }> | undefined): Promise<string>;
  /** Called whenever something may have changed in the workspace; answers what stops it. */
  changes(listener: () => void): () => void;
  /** Whether nobody is looking at the page: nothing is read then. */
  hidden(): boolean;
}

/** How many questions of the thread are read, newest. */
export const MOST = 30;
/** How often a run in view is read when nothing changed: well inside the time the Governor remembers a reader for (the transcript's own). */
const KEEP_MS = 10_000;
const RETRY_MS = [1500, 3000, 6000, 12_000];
/** After this many failed reads in a row a question's run is said to have failed to be read (the work itself is not touched). */
const GIVE_UP = 5;

/** A queue the library's subscription drains; chunks that come while nobody drains wait. */
class Feed {
  private items: StreamChunk[] = [];
  private wake: (() => void) | undefined;
  push(chunks: readonly StreamChunk[]): void { if (chunks.length > 0) { this.items.push(...chunks); this.wake?.(); } }
  async *drain(signal: AbortSignal | undefined): AsyncGenerator<StreamChunk> {
    while (!signal?.aborted) {
      while (this.items.length > 0) yield this.items.shift() as StreamChunk;
      await new Promise<void>((resolve) => { this.wake = resolve; signal?.addEventListener("abort", () => resolve(), { once: true }); });
      this.wake = undefined;
    }
  }
}

export interface Status {
  /** The questions whose answers are being read now. */
  readonly running: ReadonlySet<string>;
  /** Reads are failing and are tried again. */
  readonly reconnecting: boolean;
  /** A question that Brain refused to start, in its words (cleared by the next one). */
  readonly refused: string | undefined;
  /** What the record last said of each question: the page draws their states from these, and reads nothing of its own. */
  readonly records: ReadonlyMap<string, AskRecord>;
}

interface Observed { readonly projector: Projector; cursors: Map<string, number>; failures: number; /** Attempts that ended and were read to their end after it. */ closed: Set<string> }

const ENDED: ReadonlySet<AttemptState> = new Set(["succeeded", "failed", "held", "stopped"]);

export class Thread {
  private readonly feed = new Feed();
  private readonly observed = new Map<string, Observed>();
  private readonly users = new Map<string, string>();
  private readonly listeners = new Set<(status: Status) => void>();
  private stopped = false;
  private documents: ReadonlyArray<{ readonly name: string; readonly content: string }> | undefined;
  private carried: Map<string, { readonly slice: AskSlice; readonly cursors: Map<string, number> }> | undefined;
  private shown: Status = { running: new Set(), reconnecting: false, refused: undefined, records: new Map() };

  constructor(readonly goal: string, private readonly source: Source, private readonly keepMs = KEEP_MS) {}

  get status(): Status { return this.shown; }
  onStatus(listener: (status: Status) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private tell(change: Partial<Status>): void { this.shown = { ...this.shown, ...change }; for (const listener of [...this.listeners]) listener(this.shown); }
  private setRunning(id: string, on: boolean): void {
    const next = new Set(this.shown.running);
    if (on) next.add(id); else next.delete(id);
    if (next.size !== this.shown.running.size) this.tell({ running: next });
  }

  /** The goal an answer or a question of this thread belongs to, from the message's id (a question typed here has the library's own id until its goal is known). */
  goalOf(messageId: string): string | undefined {
    return messageId.startsWith("a:") || messageId.startsWith("u:") ? messageId.slice(2) : this.users.get(messageId);
  }

  /**
   * What the thread holds now: the messages of the questions that were answered, and a user message for each that is still being answered
   * (its answer comes through the subscription, from the start). Read once, before the library is given anything.
   */
  async load(): Promise<UIMessage[]> {
    const ids = await this.source.asks();
    const processor = new StreamProcessor();
    this.carried = new Map();
    for (const id of ids) {
      const held: Observed = { projector: new Projector(this.goal, id), cursors: new Map(), failures: 0, closed: new Set() };
      const { slice, record } = await this.read(id, held);
      processor.addUserMessage(record.question, questionId(id));
      const projector = new Projector(this.goal, id);
      const chunks = projector.push(slice);
      if (projector.finished) for (const chunk of chunks) processor.processChunk(chunk);
      else this.carried.set(id, { slice, cursors: held.cursors });
    }
    return processor.getMessages();
  }

  /** The connection the library draws its messages from; closing it ends only the reading. */
  connection(): SubscribeConnectionAdapter {
    return {
      subscribe: (signal) => {
        for (const [id, first] of this.carried ?? []) this.follow(id, first);
        this.carried = undefined;
        return this.feed.drain(signal);
      },
      send: async (messages, _data, _signal, run) => {
        const last = messages.at(-1);
        const asked = last && last.role === "user" && "id" in last && "parts" in last ? { id: last.id, text: last.parts.flatMap((part) => (part.type === "text" ? [part.content] : [])).join("\n").trim() } : undefined;
        // The library goes on by itself after a presentation tool answered: nothing is asked of Brain then, and the run it began is over.
        if (!asked || this.users.has(asked.id) || this.sent.has(asked.id)) {
          this.feed.push([this.bare("RUN_STARTED", run.runId, run.threadId), this.bare("RUN_FINISHED", run.runId, run.threadId)]);
          return;
        }
        this.sent.add(asked.id);
        const question = asked.text;
        const documents = this.documents;
        this.documents = undefined;
        this.tell({ refused: undefined });
        try {
          const id = await this.source.start(question, documents);
          this.users.set(asked.id, id);
          this.tell({});
          this.follow(id, undefined);
        } catch (reason) {
          this.tell({ refused: reason instanceof Error && reason.message !== "" ? reason.message : "refused" });
          this.feed.push([this.bare("RUN_STARTED", run.runId, run.threadId), this.bare("RUN_FINISHED", run.runId, run.threadId)]);
          throw reason;
        }
      },
    };
  }
  private readonly sent = new Set<string>();
  private bare(type: "RUN_STARTED" | "RUN_FINISHED", runId: string, threadId: string): StreamChunk {
    return { type, runId, threadId, timestamp: Date.now() } as unknown as StreamChunk;
  }

  /** Documents that go with the next question. */
  attach(documents: ReadonlyArray<{ readonly name: string; readonly content: string }> | undefined): void { this.documents = documents; }

  /** Stops reading: what is being answered goes on, and the next opening of the thread reads it again. */
  dispose(): void { this.stopped = true; for (const finish of [...this.waiters]) finish(); }
  private readonly waiters = new Set<() => void>();

  /** Reads what the record holds of a question now, and the events after those already read. */
  private async read(id: string, held: Observed): Promise<{ readonly slice: AskSlice; readonly record: AskRecord }> {
    const record = await this.source.ask(id);
    this.tell({ records: new Map(this.shown.records).set(id, record) });
    const attempts: AttemptSlice[] = [];
    for (const attempt of record.attempts.filter((one) => one.kind === "work")) {
      if (held.closed.has(attempt.id)) { attempts.push({ id: attempt.id, kind: attempt.kind, running: false, events: [] }); continue; }
      let cursor = held.cursors.get(attempt.id) ?? 0;
      const events: AttemptEvent[] = [];
      let draft: AttemptDraft | undefined;
      let complete = false;
      for (let pages = 0; pages < 5; pages += 1) {
        const page = await this.source.events(attempt, cursor);
        events.push(...page.events);
        cursor = Math.max(cursor, ...page.events.map((event) => event.seq));
        draft = page.draft;
        if (!page.more) { complete = true; break; }
      }
      held.cursors.set(attempt.id, cursor);
      if (complete && ENDED.has(attempt.state)) held.closed.add(attempt.id);
      attempts.push({ id: attempt.id, kind: attempt.kind, running: attempt.state === "running", events, draft });
    }
    return { record, slice: { goal: id, state: record.state, result: record.result, failure: record.failure, attempts, settled: record.attempts.filter((one) => one.kind === "work").every((one) => ENDED.has(one.state)) } };
  }

  /** Follows one question until its answer is over: reads on each change of the workspace, and now and then while it runs. */
  private follow(id: string, first: { readonly slice: AskSlice; readonly cursors: Map<string, number> } | undefined): void {
    if (this.observed.has(id)) return;
    const held: Observed = { projector: new Projector(this.goal, id), cursors: new Map(first?.cursors), failures: 0, closed: new Set() };
    this.observed.set(id, held);
    this.setRunning(id, true);
    void (async () => {
      let slice = first?.slice;
      for (;;) {
        if (this.stopped) return;
        try {
          if (slice === undefined) {
            if (this.source.hidden()) { await this.wait(this.keepMs); continue; }
            slice = (await this.read(id, held)).slice;
          }
          held.failures = 0;
          this.tell({ reconnecting: false });
          this.feed.push(held.projector.push(slice));
          const done = held.projector.finished;
          slice = undefined;
          if (done) break;
          await this.wait(this.keepMs);
        } catch {
          held.failures += 1;
          this.tell({ reconnecting: true });
          if (held.failures >= GIVE_UP) {
            this.feed.push([{ type: "RUN_ERROR", runId: held.projector.runId, message: "unreachable", timestamp: Date.now() } as unknown as StreamChunk]);
            break;
          }
          await this.wait(RETRY_MS[Math.min(held.failures, RETRY_MS.length) - 1] ?? 12_000);
        }
      }
      this.setRunning(id, false);
    })();
  }

  /** Waits for a change of the workspace, or the keep-alive time, or the end of the reading. */
  private wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const stop = this.source.changes(() => finish());
      const timer = setTimeout(() => finish(), ms);
      const finish = (): void => { clearTimeout(timer); stop(); this.waiters.delete(finish); resolve(); };
      this.waiters.add(finish);
    });
  }
}

