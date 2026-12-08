import { createMemo, createRenderEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { QueryOutputs, QueryRequest, TaskSummary } from "@brain/contracts";
import { ApiFailure, query, useQuery } from "../../data/api";

/** The goals of one question, read a page at a time as a list is scrolled, and kept fresh (docs/architecture.md section 10, "Long lists"). */
export type GoalAsk = Omit<QueryRequest<"tasks.list">, "cursor" | "limit">;
type Answer = QueryOutputs["tasks.list"];

/** A goal of the list, and the group it is listed under (a state, a Play or an agent; "" where the list has none). */
export interface Row { readonly task: TaskSummary; readonly group: string }
/** What a list holds when a person leaves it, to give back when they return. */
export interface Held { readonly rows: readonly Row[]; readonly next: string | null; readonly counts: Answer["counts"] | undefined; readonly total: number | undefined }

/** The first page, and the pages after it. A later page is read by the cursor the one before it gave. */
const HEAD = 50;
const PAGE = 100;
/** The most rows asked in one read when the rows held are read again. */
const REREAD = 200;
const SETTLE_MS = 1500;

export interface Feed {
  readonly rows: Accessor<readonly Row[]>;
  readonly counts: Accessor<Answer["counts"] | undefined>;
  readonly total: Accessor<number | undefined>;
  /** The list goes on beyond the rows. */
  readonly hasMore: Accessor<boolean>;
  /** A page is on its way. */
  readonly busy: Accessor<boolean>;
  /** What is shown is of the question before this one, until the answer to this one arrives. */
  readonly stale: Accessor<boolean>;
  /** There is something to show: an answer, or a list that was held. */
  readonly ready: Accessor<boolean>;
  readonly error: Accessor<ApiFailure | undefined>;
  readonly loadMore: () => void;
  readonly refetch: () => void;
  /** What a list is left with, for `Held`. */
  readonly held: () => Held;
}

/** The counts come with the first page only; the pages after it, and the refresh, do not ask for them again. */
const pageOfAsk = (asked: GoalAsk): GoalAsk => { const { counts, ...rest } = asked; return counts === undefined ? asked : rest; };
const unique = (rows: readonly Row[]): Row[] => {
  const seen = new Set<string>();
  return rows.filter((row) => { if (seen.has(row.task.id)) return false; seen.add(row.task.id); return true; });
};
const rowsOf = (answer: Answer): Row[] => answer.tasks.map((task, index) => ({ task, group: answer.groups?.[index] ?? "" }));

export function createFeed(ask: Accessor<GoalAsk | undefined>, from?: Held): Feed {
  const head = useQuery("tasks.list", () => { const asked = ask(); return asked ? { ...asked, limit: HEAD } : undefined; });
  const key = (): string => JSON.stringify(ask() ?? null);
  /** The pages after the first, and where the next begins. */
  const [extra, setExtra] = createSignal<{ rows: readonly Row[]; next: string | null } | undefined>(from ? { rows: from.rows, next: from.next } : undefined);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal<ApiFailure>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  // Another question is another list.
  createRenderEffect(on(key, () => { clearTimeout(timer); setExtra(undefined); setFailed(undefined); }, { defer: true }));
  const combined = createMemo((last: readonly Row[] | undefined) => {
    const answered = head.data();
    if (!answered && !extra()) return last ?? [];
    return unique([...(answered ? rowsOf(answered) : []), ...(extra()?.rows ?? [])]);
  }, undefined);
  const next = (): string | null => (extra() ? extra()?.next ?? null : head.data()?.next ?? null);
  const fail = (reason: unknown): void => { setFailed(reason instanceof ApiFailure ? reason : new ApiFailure("INTERNAL", String(reason))); };
  const loadMore = (): void => {
    const cursor = next();
    const asked = ask();
    if (busy() || cursor === null || !asked) return;
    const mine = key();
    setBusy(true);
    setFailed(undefined);
    query("tasks.list", { ...pageOfAsk(asked), limit: PAGE, cursor }).then((page) => {
      if (mine === key()) setExtra((had) => ({ rows: [...(had?.rows ?? []), ...rowsOf(page)], next: page.next }));
    }, fail).finally(() => setBusy(false));
  };
  // When the first page changes while more is read, every row read is read again, 200 at a time, so that a goal that moved is shown where it is
  // now wherever it stood in the list.
  createRenderEffect(on(() => head.data(), (answer) => {
    const had = extra();
    if (!answer || !had) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const asked = ask();
      const mine = key();
      if (!asked) return;
      const upto = Math.max(HEAD, combined().length);
      const read = async (): Promise<{ rows: Row[]; next: string | null }> => {
        const rows: Row[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = await query("tasks.list", { ...pageOfAsk(asked), limit: Math.min(REREAD, Math.max(HEAD, upto - rows.length)), ...(cursor ? { cursor } : {}) });
          rows.push(...rowsOf(page));
          if (rows.length >= upto || page.next === null || mine !== key()) return { rows, next: page.next };
          cursor = page.next;
        }
      };
      read().then((fresh) => { if (mine === key()) setExtra(fresh); }, () => undefined);
    }, SETTLE_MS);
  }, { defer: true }));
  const stale = (): boolean => head.data() === undefined && extra() === undefined && combined().length > 0;
  return {
    rows: combined, counts: () => head.data()?.counts ?? from?.counts, total: () => head.data()?.total ?? from?.total, hasMore: () => next() !== null, busy, stale, ready: () => head.data() !== undefined || combined().length > 0,
    error: () => failed() ?? head.error(), loadMore, refetch: () => { setFailed(undefined); head.refetch(); },
    held: () => ({ rows: combined(), next: next(), counts: head.data()?.counts ?? from?.counts, total: head.data()?.total ?? from?.total }),
  };
}
