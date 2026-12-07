import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Inbox, InboxItem } from "@brain/contracts";
import { query, useLive } from "../data/api";
import { PlaceProvider, useSession } from "../data/session";
import { t, tn } from "../i18n";
import { hrefOf } from "../lib/destinations";
import { ago, dateTime, titleOf } from "../lib/format";
import { filterOf, FILTERS, itemTitle, kindsOf, stepOfItem, type Filter } from "../lib/inbox";
import { Decided, DecisionFrame, MemoryDecision, TaskDecision } from "../components/Decision";
import { ItemLabel, ItemSummary } from "../components/InboxItems";
import { Keyed } from "../lib/keyed";
import { Page } from "../components/ui/Page";
import { Empty, Failure, Loading } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { Turn } from "../components/ui/Thread";

/** Where the list and the decision stand side by side: the page's own place is this wide. */
const SIDE_BY_SIDE = 1000;
const PAGE_SIZE = 50;

/** The decisions of the filter, as many pages as were asked for, read again together when anything changes. */
function useDecisions(workspaceId: () => string | undefined, filter: () => Filter, pages: () => number) {
  const key = (): string => `${workspaceId() ?? "*"}:${filter()}:${pages()}`;
  const loaded = useLive(key, async (): Promise<Inbox & { readonly of: string }> => {
    const kind = kindsOf(filter());
    const ask = (cursor: string | undefined) => query("inbox", { ...(workspaceId() ? { workspaceId: workspaceId() as string } : {}), ...(kind ? { kind: [...kind] } : {}), ...(cursor ? { cursor } : {}), limit: PAGE_SIZE });
    const of = `${workspaceId() ?? "*"}:${filter()}`;
    let answer = await ask(undefined);
    const items = [...answer.items];
    for (let page = 1; page < pages() && answer.next !== null; page += 1) {
      answer = await ask(answer.next);
      items.push(...answer.items);
    }
    return { ...answer, items, of };
  }, workspaceId);
  /** While more of the same list is on its way, what is shown stays. */
  const kept = createMemo<(Inbox & { readonly of: string }) | undefined>((before) => loaded.data() ?? (before?.of === `${workspaceId() ?? "*"}:${filter()}` ? before : undefined), undefined);
  return { data: kept, error: loaded.error, refetch: loaded.refetch };
}

