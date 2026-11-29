import type { YieldReason } from "@brain/contracts";

/**
 * How an attempt is brought to end on purpose, its work unfinished (docs/architecture.md section 8). `ask`: the session ends at its next turn
 * boundary, in an engine that has them. `now`: it ends where it is and nothing more is sent to the model, because it waits for a person.
 * `force`: the time for asking is over, and it ends where it is.
 */
export class Yields {
  private why: YieldReason | undefined;
  private immediate = false;
  private readonly asking = new AbortController();
  private readonly forcing = new AbortController();

  /** Why the attempt is to end, once something asked it to. */
  get reason(): YieldReason | undefined { return this.why; }
  /** The session ends at once: it waits for a person. */
  get atOnce(): boolean { return this.immediate; }
  /** Aborted once the attempt is asked to end. */
  get asked(): AbortSignal { return this.asking.signal; }
  /** Aborted once the session is to end where it is. */
  get forced(): AbortSignal { return this.forcing.signal; }

  /** A stopping runner's reason stands over the end of a slice: it is what the work goes on after. */
  ask(reason: "slice" | "drain"): void {
    if (this.immediate) return;
    if (this.why === undefined || reason === "drain") this.why = reason;
    this.asking.abort();
  }

  now(reason: "approval" | "question"): void {
    this.why = reason;
    this.immediate = true;
    this.asking.abort();
  }

  force(reason: "slice" | "drain"): void {
    this.ask(reason);
    this.forcing.abort();
  }
}
