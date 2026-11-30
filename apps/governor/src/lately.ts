import { errorFields, log } from "./log";

/**
 * An answer that costs too much to work out for every reader (a model's probe, the audit log's verification, Insights): asked for at most
 * once a minute. The first reader waits for it; later ones take the one there is, and wait a moment at most for a newer one.
 */
export interface Known<T> { at: number; answer?: T; asking?: Promise<T> }

const FRESH_FOR_MS = 60_000;
/** How long a reader of an answer that is a minute old waits for the newer one before taking the old. */
const OLD_WAIT_MS = 50;

export function knownIn<T>(all: Map<string, Known<T>>, key: string): Known<T> {
  let known = all.get(key);
  if (!known) all.set(key, (known = { at: -Infinity }));
  return known;
}

export interface Asking<T> {
  readonly now: number;
  readonly ask: () => Promise<T>;
  /** Told when a newer answer says something else than the one before it. */
  readonly changed?: () => void;
  /** The answer there is no longer holds: the reader waits for a newer one. */
  readonly stale?: boolean;
}

export function lately<T>(known: Known<T>, { now, ask, changed, stale = false }: Asking<T>): Promise<T> {
  if (!known.asking && (stale || known.answer === undefined || now - known.at >= FRESH_FOR_MS)) {
    known.asking = ask().then((answer) => {
      const before = known.answer;
      Object.assign(known, { at: now, answer });
      if (changed && before !== undefined && JSON.stringify(before) !== JSON.stringify(answer)) changed();
      return answer;
    }).finally(() => { delete known.asking; });
    // An answer nobody waits for any more may fail on its own.
    known.asking.catch((error: unknown) => log("warn", "lately.failed", errorFields(error)));
  }
  const { asking, answer: old } = known;
  if (!asking) return Promise.resolve(old as T);
  if (old === undefined || stale) return asking;
  return Promise.race([asking.catch(() => old), new Promise<T>((done) => setTimeout(done, OLD_WAIT_MS, old).unref())]);
}
