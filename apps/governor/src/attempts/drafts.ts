import type { AttemptDraft } from "@brain/contracts";
import type { Db } from "../db";

/**
 * The message each running attempt is writing now (docs/model.md, "The page of a goal"): in memory only, never in the database, the audit
 * chain, a proof or a receipt. One draft for each attempt, at most `MAX_DRAFT_CHARS` long (the request is refused above it, a mark included), gone when it is older than `DRAFT_AGE_MS`, when the
 * event that records the message arrives, when its attempt ends, and, past `MAX_DRAFTS` of them, the oldest first. Nothing runs on a timer:
 * old drafts are let go when another is kept. Losing it (a restart) loses only what was on screen: the record holds the message.
 */
const DRAFT_AGE_MS = 30_000;
const MAX_DRAFTS = 512;
const SWEEP_MS = 10_000;
/** How long after a page read the events of an attempt its drafts are still announced: a page that watches reads every 10 s at least. */
const WATCH_MS = 30_000;

interface Held extends AttemptDraft { readonly at: number; readonly version: number }

export class Drafts {
  private readonly held = new Map<string, Held>();
  private readonly readers = new Map<string, number>();
  private counted = 0;
  private swept = 0;

  /** Keeps the draft of an attempt in place of the one before; an empty text ends it. */
  set(attemptId: string, draft: AttemptDraft, now: number): void {
    this.held.delete(attemptId);
    this.counted += 1;
    if (draft.text === "") return;
    if (now - this.swept > SWEEP_MS) { this.swept = now; for (const [id, one] of this.held) if (now - one.at > DRAFT_AGE_MS) this.held.delete(id); }
    while (this.held.size >= MAX_DRAFTS) this.held.delete(this.held.keys().next().value as string);
    this.held.set(attemptId, { after: draft.after, text: draft.text, at: now, version: this.counted });
  }

  /** Ends the draft of an attempt whose record now holds events past the one it was begun after (`through`), or all of them with none given. */
  settle(attemptId: string, through = Number.POSITIVE_INFINITY): void {
    const one = this.held.get(attemptId);
    if (one && one.after < through) { this.held.delete(attemptId); this.counted += 1; }
  }

  /** The draft of an attempt while it is fresh. */
  get(attemptId: string, now: number): AttemptDraft | undefined {
    const one = this.held.get(attemptId);
    if (!one) return undefined;
    if (now - one.at > DRAFT_AGE_MS) { this.held.delete(attemptId); return undefined; }
    return { after: one.after, text: one.text };
  }

  /** Names what `get` answers: it changes with each draft kept and each one ended, and is 0 once a draft is too old to be shown. */
  version(attemptId: string, now: number): number {
    const one = this.held.get(attemptId);
    return one && now - one.at <= DRAFT_AGE_MS ? one.version : 0;
  }

  /** A page read the events of this attempt now: its drafts are announced to the pages only while one did lately (`watched`). */
  watch(attemptId: string, now: number): void {
    this.readers.delete(attemptId);
    while (this.readers.size >= MAX_DRAFTS) this.readers.delete(this.readers.keys().next().value as string);
    this.readers.set(attemptId, now);
  }

  /** Whether a page read this attempt's events within `WATCH_MS`: with none, a draft is kept but no page is told of it. */
  watched(attemptId: string, now: number): boolean {
    const at = this.readers.get(attemptId);
    return at !== undefined && now - at <= WATCH_MS;
  }

  /** How many drafts are held and how many characters they hold, for a measure. */
  get size(): { readonly drafts: number; readonly chars: number } {
    let chars = 0;
    for (const one of this.held.values()) chars += one.text.length;
    return { drafts: this.held.size, chars };
  }
}

const held = new WeakMap<Db, Drafts>();
/** The drafts of one Governor: one set for a database connection. */
export function draftsOf(db: Db): Drafts {
  let drafts = held.get(db);
  if (!drafts) held.set(db, (drafts = new Drafts()));
  return drafts;
}
