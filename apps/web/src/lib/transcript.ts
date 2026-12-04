import type { AttemptDraft, AttemptEvent } from "@brain/contracts";

/**
 * What an attempt said and did, as the page of a goal reads it (docs/model.md, "The page of a goal"): the events of the record, held in a
 * bounded window by their sequence number. Pure, so it is tested without a browser.
 */

/** How many events a window holds before the oldest are let go (they stay in the record and are read again on demand). */
export const WINDOW = 600;
/** How many events one read asks for. */
export const PAGE = 200;

export interface Held {
  /** Oldest first, one for each sequence number. */
  readonly events: readonly AttemptEvent[];
  /** The highest sequence number seen: the next read starts after it. */
  readonly cursor: number;
  /** The record holds events before the first held. */
  readonly older: boolean;
  /** How many events the window keeps; it grows by what a person asks for from before. */
  readonly size: number;
}
export const nothing: Held = { events: [], cursor: 0, older: false, size: WINDOW };

/** Merges events by sequence number: a number seen twice counts once (the first stands), order and gaps in what arrives do not matter. */
function merged(have: readonly AttemptEvent[], more: readonly AttemptEvent[]): AttemptEvent[] {
  const seen = new Set(have.map((event) => event.seq));
  const fresh = more.filter((event) => !seen.has(event.seq) && seen.add(event.seq));
  if (fresh.length === 0) return [...have];
  return [...have, ...fresh].sort((a, b) => a.seq - b.seq);
}

/** Events read after the cursor. The window keeps the newest `size` of them. */
export function append(held: Held, events: readonly AttemptEvent[]): Held {
  const all = merged(held.events, events);
  const cut = Math.max(0, all.length - held.size);
  return { events: cut > 0 ? all.slice(cut) : all, cursor: Math.max(held.cursor, ...events.map((event) => event.seq)), older: held.older || cut > 0, size: held.size };
}

/** The newest events of a record read without a cursor (`more`: there are older ones): what was held is let go. */
export const latest = (events: readonly AttemptEvent[], more: boolean): Held => append({ ...nothing, older: more }, events);

/** Events from before the first held (`more`: there are still older ones); the window grows by them. */
export function prepend(held: Held, events: readonly AttemptEvent[], more: boolean): Held {
  const all = merged(held.events, events);
  return { events: all, cursor: held.cursor, older: more, size: Math.max(held.size, all.length) };
}

/** The sequence number that reads after what is held; 0 for nothing yet. */
export const after = (held: Held): number => held.cursor;
/** The sequence number that reads what comes before what is held. */
export const before = (held: Held): number | undefined => held.events[0]?.seq;

/**
 * The events that start an entry of the page "As it works" (docs/model.md, "The page of a goal"): a text, a call (its answer is drawn with it),
 * a save point. Status lines and usage are not listed: the cost is `costOf`'s.
 */
export const entriesOf = (events: readonly AttemptEvent[]): AttemptEvent[] =>
  events.filter((event) => event.kind === "text" || event.kind === "savepoint" || event.kind === "native.call" || event.kind === "tool.call");

/** An entry of the page "As it works" with the answer to its call, when it is a call and the record has one. */
export interface Entry { readonly event: AttemptEvent; readonly answer?: AttemptEvent | undefined }

/**
 * The entries of `entriesOf`, each call with its answer: an answer belongs to the latest call of its id that has none, so an id an engine
 * reuses within one attempt is a new call each time. An answer whose call is not among the events is not listed alone.
 */
export function entriesWithAnswers(events: readonly AttemptEvent[]): Entry[] {
  const seen = new Set<number>();
  const sorted = events.filter((event) => !seen.has(event.seq) && seen.add(event.seq)).sort((a, b) => a.seq - b.seq);
  const out: { event: AttemptEvent; answer?: AttemptEvent }[] = [];
  const open = new Map<string, number[]>();
  for (const event of sorted) {
    if (event.kind === "text" || event.kind === "savepoint") out.push({ event });
    else if (event.kind === "tool.call" || event.kind === "native.call") {
      const key = `${event.kind}:${event.callId}`;
      open.set(key, [...(open.get(key) ?? []), out.push({ event }) - 1]);
    } else if (event.kind === "tool.result" || event.kind === "native.result") {
      const at = open.get(`${event.kind === "tool.result" ? "tool.call" : "native.call"}:${event.callId}`)?.pop();
      const entry = at === undefined ? undefined : out[at];
      if (entry) entry.answer = event;
    }
  }
  return out;
}

/** What the attempt has used so far: usage events report the running total, so the last one stands. */
export function costOf(events: readonly AttemptEvent[]): { readonly microUsd: number; readonly tokens: number } | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.kind === "usage") return { microUsd: event.microUsd, tokens: event.inputTokens + event.outputTokens };
  }
  return undefined;
}

/**
 * The message being written, when it is still to show: the record holds no event after the place it began at (one that does is the message
 * itself, or what came after it, and the draft is then said no more). Nothing of a draft is ever kept: a read without one clears it.
 */
export const written = (held: Held, draft: AttemptDraft | undefined): string | undefined => (draft && draft.text !== "" && draft.after >= held.cursor ? draft.text : undefined);