function Row(props: { item: InboxItem; chosen: boolean; where: boolean; onChoose: (keyboard: boolean) => void }): JSX.Element {
  const item = (): InboxItem => props.item;
  return (
    <li>
      <button type="button" class="inbox-row" aria-current={props.chosen ? "true" : undefined} data-key={item().key} data-kind={item().kind} onClick={(event) => props.onChoose(event.detail === 0)}>
        <ItemLabel item={item()} />
        <span class="page-start line-clamp-2 t-read font-medium text-ink" dir="auto">{itemTitle(item())}</span>
        <ItemSummary item={item()} />
        <span class="flex min-w-0 flex-wrap gap-x-2 t-meta text-ink-3">
          <Show when={props.where}><span class="truncate"><bdi>{item().workspace.name}</bdi></span></Show>
          <Show when={stepOfItem(item())}>{(step) => <span class="truncate"><bdi>{titleOf(step())}</bdi></span>}</Show>
          <Show when={item().dueAt} fallback={<time datetime={new Date(item().since).toISOString()}>{ago(item().since)}</time>}>{(due) => <time datetime={new Date(due()).toISOString()}>{t("inbox.due", { when: dateTime(due()) })}</time>}</Show>
        </span>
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
function Nothing(props: { forOthers: number; slug: string | undefined; filtered: boolean; onAll: () => void }): JSX.Element {
  const session = useSession();
  const running = (): number => (session.overview.data()?.workspaces ?? []).filter((workspace) => props.slug === undefined || workspace.slug === props.slug).reduce((sum, workspace) => sum + workspace.running, 0);
  return (
    <div class="flex flex-col gap-3">
      <Show when={!props.filtered} fallback={<Empty bordered icon="lucide-filter-x" title={t("inbox.empty.filtered")} action={<Button variant="outline" size="md" onClick={props.onAll}>{t("inbox.filter.all.show")}</Button>} />}>
        <Empty bordered icon="lucide-inbox" title={t("inbox.empty")} description={running() > 0 ? tn("inbox.running", running()) : t("inbox.empty.text")} action={<Button variant="outline" size="md" route={hrefOf("work", props.slug)}>{t("inbox.empty.action")}</Button>} />
      </Show>
      <Show when={props.forOthers > 0}><p class="text-center t-text text-ink-3" data-testid="inbox-others">{tn("inbox.others", props.forOthers)}</p></Show>
    </div>
  );
}

function Decisions(props: { workspaceId: string | undefined; slug: string | undefined; name: string | undefined }): JSX.Element {
  const [search, setSearch] = useSearchParams<{ item?: string; show?: string }>();
  const filter = (): Filter => filterOf(search.show);
  const [pages, setPages] = createSignal(1);
  createEffect(on(filter, () => setPages(1), { defer: true }));
  const inbox = useDecisions(() => props.workspaceId, filter, pages);
  const items = (): readonly InboxItem[] => inbox.data()?.items ?? [];
  const [width, setWidth] = createSignal(0);
  const wide = (): boolean => width() >= SIDE_BY_SIDE;
  let frame: HTMLDivElement | undefined;
  onMount(() => {
    const watch = new ResizeObserver((entries) => { const now = Math.round(entries[0]?.contentRect.width ?? 0); if (now > 0) setWidth(now); });
    if (frame) watch.observe(frame);
    onCleanup(() => watch.disconnect());
  });
  const choose = (key: string | undefined, replace = true): void => setSearch({ item: key }, { replace, scroll: false });
  const chosen = createMemo((): InboxItem | undefined => items().find((item) => item.key === search.item));
  /** Where the chosen item stood, so that the next one takes its place once it is decided. */
  let stood: { key: string; at: number } | undefined;
  createEffect(() => {
    const list = inbox.data()?.items;
    if (!list) return;
    const key = search.item;
    const at = list.findIndex((item) => item.key === key);
    if (key !== undefined && at >= 0) { stood = { key, at }; return; }
    // Decided: on to the one that now stands where it stood.
    if (key !== undefined && stood?.key === key) { choose(list[Math.min(stood.at, list.length - 1)]?.key); return; }
    // A link to an item further down the list brings the pages up to it.
    if (key !== undefined && inbox.data()?.next) { setPages(pages() + 1); return; }
    // Side by side there is always one to read: the first, kept in the address so that a newer one does not take its place.
    if (key === undefined && wide() && list.length > 0) choose(list[0]?.key);
  });
  /** A link to something that waits no more. */
  const gone = (): boolean => search.item !== undefined && inbox.data() !== undefined && !inbox.data()?.next && !chosen() && stood?.key !== search.item;
  const focusDetail = (): void => { queueMicrotask(() => requestAnimationFrame(() => frame?.querySelector<HTMLElement>("#inbox-goal")?.focus())); };
  const focusRow = (key: string): void => { const row = frame?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`); row?.focus(); row?.scrollIntoView({ block: "nearest" }); };

  /** J and K (and the arrows, within the list) move from one decision to the next; Enter opens it. Nothing decides with one key. */
  const keys = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || target.closest("input,textarea,select,[contenteditable],[role=dialog],[role=menu],[role=listbox]")) return;
    const inList = target.closest("[data-inbox-list]") !== null;
    const step = event.key === "j" || (event.key === "ArrowDown" && inList) ? 1 : event.key === "k" || (event.key === "ArrowUp" && inList) ? -1 : 0;
    if (step !== 0 && items().length > 0) {
      event.preventDefault();
      const from = items().findIndex((item) => item.key === (inList ? target.closest<HTMLElement>("[data-key]")?.dataset["key"] : search.item));
      const next = items()[from < 0 ? 0 : Math.max(0, Math.min(items().length - 1, from + step))];
      if (!next) return;
      if (wide() || search.item !== undefined) choose(next.key);
      if (wide() || search.item === undefined) focusRow(next.key);
    } else if (event.key === "Enter" && (target === document.body || target.id === "app-shell-content") && (search.item ?? items()[0]?.key)) {
      event.preventDefault();
      if (search.item === undefined) choose(items()[0]?.key, false);
      focusDetail();
    }
  };
  onMount(() => { document.addEventListener("keydown", keys); onCleanup(() => document.removeEventListener("keydown", keys)); });

  const groups = (): ReadonlyArray<{ label: "inbox.group.due" | "inbox.group.waiting"; list: readonly InboxItem[] }> => {
    const soon = Date.now() + 86_400_000;
    const due = items().filter((item) => item.dueAt !== null && item.dueAt <= soon);
    const rest = items().filter((item) => !due.includes(item));
    return [{ label: "inbox.group.due" as const, list: due }, { label: "inbox.group.waiting" as const, list: rest }].filter((group) => group.list.length > 0);
  };
  const count = (one: Filter): number => { const kinds = kindsOf(one); const counts = inbox.data()?.counts ?? {}; return kinds ? kinds.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0) : (inbox.data()?.total ?? 0); };
  const total = (): number => inbox.data()?.total ?? 0;
  const list = (): JSX.Element => (
    <div class="flex min-w-0 flex-col gap-4" data-inbox-list data-testid="inbox-list">
      <For each={groups().map((group) => group.label)}>
        {(label) => (
          <section aria-labelledby={label.replaceAll(".", "-")}>
            <h2 id={label.replaceAll(".", "-")} class="mb-1.5 t-meta font-semibold text-ink-3">{t(label)}</h2>
            <ul class="flex flex-col gap-2">
              <Keyed each={groups().find((group) => group.label === label)?.list ?? []} by={(item) => item.key}>
                {(item) => <Row item={item()} chosen={wide() && search.item === item().key} where={props.workspaceId === undefined} onChoose={(keyboard) => { choose(item().key, wide()); if (keyboard || !wide()) focusDetail(); }} />}
              </Keyed>
            </ul>
          </section>
        )}
      </For>
      <Show when={inbox.data()?.next}><div><Button variant="outline" size="md" onClick={() => setPages(pages() + 1)}>{t("inbox.more")}</Button></div></Show>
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
      <div ref={frame} class="min-w-0">
        <Show when={inbox.data()} fallback={<Show when={inbox.error()} fallback={<Loading shape="table" />}><Failure error={inbox.error()} retry={inbox.refetch} /></Show>}>
          <Show when={total() > 0 || filter() !== "all"}>
            <div class="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label={t("inbox.filter")}>
              <For each={FILTERS}>
                {(one) => (
                  <Show when={one === "all" || one === filter() || count(one) > 0}>
                    <button type="button" class="chip" aria-pressed={filter() === one} onClick={() => { stood = undefined; setSearch({ show: one === "all" ? undefined : one, item: undefined }, { replace: true, scroll: false }); }}>
                      {t(`inbox.filter.${one}`)}<span class="tabular-nums text-ink-3">{count(one)}</span>
                    </button>
                  </Show>
                )}
              </For>
              <p class="sr-only" role="status">{tn("today.needs.count", total())}</p>
              <Show when={wide() && items().length > 1}><p class="ms-auto t-meta text-ink-3" aria-hidden="true"><Icon name="lucide-keyboard" class="me-1.5 inline size-3.5 align-[-2px]" />{t("inbox.keys")}</p></Show>
            </div>
          </Show>
          <Show when={items().length > 0 || (search.item !== undefined && !wide())} fallback={<Nothing forOthers={inbox.data()?.forOthers ?? 0} slug={props.slug} filtered={filter() !== "all"} onAll={() => setSearch({ show: undefined }, { replace: true })} />}>
            <Show when={wide()} fallback={<Show when={search.item !== undefined} fallback={list()}>{detail(() => { stood = undefined; choose(undefined); })}</Show>}>
              <div class="grid grid-cols-[22.5rem_minmax(0,1fr)] items-start gap-6">
                {list()}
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
