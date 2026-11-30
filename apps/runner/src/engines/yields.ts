import type { YieldReason } from "@brain/contracts";

/** Why a session is asked to end from outside: the time of its slice, a stopping runner, a change of its goal's plan or a direction it cannot hear, a pause, another agent taking the task. */
type Asked = "slice" | "drain" | "steer" | "pause" | "handoff";

/**
 * How an attempt is brought to end on purpose, its work unfinished (docs/architecture.md section 8). `ask`: the session ends at its next turn
 * boundary, in an engine that has them. `now`: it ends where it is and nothing more is sent to the model, because it waits.
 * `force`: the time for asking is over, or the engine has no boundary to wait for, and it ends where it is. `within`: it waits and its engine
 * has no boundary: it is given a little time to write its answer, and is then ended where it is, as for `now`. Only the end of a slice ends a
 * session over a call with an effect that is being made (`during`): cut off, its end would be unknown. Otherwise it ends as soon as the call
 * is over.
 */
export class Yields {
  private why: YieldReason | undefined;
  private immediate = false;
  private readonly asking = new AbortController();
  private readonly forcing = new AbortController();
  private readonly making = new Set<{ readonly withinMs: number }>();
  /** The session is to end where it is once no call is being made. */
  private owed = false;
  private leaving: ReturnType<typeof setTimeout> | undefined;

  /** Why the attempt is to end, once something asked it to. */
  get reason(): YieldReason | undefined { return this.why; }
  /** The session ends at once: it waits for a person. */
  get atOnce(): boolean { return this.immediate; }
  /** Aborted once the attempt is asked to end. */
  get asked(): AbortSignal { return this.asking.signal; }
  /** Aborted once the session is to end where it is. */
  get forced(): AbortSignal { return this.forcing.signal; }
  /** The longest a call being made may take, with the report of its end; undefined when none is being made. */
  get busyForMs(): number | undefined { return this.making.size === 0 ? undefined : Math.max(...[...this.making].map((call) => call.withinMs)); }

  /** Makes a call with an effect, which takes `withinMs` at the most. */
  async during<T>(withinMs: number, make: () => Promise<T>): Promise<T> {
    const call = { withinMs };
    this.making.add(call);
    try { return await make(); } finally {
      this.making.delete(call);
      if (this.owed && this.making.size === 0) this.forcing.abort();
    }
  }

  /** Any other reason stands over the end of a slice, and a stopping runner's over all of them: it is what the work goes on after. */
  ask(reason: Asked): void {
    if (this.immediate) return;
    if (this.why === undefined || this.why === "slice" || reason === "drain") this.why = reason;
    this.asking.abort();
  }

  now(reason: "approval" | "question" | "wait"): void {
    this.why = reason;
    this.immediate = true;
    this.asking.abort();
  }

  within(ms: number, reason: "approval" | "question" | "wait"): void {
    this.leaving ??= setTimeout(() => {
      this.now(reason);
      if (this.making.size > 0) this.owed = true;
      else this.forcing.abort();
    }, ms).unref();
  }

  /** The attempt is over: nothing more is asked of it. */
  over(): void { clearTimeout(this.leaving); }

  force(reason: Asked): void {
    this.ask(reason);
    if (reason !== "slice" && this.making.size > 0) this.owed = true;
    else this.forcing.abort();
  }
}
