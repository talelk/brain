import { createEffect, createMemo, createRenderEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import type { Inbox, InboxItem } from "@brain/contracts";
import { ApiFailure, askFirst, query, useAnswered } from "../data/api";
import { PlaceProvider, useSession } from "../data/session";
import { t, tn } from "../i18n";
import { hrefOf } from "../lib/destinations";
import { ago, dateTime, titleOf } from "../lib/format";
import { filterOf, FILTERS, groupId, groupOf, GROUPS, itemTitle, KIND_WORD, kindsOf, serverGroup, stepOfItem, type Filter, type Group } from "../lib/inbox";
import { density } from "../lib/density";
import { Decided, DecisionFrame, MemoryDecision, TaskDecision } from "../components/Decision";
import { ItemLabel, ItemSummary } from "../components/InboxItems";
import { scaled, Windowed, type WindowedList } from "../components/work/Windowed";
import { Count } from "../components/ui/StateWord";
import { Page } from "../components/ui/Page";
import { Digest } from "../components/Digest";
import { Empty, Failure, Loading, NoMatch } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { Turn } from "../components/ui/Thread";

/** Where the list and the decision stand side by side: the page's own place is this wide. */
const SIDE_BY_SIDE = 1000;
const PAGE_SIZE = 100;
/** The next page is read when the list is drawn this near its end. */
const NEAR = 30;
const HEADING_PX = scaled(36);
/** The height of a row (its card and the gap below it) by density: every item of a windowed list has a height the list knows. */
const rowPx = (): number => scaled(density() === "compact" ? 68 : 100);
const DAY_MS = 86_400_000;

/** What the list holds: the rows read so far, how many there are, and of which question. */
type Shown = Inbox & { readonly of: string; /** The grouping its rows were asked with, which is the one their headings follow. */ readonly by: Group };

/**
 * The decisions of the filter, the words and the grouping asked: the first page and every page after it as far as it was read, read again
 * together when anything changes, and the next page appended as the list nears its end.
 */
function useDecisions(workspaceId: () => string | undefined, filter: () => Filter, search: () => string, group: () => Group) {
  const ask = (cursor: string | undefined) => {
    const kind = kindsOf(filter());
    const by = serverGroup(group());
    return { ...(workspaceId() ? { workspaceId: workspaceId() as string } : {}), ...(kind ? { kind: [...kind] } : {}), ...(search() !== "" ? { search: search() } : {}), ...(by ? { group: by } : {}), ...(cursor ? { cursor } : {}), limit: PAGE_SIZE };
  };
  const key = (): string => JSON.stringify(ask(undefined));
  /** How many pages the list holds, as a live read goes as far. */
  let wanted = 1;
  createRenderEffect(on(key, () => { wanted = 1; }, { defer: true }));
  const loaded = useAnswered(key, async (have) => {
    const of = key();
    const by = group();
    const head = await askFirst("inbox", ask(undefined), have);
    if (head === "unchanged") return "unchanged";
    let answer = head.output;
    const items = [...answer.items];
    let groups = { ...answer.groups };
    for (let page = 1; page < wanted && answer.next !== null; page += 1) {
      answer = await query("inbox", ask(answer.next));
      items.push(...answer.items);
      groups = { ...groups, ...answer.groups };
    }
    return { output: { ...answer, items, groups, of, by } satisfies Shown, name: head.name };
  }, workspaceId);
  /** While another question is on its way, what was shown stays. */
  const [shown, setShown] = createSignal<Shown>();
  createRenderEffect(() => { const fresh = loaded.data(); if (fresh) setShown(fresh); });
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal<ApiFailure>();
  const loadMore = (): void => {
    const held = shown();
    if (busy() || !held?.next || held.of !== key()) return;
    setBusy(true);
    setFailed(undefined);
    wanted += 1;
    query("inbox", ask(held.next)).then((page) => {
      setShown((now) => (now && now.of === held.of ? { ...page, items: [...now.items, ...page.items], groups: { ...now.groups, ...page.groups }, of: now.of, by: now.by } : now));
    }, (reason: unknown) => { wanted -= 1; setFailed(reason instanceof ApiFailure ? reason : new ApiFailure("INTERNAL", String(reason))); }).finally(() => setBusy(false));
  };
  return { data: shown, stale: () => shown() !== undefined && shown()?.of !== key(), error: () => failed() ?? loaded.error(), busy, loadMore, refetch: () => { setFailed(undefined); loaded.refetch(); } };
}

/** One entry of the list: a heading, or a decision. */
type Entry =
  | { readonly kind: "heading"; readonly key: string; readonly name: string; readonly count: number | undefined }
  | { readonly kind: "row"; readonly key: string; readonly item: InboxItem; readonly place: number };

function Row(props: { item: InboxItem; place: number; of: number; chosen: boolean; where: boolean; onChoose: (keyboard: boolean) => void }): JSX.Element {
  const item = (): InboxItem => props.item;
  const soon = (): boolean => item().dueAt !== null && (item().dueAt as number) - Date.now() <= DAY_MS;
  return (
    <li class="inbox-item" style={{ height: `${rowPx()}px` }} aria-posinset={props.place} aria-setsize={props.of}>
      <button type="button" class="inbox-row" aria-current={props.chosen ? "true" : undefined} data-key={item().key} data-kind={item().kind} onClick={(event) => props.onChoose(event.detail === 0)}>
        <span class="flex w-full min-w-0 items-center gap-2">
          <ItemLabel item={item()} />
          <span class="min-w-0 flex-1 truncate t-meta text-ink-3">
            <Show when={props.where}><bdi>{item().workspace.name}</bdi></Show>
            <Show when={props.where && stepOfItem(item())}> · </Show>
            <Show when={stepOfItem(item())}>{(step) => <bdi>{titleOf(step())}</bdi>}</Show>
          </span>
          <Show when={item().dueAt} fallback={<time class="shrink-0 t-meta text-ink-3" datetime={new Date(item().since).toISOString()}>{ago(item().since)}</time>}>{(due) => <time class={`shrink-0 t-meta ${soon() ? "font-semibold text-needs-text" : "text-ink-3"}`} datetime={new Date(due()).toISOString()}>{t("inbox.due", { when: dateTime(due()) })}</time>}</Show>
        </span>
        <span class="page-start w-full truncate t-read font-medium text-ink" dir="auto">{itemTitle(item())}</span>
        <Show when={density() === "comfortable"}><span class="flex w-full min-w-0 flex-col"><ItemSummary item={item()} /></span></Show>
      </button>
    </li>
  );
}

/** One decision in full: the goal and the step it is asked in, how long it has waited, the decision itself and the way to the goal. */
function Detail(props: { item: InboxItem; onBack: (() => void) | undefined }): JSX.Element {
  const session = useSession();
  const navigate = useNavigate();
  const item = (): InboxItem => props.item;
  const workspace = () => session.workspaces().find((one) => one.id === item().workspace.id);
  const base = (): string => `/w/${item().workspace.slug}`;
  const goalHref = (): string | undefined => { const task = item().task; return task ? `${base()}/tasks/${task.rootId}${task.id === task.rootId || item().kind === "memory" ? "" : `?link=${task.id}`}` : undefined; };
  return (
    <article class="flex min-w-0 flex-col gap-4" aria-labelledby="inbox-goal" data-testid="inbox-detail">
      <Show when={props.onBack}>{(back) => <div><Button variant="ghost" size="md" iconLeft="lucide-arrow-left" class="rtl:[&>span:first-child]:rotate-180" onClick={back()}>{t("inbox.back")}</Button></div>}</Show>
      <header class="flex flex-col gap-1">
        <h2 id="inbox-goal" tabindex="-1" class="page-start t-title text-ink outline-none [overflow-wrap:anywhere]" dir="auto">{itemTitle(item())}</h2>
        <p class="flex flex-wrap items-center gap-x-3 gap-y-1 t-meta text-ink-3">
          <span><bdi>{item().workspace.name}</bdi></span>
          <Show when={stepOfItem(item())}>{(step) => <span><bdi>{titleOf(step())}</bdi></span>}</Show>
          <span>{t("inbox.since", { when: ago(item().since) })}</span>
          <Show when={item().dueAt}>{(due) => <span class="font-semibold text-ink-2">{t("inbox.due", { when: dateTime(due()) })}</span>}</Show>
          <Show when={goalHref()}>{(href) => <A class="link ms-auto t-text font-medium" href={href()}>{t(item().kind === "memory" ? "memory.proposal.task" : "inbox.openGoal")}</A>}</Show>
        </p>
      </header>
      <Show when={workspace()}>
        {(summary) => (
          <ol class="thread" aria-label={t("inbox.stream")}>
          <Turn role="decision" label={t("inbox.brain")}>
          <PlaceProvider summary={() => workspace() ?? summary()}>
            <Show when={item().kind === "memory" && item().proposal} fallback={
              <Show when={item().task}>{(task) => <TaskDecision workspaceId={item().workspace.id} role={item().workspace.role} task={task()} onSelect={(id) => navigate(`${base()}/tasks/${task().rootId}?link=${id}`)} />}</Show>
            }>
              {(proposal) => (
                <Decided id={proposal().id} pause={{ id: `memory:${proposal().id}`, reason: "memory", message: t("need.memory") }} explain={item().task ? { goal: item().task?.rootId as string, need: `${t("need.memory")}: ${proposal().title}` } : undefined}>
                  <DecisionFrame title={t("need.memory")} mine>
                    <MemoryDecision workspaceId={item().workspace.id} role={item().workspace.role} proposal={proposal()} goalTo={(id) => `${base()}/tasks/${id}`} />
                  </DecisionFrame>
                </Decided>
              )}
            </Show>
          </PlaceProvider>
          </Turn>
          </ol>
        )}
      </Show>
    </article>
  );
}

/** What is said where nothing waits: what is under way meanwhile, and what waits for someone else. */
function Nothing(props: { forOthers: number; slug: string | undefined; kind: boolean; words: boolean; onAll: () => void }): JSX.Element {
  const session = useSession();
  const running = (): number => (session.overview.data()?.workspaces ?? []).filter((workspace) => props.slug === undefined || workspace.slug === props.slug).reduce((sum, workspace) => sum + workspace.running, 0);
  return (
    <div class="flex flex-col gap-3">
      <Show when={!props.kind && !props.words} fallback={<NoMatch title={props.words ? t("inbox.empty.search") : t("inbox.empty.filtered")} description={props.words ? t("inbox.empty.search.text") : undefined} count={(props.kind ? 1 : 0) + (props.words ? 1 : 0)} onClear={props.onAll} label={t("inbox.filter.all.show")} />}>
        <Empty bordered icon="lucide-inbox" title={t("inbox.empty")} description={running() > 0 ? tn("inbox.running", running()) : t("inbox.empty.text")} action={<Button variant="outline" size="md" route={hrefOf("work", props.slug)}>{t("inbox.empty.action")}</Button>} />
      </Show>
      <Show when={props.forOthers > 0}><p class="text-center t-text text-ink-3" data-testid="inbox-others">{tn("inbox.others", props.forOthers)}</p></Show>
    </div>
  );
}

function Decisions(props: { workspaceId: string | undefined; slug: string | undefined; name: string | undefined }): JSX.Element {
  const [search, setSearch] = useSearchParams<{ item?: string; show?: string; q?: string; group?: string }>();
  const filter = (): Filter => filterOf(search.show);
  const group = (): Group => groupOf(search.group);
  const words = (): string => (search.q ?? "").trim();
  const inbox = useDecisions(() => props.workspaceId, filter, words, group);
  const items = (): readonly InboxItem[] => inbox.data()?.items ?? [];
  const total = (): number => inbox.data()?.total ?? 0;
  const found = (): number => inbox.data()?.found ?? 0;
  const [width, setWidth] = createSignal(0);
  const wide = (): boolean => width() >= SIDE_BY_SIDE;
  let frame: HTMLDivElement | undefined;
  onMount(() => {
    const watch = new ResizeObserver((entries) => { const now = Math.round(entries[0]?.contentRect.width ?? 0); if (now > 0) setWidth(now); });
    if (frame) watch.observe(frame);
    onCleanup(() => watch.disconnect());
  });
  /** The decision the last press of a key moved to, ahead of the address and the focus, which follow a little later: the next press goes on from it. */
  let here: string | undefined;
  createRenderEffect(on(() => inbox.data()?.of, () => { here = undefined; }, { defer: true }));
  const choose = (key: string | undefined, replace = true): void => { here = undefined; setSearch({ item: key }, { replace, scroll: false }); };
  const chosen = createMemo((): InboxItem | undefined => items().find((item) => item.key === search.item));
  /** Where the chosen item stood, so that the next one takes its place once it is decided. */
  let stood: { key: string; at: number } | undefined;
  createEffect(() => {
    const list = inbox.data()?.items;
    if (!list || inbox.stale()) return;
    const key = search.item;
    const at = list.findIndex((item) => item.key === key);
    if (key !== undefined && at >= 0) { stood = { key, at }; return; }
    // Decided: on to the one that now stands where it stood.
    if (key !== undefined && stood?.key === key) { choose(list[Math.min(stood.at, list.length - 1)]?.key); return; }
    // A link to an item further down the list brings the pages up to it.
    if (key !== undefined && inbox.data()?.next) { inbox.loadMore(); return; }
    // Side by side there is always one to read: the first, kept in the address so that a newer one does not take its place.
    if (key === undefined && wide() && list.length > 0) choose(list[0]?.key);
  });
  /** A link to something that waits no more. */
  const gone = (): boolean => search.item !== undefined && inbox.data() !== undefined && !inbox.stale() && !inbox.data()?.next && !chosen() && stood?.key !== search.item;

  // --- the entries: headings and decisions, each of a height the list knows ---
  const entries = createMemo((): readonly Entry[] => {
    const by = inbox.data()?.by ?? group();
    const counts = inbox.data()?.groups ?? {};
    const out: Entry[] = [];
    const soon = Date.now() + DAY_MS;
    const due = (item: InboxItem): boolean => item.dueAt !== null && item.dueAt <= soon;
    const headed = by !== "urgency" || items().some(due);
    // A goal that holds one decision gets no heading: the card under it says the same words.
    let last: string | undefined;
    let place = 0;
    for (const item of items()) {
      const id = by === "urgency" ? (due(item) ? "due" : "waiting") : groupId(item, by);
      if (headed && id !== last) {
        last = id;
        if (by === "goal" && counts[id] === 1) { out.push({ kind: "row", key: item.key, item, place: (place += 1) }); continue; }
        const name = by === "urgency" ? t(`inbox.group.${id as "due" | "waiting"}`) : by === "workspace" ? item.workspace.name : by === "goal" ? itemTitle(item) : t(KIND_WORD[item.kind]);
        out.push({ kind: "heading", key: `group:${id}`, name, count: by === "urgency" ? undefined : counts[id] });
      }
      out.push({ kind: "row", key: item.key, item, place: (place += 1) });
    }
    return out;
  });
  const height = (entry: Entry): number => (entry.kind === "heading" ? HEADING_PX : rowPx());
  const indexOf = (key: string): number => entries().findIndex((entry) => entry.key === key);

  // --- the keys ---
  let list: WindowedList | undefined;
  const [near, setNear] = createSignal(false);
  // What was near the end of another list says nothing of this one: the list drawn for it says so again.
  createRenderEffect(on(() => inbox.data()?.of, () => setNear(false), { defer: true }));
  createEffect(() => { if (near() && inbox.data()?.next && !inbox.busy() && !inbox.error() && !inbox.stale()) inbox.loadMore(); });
  // A link to an item brings the list to it, once it is drawn.
  let shownTo: string | undefined;
  createEffect(() => {
    const key = search.item;
    const at = key === undefined ? -1 : indexOf(key);
    if (key === undefined) shownTo = undefined;
    else if (at >= 0 && shownTo !== key) {
      shownTo = key;
      queueMicrotask(() => list?.reveal(at));
      // A list not laid out yet, or rows that changed height while a loaded machine paints slowly, may leave the item outside what is
      // drawn: it is brought again at each painted frame until it is drawn, for sixty frames at most.
      let frames = 60;
      const again = (): void => void requestAnimationFrame(() => {
        if (search.item !== key || frame?.querySelector(`[data-key="${CSS.escape(key)}"]`)) return;
        const now = indexOf(key);
        if (now >= 0) list?.reveal(now);
        if ((frames -= 1) > 0) again();
      });
      again();
    }
  });
  const focusRow = (key: string): void => { queueMicrotask(() => { if (here !== undefined && here !== key) return; const row = frame?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`); row?.focus({ preventScroll: true }); }); };
  const focusDetail = (): void => { queueMicrotask(() => requestAnimationFrame(() => frame?.querySelector<HTMLElement>("#inbox-goal")?.focus())); };
  let waits: string | undefined;
  /** The presses of J that came while the next page was on its way: each is made when it lands, none is lost. */
  let owed = 0;
  /** J and K (and the arrows, within the list) move from one decision to the next; Enter opens it. Nothing decides with one key. Answers the decision it moved to, none while it waits for a page. */
  const move = (step: 1 | -1, from: string | undefined): string | undefined => {
    const at = items().findIndex((item) => item.key === from);
    // Past the last one read, the next page is read and the move is made when it arrives.
    if (at + step >= items().length && step === 1 && inbox.data()?.next && at >= 0) { waits ??= from; owed += 1; inbox.loadMore(); return undefined; }
    const next = items()[at < 0 ? 0 : Math.max(0, Math.min(items().length - 1, at + step))];
    if (!next) return undefined;
    if (wide() || search.item !== undefined) choose(next.key);
    here = next.key;
    if (wide() || search.item === undefined) { list?.reveal(indexOf(next.key)); focusRow(next.key); }
    return next.key;
  };
  createEffect(on(() => items().length, () => {
    let from = waits;
    let steps = owed;
    waits = undefined;
    owed = 0;
    while (from !== undefined && steps > 0) {
      const to = move(1, from);
      steps -= 1;
      if (to === undefined) { owed += steps; break; }
      from = to;
    }
  }, { defer: true }));
  const keys = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || target.closest("input,textarea,select,[contenteditable],[role=dialog],[role=menu],[role=listbox]")) return;
    const inList = target.closest("[data-inbox-list]") !== null;
    const step = event.key === "j" || (event.key === "ArrowDown" && inList) ? 1 : event.key === "k" || (event.key === "ArrowUp" && inList) ? -1 : 0;
    if (step !== 0 && items().length > 0) {
      event.preventDefault();
      move(step, here !== undefined && indexOf(here) >= 0 ? here : inList ? target.closest<HTMLElement>("[data-key]")?.dataset["key"] : search.item);
    } else if (event.key === "Enter" && (target === document.body || target.id === "app-shell-content") && (search.item ?? items()[0]?.key)) {
      event.preventDefault();
      if (search.item === undefined) choose(items()[0]?.key, false);
      focusDetail();
    } else if (event.key === "/" && !inList && (target === document.body || target.id === "app-shell-content" || target.closest("[data-inbox-frame]"))) {
      const field = frame?.querySelector<HTMLElement>("input[type=search]");
      if (field) { event.preventDefault(); field.focus(); }
    }
  };
  onMount(() => { document.addEventListener("keydown", keys); onCleanup(() => document.removeEventListener("keydown", keys)); });

  // --- the toolbar ---
  const count = (one: Filter): number => { const kinds = kindsOf(one); const counts = inbox.data()?.counts ?? {}; return kinds ? kinds.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0) : Object.values(counts).reduce((sum, n) => sum + n, 0); };
  const [typed, setTyped] = createSignal(search.q ?? "");
  let typing: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(typing));
  const type = (value: string): void => { setTyped(value); clearTimeout(typing); typing = setTimeout(() => setSearch({ q: value.trim() === "" ? undefined : value, item: undefined }, { replace: true, scroll: false }), 250); };
  const clear = (): void => { clearTimeout(typing); setTyped(""); stood = undefined; setSearch({ show: undefined, q: undefined, item: undefined }, { replace: true, scroll: false }); };
  const toolbar = (): JSX.Element => (
    <div class="flex w-full min-w-0 items-center gap-2 sm:ms-auto sm:w-auto" role="search">
      <div class="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
        <Icon name="lucide-search" class="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
        <TextInput size="md" type="search" class="[&_input]:ps-8" aria-label={t("inbox.search")} placeholder={t("inbox.search")} value={typed()} onInput={(event) => type(event.currentTarget.value)} />
      </div>
      <label class="flex shrink-0 items-center gap-1.5 t-meta text-ink-3">
        <span class="sr-only">{t("inbox.group")}</span>
        <select class="h-8 rounded-control border border-rule-2 bg-sheet py-1 pe-8 ps-2 t-text text-ink rtl:bg-[position:left_0.5rem_center]" title={t("inbox.group")} onChange={(event) => { stood = undefined; setSearch({ group: event.currentTarget.value === "urgency" ? undefined : event.currentTarget.value, item: undefined }, { replace: true, scroll: false }); }}>
          <For each={GROUPS}>{(value) => <option value={value} selected={group() === value}>{t(`inbox.by.${value}`)}</option>}</For>
        </select>
      </label>
    </div>
  );
  const list_ = (): JSX.Element => (
    <div class="flex min-w-0 flex-col gap-2" data-inbox-list data-testid="inbox-list">
      <div class={`min-w-0 transition-opacity ${inbox.stale() ? "opacity-60" : ""}`} aria-busy={inbox.stale()}>
        <Windowed items={entries()} key={(entry) => entry.key} height={height} label={t("nav.inbox")} class="inbox-list" ref={(api) => { list = api; }} onNear={(last) => setNear(last >= entries().length - 1 - NEAR)}>
          {(entry) => (
            <Switch>
              <Match when={(entry() as Extract<Entry, { kind: "row" }>).kind === "row" && (entry() as Extract<Entry, { kind: "row" }>)}>
                {(row) => <Row item={row().item} place={row().place} of={found()} chosen={wide() && search.item === row().item.key} where={props.workspaceId === undefined} onChoose={(keyboard) => { choose(row().item.key, wide()); if (keyboard || !wide()) focusDetail(); }} />}
              </Match>
              <Match when={(entry() as Extract<Entry, { kind: "heading" }>).kind === "heading" && (entry() as Extract<Entry, { kind: "heading" }>)}>
                {(heading) => (
                  <li class="group-heading" data-testid="inbox-group" style={{ height: `${HEADING_PX}px` }}>
                    <span class="min-w-0 truncate t-text font-semibold text-ink" dir="auto" role="heading" aria-level="2">{heading().name}</span>
                    <Count n={heading().count ?? 0} />
                  </li>
                )}
              </Match>
            </Switch>
          )}
        </Windowed>
      </div>
      <Failure error={inbox.error()} retry={inbox.loadMore} />
      <p class="flex flex-wrap items-center gap-x-4 t-meta text-ink-3">
        <span>{t("inbox.shown", { n: items().length, total: found() })}</span>
        <Show when={wide() && items().length > 1}><span aria-hidden="true"><Icon name="lucide-keyboard" class="me-1.5 inline size-4 align-[-2px]" />{t("inbox.keys")}</span></Show>
      </p>
    </div>
  );
  const detail = (back: (() => void) | undefined): JSX.Element => (
    <Show when={chosen()?.key} keyed fallback={
      <Show when={gone()}>
        <div class="flex flex-col items-start gap-3 rounded-card border border-dashed border-rule-2 p-5" role="status">
          <p class="t-text text-ink-2">{t("inbox.gone")}</p>
          <Button variant="outline" size="md" onClick={() => choose(wide() ? items()[0]?.key : undefined)}>{t("inbox.back")}</Button>
        </div>
      </Show>
    }>
      {(key) => {
        // What was shown stays while the next one is chosen.
        const item = createMemo((before: InboxItem) => items().find((one) => one.key === key) ?? before, chosen() as InboxItem);
        return <Detail item={item()} onBack={back} />;
      }}
    </Show>
  );
  return (
    <Page width="list" title={t("nav.inbox")} text={`${total() > 0 ? `(${total()}) ` : ""}${t("nav.inbox")}${props.name ? ` · ${props.name}` : ""}`}
      description={props.name ? t("inbox.text.workspace", { name: props.name }) : t("inbox.text")}>
      <div ref={frame} class="min-w-0" data-inbox-frame onFocusIn={(event) => { const key = event.target.closest<HTMLElement>("[data-key]")?.dataset["key"]; if (key !== undefined && key !== here) here = undefined; }}>
        <Show when={inbox.data()} fallback={<Show when={inbox.error()} fallback={<Loading shape="table" />}><Failure error={inbox.error()} retry={inbox.refetch} /></Show>}>
          <Show when={search.item === undefined || wide() ? inbox.data()?.digest : undefined}>{(digest) => <Digest digest={digest()} />}</Show>
          <Show when={total() > 0 || filter() !== "all" || words() !== ""}>
            <div class="mb-3 flex flex-wrap items-center gap-2" role="group" aria-label={t("inbox.filter")}>
              <For each={FILTERS}>
                {(one) => (
                  <Show when={one === "all" || one === filter() || count(one) > 0}>
                    <button type="button" class="chip" aria-pressed={filter() === one} onClick={() => { stood = undefined; setSearch({ show: one === "all" ? undefined : one, item: undefined }, { replace: true, scroll: false }); }}>
                      {t(`inbox.filter.${one}`)}<span class="tabular text-ink-3">{count(one)}</span>
                    </button>
                  </Show>
                )}
              </For>
              <p class="sr-only" role="status">{tn("today.needs.count", found())}</p>
              {toolbar()}
            </div>
          </Show>
          <Show when={items().length > 0 || (search.item !== undefined && !wide())} fallback={<Nothing forOthers={inbox.data()?.forOthers ?? 0} slug={props.slug} kind={filter() !== "all"} words={words() !== ""} onAll={clear} />}>
            <Show when={wide()} fallback={<Show when={search.item !== undefined} fallback={list_()}>{detail(() => { const key = search.item; stood = undefined; choose(undefined); if (key !== undefined) requestAnimationFrame(() => requestAnimationFrame(() => { list?.reveal(indexOf(key)); focusRow(key); })); })}</Show>}>
              <div class="grid grid-cols-[24rem_minmax(0,1fr)] items-start gap-6">
                <div class="sticky top-0 flex h-[calc(100dvh-14rem)] min-h-80 flex-col">
                  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-windowed-box>{list_()}</div>
                </div>
                <div class="min-w-0">{detail(undefined)}</div>
              </div>
            </Show>
          </Show>
          <Show when={items().length > 0 && (inbox.data()?.forOthers ?? 0) > 0 && search.item === undefined}><p class="mt-4 t-meta text-ink-3" data-testid="inbox-others">{tn("inbox.others", inbox.data()?.forOthers ?? 0)}</p></Show>
        </Show>
      </div>
    </Page>
  );
}

/** Inbox: every decision that waits for the person, of every workspace they see or of one (docs/model.md, "The inbox"). */
export default function InboxScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  const session = useSession();
  const workspace = () => session.workspaces().find((one) => one.slug === params.slug);
  return (
    <Show when={params.slug ?? "*"} keyed>
      {(_scope) => <Decisions workspaceId={workspace()?.id} slug={workspace()?.slug} name={workspace()?.name} />}
    </Show>
  );
}
