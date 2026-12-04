import { EventType, type StreamChunk } from "./library";
import { make } from "./projection";

/** A queue the library's subscription drains; chunks that come while nobody drains wait. */
export class Feed {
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


/** What waits for a person, as the page tells the library: the key of the decision, the kind of need, and its words. */
export interface Pause { readonly id: string; readonly reason: string; readonly message: string }

/**
 * The pauses of a conversation, told to the library as interrupts it does not own (docs/architecture.md, "The interaction layer"). What pauses
 * a goal is the Governor's, so the interrupt carries no resume binding and the library classes it `unbound`: it draws it and can never resolve
 * it. The decision is made by a person's press on the decision's own form, a command of Brain, and then the record says so and the pause is
 * withdrawn. The pauses that were told end with the run they were told in; new ones are a run of their own.
 */
export class Pauses {
  private told = "";
  private run: string | undefined;
  private count = 0;
  constructor(private readonly feed: Feed, private readonly thread: string) {}
  private last: ReadonlyArray<Pause> = [];
  /** Tells again what was told last: the library forgets its interrupts whenever its messages are set by hand, and the pause is still there. */
  again(): void { this.tell(this.last, true); }
  tell(pauses: ReadonlyArray<Pause>, force = false): void {
    const id = pauses.map((one) => one.id).join("|");
    this.last = pauses;
    if (id === this.told && !force) return;
    const ended = this.run;
    this.told = id;
    this.run = undefined;
    const chunks: StreamChunk[] = [];
    if (ended) chunks.push(make({ type: EventType.RUN_FINISHED, threadId: this.thread, runId: ended }));
    if (pauses.length > 0) {
      this.count += 1;
      this.run = `pause-${this.count}`;
      chunks.push(make({ type: EventType.RUN_STARTED, threadId: this.thread, runId: this.run }), make({ type: EventType.RUN_FINISHED, threadId: this.thread, runId: this.run, outcome: { type: "interrupt", interrupts: pauses.map((one) => ({ id: one.id, reason: one.reason, message: one.message })) } }));
    }
    this.feed.push(chunks);
  }
}
