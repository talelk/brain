import { createMemo, createRenderEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { QueryOutputs, QueryRequest } from "@brain/contracts";
import { ApiFailure, query, useQuery } from "./api";

/** The queries that answer a page and the cursor of the page after it (docs/architecture.md section 10, "Long lists"). */
export type PagedQuery = "memory.list" | "workspace.files" | "members.list" | "secrets.list" | "tokens.list";
type Page<T extends PagedQuery> = QueryOutputs[T];
export type PagedAsk<T extends PagedQuery> = Omit<QueryRequest<T>, "cursor" | "limit">;

export interface Paged<T extends PagedQuery> {
  /** The first page, kept fresh: what only it carries (counts, proposals, folders) is read from it. */
  readonly head: Accessor<Page<T> | undefined>;
  /** The first page of the question before while this one's is on its way, so that what shows it (a search box) is not torn down by a keystroke. */
  readonly kept: Accessor<Page<T> | undefined>;
  /** Every page held, the first first. */
  readonly pages: Accessor<readonly Page<T>[]>;
  readonly hasMore: Accessor<boolean>;
  /** What is held answers the question before this one, until the answer to this one arrives. */
  readonly stale: Accessor<boolean>;
  readonly busy: Accessor<boolean>;
  readonly error: Accessor<ApiFailure | undefined>;
  readonly loadMore: () => void;
  readonly refetch: () => void;
}

const SETTLE_MS = 800;

/**
 * A list read a page at a time by cursor, as a person scrolls or presses "Show more". Another question is another list. While the first page
 * stands the pages after it stay; when it changes they are read again, as many as were held, so that what moved is shown where it is now.
 */
export function createPaged<T extends PagedQuery>(type: T, ask: Accessor<PagedAsk<T> | undefined>, size: { readonly head: number; readonly page: number }): Paged<T> {
  const first = useQuery(type, (() => { const asked = ask(); return asked ? { ...asked, limit: size.head } : undefined; }) as Accessor<QueryRequest<T> | undefined>);
  const key = createMemo(() => JSON.stringify(ask() ?? null));
  const [more, setMore] = createSignal<readonly Page<T>[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal<ApiFailure>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const fail = (reason: unknown): void => { setFailed(reason instanceof ApiFailure ? reason : new ApiFailure("INTERNAL", String(reason))); };
  const nextOf = (page: Page<T> | undefined): string | null => (page as { next: string | null } | undefined)?.next ?? null;
  // Another question keeps the list of the one before until its first page arrives.
  const pages = createMemo((last: readonly Page<T>[] | undefined): readonly Page<T>[] => { const head = first.data(); return head ? [head, ...more()] : (last ?? []); }, undefined);
  const next = (): string | null => nextOf(pages().at(-1));
  const kept = createMemo((held: Page<T> | undefined) => first.data() ?? held, undefined);
  createRenderEffect(on(key, () => { clearTimeout(timer); setMore([]); setFailed(undefined); }, { defer: true }));
  const loadMore = (): void => {
    const cursor = next();
    const asked = ask();
    if (busy() || cursor === null || !asked || first.data() === undefined) return;
    const mine = key();
    setBusy(true);
    query(type, { ...asked, limit: size.page, cursor } as QueryRequest<T>).then((page) => { if (mine === key()) setMore((had) => [...had, page as Page<T>]); }, fail).finally(() => setBusy(false));
  };
  createRenderEffect(on(() => first.data(), (now, was) => {
    const held = more().length;
    if (!now || !was || held === 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const asked = ask();
      const mine = key();
      if (!asked) return;
      const read = async (): Promise<Page<T>[]> => {
        const found: Page<T>[] = [];
        let cursor = nextOf(now);
        while (cursor !== null && found.length < held && mine === key()) {
          const page = (await query(type, { ...asked, limit: size.page, cursor } as QueryRequest<T>)) as Page<T>;
          found.push(page);
          cursor = nextOf(page);
        }
        return found;
      };
      read().then((fresh) => { if (mine === key()) setMore(fresh); }, () => undefined);
    }, SETTLE_MS);
  }, { defer: true }));
  return { head: first.data, kept, pages, hasMore: () => next() !== null, stale: () => first.data() === undefined && pages().length > 0, busy, error: () => failed() ?? first.error(), loadMore, refetch: () => { setFailed(undefined); first.refetch(); } };
}
