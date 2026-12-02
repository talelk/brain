import { createEffect, createMemo, createSignal, on, type Accessor } from "solid-js";
import type { Attempt, AttemptDraft } from "@brain/contracts";
import { type ApiFailure, query, useLive } from "./api";
import { link } from "./live";
import { usePlace } from "./session";
import { after, append, before, latest, nothing, PAGE, prepend, written, type Held } from "../lib/transcript";

/** A number above every sequence number: "the newest, ending at the end of the record". */
const END = Number.MAX_SAFE_INTEGER;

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
export function useTranscript(attempt: Accessor<Pick<Attempt, "id" | "taskId" | "state">>): Transcript {
  const place = usePlace();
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
      const page = await ask({ after: after(held()), limit: PAGE });
      // More than a page came while nobody read: the newest are read from the end, and what lies between stays in the record.
      if (page.more) { const end = await ask({ before: END, limit: PAGE }); setHeld(latest(end.events, end.more)); setDraft(end.draft); }
      else { setHeld(append(held(), page.events)); setDraft(page.draft); }
    }
    if (ended) setDone(true);
    return after(held());
  };
  const live = useLive(
    () => (done() ? undefined : `${attempt().id}`),
    () => (running ??= read().finally(() => { running = undefined; })),
    () => place.id(),
  );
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
