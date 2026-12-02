import type { EngineEvent } from "./port";

/** A draft is handed on at most this often: the message so far, whole, is what travels, so a word at a time would be most of what is sent. */
const DRAFT_EVERY_MS = 100;

/**
 * The events of one engine session: pushed by the adapter, read once by the runner, ended by `close`. A draft (the message being written)
 * is not kept in the line: only the newest is held, it is handed on at most every `DRAFT_EVERY_MS`, and an event pushed after it ends it,
 * since the message is then in a `text` event of its own. A long message therefore never grows what the session holds.
 */
export class EngineEventStream {
  private readonly values: EngineEvent[] = [];
  private draft: Extract<EngineEvent, { kind: "draft" }> | undefined;
  private draftAt = Number.NEGATIVE_INFINITY;
  private closed = false;
  private readonly waiters = new Set<() => void>();

  push(event: EngineEvent): void {
    if (this.closed) return;
    if (event.kind === "draft") this.draft = event;
    else { this.draft = undefined; this.values.push(event); }
    this.wake();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.draft = undefined;
    this.wake();
  }

  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  private wait(signal: AbortSignal, ms?: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(ready, ms);
      function ready(): void {
        clearTimeout(timer);
        signal.removeEventListener("abort", ready);
        waiters.delete(ready);
        resolve();
      }
      const waiters = this.waiters;
      waiters.add(ready);
      signal.addEventListener("abort", ready, { once: true });
    });
  }

  async *read(signal: AbortSignal): AsyncIterable<EngineEvent> {
    let index = 0;
    for (;;) {
      while (index < this.values.length) yield this.values[index++]!;
      if (this.closed || signal.aborted) return;
      const draft = this.draft;
      if (draft) {
        const wait = this.draftAt + DRAFT_EVERY_MS - Date.now();
        if (wait <= 0) { this.draft = undefined; this.draftAt = Date.now(); yield draft; continue; }
        await this.wait(signal, wait);
        continue;
      }
      await this.wait(signal);
    }
  }
}
