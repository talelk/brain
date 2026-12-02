import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { Attempt, AttemptDraft } from "@brain/contracts";
import { type ApiFailure, query, useLive } from "./api";
import { link } from "./live";
import { usePlace } from "./session";
import { after, append, before, latest, nothing, PAGE, prepend, written, type Held } from "../lib/transcript";

/** A number above every sequence number: "the newest, ending at the end of the record". */
const END = Number.MAX_SAFE_INTEGER;
/** How many pages are followed forward from the last sequence number before the newest are read from the end instead. */
const FOLLOW = 4;
/** How often a run in view is read when nothing changed: well inside the time the Governor remembers a reader for. */
const KEEP_MS = 10_000;

export interface Transcript {
  readonly held: Accessor<Held>;
  /** The message being written now, as far as it has got; never part of what is held, gone when the record holds the message. */
  readonly writing: Accessor<string | undefined>;
  /** Nothing has been read yet. */
  readonly loading: Accessor<boolean>;
  /** The last read failed (an answer from the Governor, or none). */
  readonly failed: Accessor<ApiFailure | undefined>;
  /** The stream of changes is not open: what shows is the last read, which a pulse keeps current. */
  readonly reconnecting: Accessor<boolean>;
  readonly retry: () => void;
  /** Reads the page of events before the first held. */
  readonly earlier: () => Promise<void>;
}

/**
 * The events of one attempt as they come: read once from the end of the record, then again from the last sequence number each time the
 * workspace changes (the one live connection of data/live.ts, at most once a second) until the attempt has ended and one last read has
 * taken the rest. The window is bounded, and the record is never written: closing the page changes nothing about the work.
 */
export function useTranscript(attempt: Accessor<Pick<Attempt, "id" | "taskId" | "state">>, open: Accessor<boolean>): Transcript {
  const place = usePlace();
  // Nothing is read for a tab nobody sees or a run whose part is closed: each viewer would otherwise cost the Governor a read a second.
  const [visible, setVisible] = createSignal(typeof document === "undefined" || document.visibilityState !== "hidden");
  const onVisible = (): void => { setVisible(document.visibilityState !== "hidden"); };
  if (typeof document !== "undefined") { document.addEventListener("visibilitychange", onVisible); onCleanup(() => { document.removeEventListener("visibilitychange", onVisible); }); }
  const [held, setHeld] = createSignal<Held>(nothing);
  const [draft, setDraft] = createSignal<AttemptDraft | undefined>(undefined);
  const [loaded, setLoaded] = createSignal(false);
  const [done, setDone] = createSignal(false);
  let running: Promise<number> | undefined;
  const ask = (input: { after?: number; before?: number; limit: number }) => query("task.events", { workspaceId: place.id(), taskId: attempt().taskId, attemptId: attempt().id, ...input });
  const read = async (): Promise<number> => {
    // Whether the attempt had ended before this read began: everything it ever said was already recorded, so this read is the last.
    const ended = attempt().state !== "running";
    if (!loaded()) {
      const page = await ask({ before: END, limit: PAGE });
      setHeld(latest(page.events, page.more));
      setDraft(page.draft);
      setLoaded(true);
    } else {
      // From the last sequence number page by page: what came while nobody read is all shown. Only a gap too large to follow reads the newest again.
      let page = await ask({ after: after(held()), limit: PAGE });
      for (let pages = 1; page.more && pages < FOLLOW; pages += 1) { setHeld(append(held(), page.events)); page = await ask({ after: after(held()), limit: PAGE }); }
      if (page.more) { const end = await ask({ before: END, limit: PAGE }); setHeld(latest(end.events, end.more)); setDraft(end.draft); }
      else { setHeld(append(held(), page.events)); setDraft(page.draft); }
    }
    if (ended) setDone(true);
    // The run ended while this read was under way: what it said last may have been recorded after this read began, so read once more.
    else if (attempt().state !== "running") return read();
    return after(held());
  };
  const live = useLive(
    // A part closed and never opened reads nothing; one that was read and has since ended is read once more, closed or not.
    () => (done() || !visible() || !(open() || (loaded() && attempt().state !== "running")) ? undefined : `${attempt().id}`),
    () => (running ??= read().finally(() => { running = undefined; })),
    () => place.id(),
  );
  // A page that sees a run read it every so often even when nothing changes: that is how the Governor knows a draft has a reader (attempts/drafts.ts).
  createEffect(() => { if (attempt().state !== "running" || !visible() || !open()) return; const timer = setInterval(() => live.refetch(), KEEP_MS); onCleanup(() => clearInterval(timer)); });
  // An attempt seen to end is read once more: the read that was under way may have begun before its last events were recorded.
  createEffect(on(() => attempt().state !== "running", (ended) => { if (ended && !done()) live.refetch(); }, { defer: true }));
  return {
    held, writing: createMemo(() => (attempt().state === "running" ? written(held(), draft()) : undefined)), loading: () => !loaded() && live.error() === undefined, failed: live.error,
    reconnecting: () => link() !== "live" && loaded(), retry: live.refetch,
    async earlier() {
      const first = before(held());
      if (first === undefined) return;
      const page = await ask({ before: first, limit: PAGE });
      setHeld(prepend(held(), page.events, page.more));
    },
  };
}
