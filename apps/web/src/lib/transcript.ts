import type { AttemptDraft, AttemptEvent, Effect, JsonValue, ReportedOutcome } from "@brain/contracts";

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

export type Said =
  | { readonly kind: "said"; readonly key: string; readonly at: number; readonly channel: "assistant" | "diagnostic"; readonly text: string }
  | { readonly kind: "call"; readonly key: string; readonly at: number; readonly name: string; readonly input: JsonValue; readonly effect?: Effect; readonly answer?: { readonly ok: boolean; readonly outcome?: ReportedOutcome; readonly output: JsonValue } }
  | { readonly kind: "saved"; readonly key: string; readonly at: number };

/**
 * The window as the page lists it: text as said, a call with its answer once there is one (a call whose start the window let go is not
 * shown alone), a save point as a mark. Status lines and usage are not listed: the cost is `costOf`'s.
 */
export function said(events: readonly AttemptEvent[]): Said[] {
  const answers = new Map<string, AttemptEvent>();
  for (const event of events) if (event.kind === "native.result" || event.kind === "tool.result") answers.set(`${event.kind.slice(0, event.kind.indexOf("."))}:${event.callId}`, event);
  const out: Said[] = [];
  for (const event of events) {
    const key = String(event.seq);
    if (event.kind === "text") out.push({ kind: "said", key, at: event.at, channel: event.channel, text: event.text });
    else if (event.kind === "savepoint") out.push({ kind: "saved", key, at: event.at });
    else if (event.kind === "native.call" || event.kind === "tool.call") {
      const kind = event.kind.slice(0, event.kind.indexOf("."));
      const answer = answers.get(`${kind}:${event.callId}`);
      const base = { kind: "call" as const, key, at: event.at, input: event.input };
      if (event.kind === "native.call") out.push({ ...base, name: event.name, ...(answer?.kind === "native.result" ? { answer: { ok: answer.ok, output: answer.output } } : {}) });
      else out.push({ ...base, name: event.tool, effect: event.effect, ...(answer?.kind === "tool.result" ? { answer: { ok: answer.outcome === "succeeded", outcome: answer.outcome, output: answer.output } } : {}) });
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
