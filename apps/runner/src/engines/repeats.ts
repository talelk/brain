import { REPEAT_STOP, REPEAT_WARN, type JsonValue } from "@brain/contracts";

/**
 * The repeat guard of an attempt (docs/model.md, "Long work"): how often it has made one call and had one answer since it last did anything
 * new. A call or an answer not seen before starts every count again, so running the same tests after each change is no loop, while going
 * round the same calls is one. A message (a note, a question) is nothing new, whatever it says.
 */
const MESSAGES: ReadonlySet<string> = new Set(["task.note", "task.ask"]);

export class Repeats {
  private readonly seen = new Set<string>();
  private readonly counts = new Map<string, number>();
  /** The call that reached the limit, once one has. */
  stalled: string | undefined;

  /** Notes that a call was answered; how often it now has been, with that answer, since anything new. */
  note(tool: string, input: JsonValue, answer: string): number {
    const key = JSON.stringify([tool, input, answer]);
    if (!this.seen.has(key)) {
      this.seen.add(key);
      if (!MESSAGES.has(tool)) this.counts.clear();
    }
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    if (count >= REPEAT_STOP) this.stalled ??= `the call ${tool} was made ${count} times with the same input and the same result, with nothing new in between`;
    return count;
  }
}

/** What an agent is told with the answer of a call it keeps repeating. */
export const repeatedNote = (count: number): string => (count >= REPEAT_STOP
  ? `\n\n[Brain] This call was made ${count} times with the same result. The attempt ends here as stalled.`
  : `\n\n[Brain] This is the ${count}th time this call gave this same result with nothing new in between. Do something else, or write your answer: after ${REPEAT_STOP} such times the attempt ends.`);

export const warns = (count: number): boolean => count === REPEAT_WARN || count >= REPEAT_STOP;
