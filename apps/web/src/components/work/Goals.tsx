import { createEffect, createMemo, createRenderEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { A, useBeforeLeave, useLocation, useNavigate, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { ChainLink, TaskState, TaskSummary } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { useSession } from "../../data/session";
import { intlLocale, t, tn } from "../../i18n";
import { costOf, isolate, shownState } from "../../lib/format";
import { goalName } from "../../lib/said";
import { roleAtLeast, TASK_STATES } from "../../lib/model";
import { allVerified } from "../../lib/progress";
import { ConfirmButton, needText } from "../bits";
import { newGoalHref } from "../NewGoal";
import { startable } from "../../lib/home";
import { density } from "../../lib/density";
import { Ago } from "../ui/Ago";
import { Icon } from "../ui/Icon";
import { Empty, Failure, NoMatch, Ready } from "../ui/states";
import { Count, StateWord } from "../ui/StateWord";
import { done } from "../ui/toast";
import { createFeed, type GoalAsk, type Held, type Row } from "./feed";
import type { WorkScope } from "./scope";
import { scaled, Windowed, type WindowedList } from "./Windowed";

/** The goals of Work (docs/model.md, "Where things are in the app"; docs/architecture.md section 10, "Long lists"). */
const ATTENTION: ReadonlySet<TaskState> = new Set(["needs_you", "failed"]);
const OPEN: readonly TaskState[] = ["waiting", "ready", "running", "needs_you"];
/** The words searched for are sent once the person has stopped typing. */
const SETTLE_MS = 250;
/** How the goals are grouped: the state is the default; the first three are the Governor's, the day is the list's own. */
const GROUPS = ["state", "play", "agent", "day", "none"] as const;
type Group = (typeof GROUPS)[number];
const ORDERS = ["newest", "oldest"] as const;
/** A goal of no Play, or a goal with no step, in an address. */
const NO = "~";
/** The height of a group's heading, and of a row by density: every item has a height the list knows. */
const HEADING_PX = scaled(36);
const rowPx = (): number => scaled(density() === "compact" ? 40 : 56);
/** A choice among a few, as the app makes it. */
const PICK = "h-8 rounded-control border border-rule-2 bg-sheet py-1 pe-8 ps-2 t-text text-ink rtl:bg-[position:left_0.5rem_center]";
/** How many rows before the last one read the next page is asked for. */
const NEAR = 12;

type Item = { readonly kind: "heading"; readonly key: string; readonly group: string } | { readonly kind: "row"; readonly key: string; readonly row: Row } | { readonly kind: "more"; readonly key: string };
const taskOf = (item: Item): TaskSummary | undefined => (item.kind === "row" ? item.row.task : undefined);
/** An object, since the name of a group can be the empty one (goals of no Play). */
const headingOf = (item: Item): { readonly name: string } | undefined => (item.kind === "heading" ? { name: item.group } : undefined);

/** The colour of a link's segment; only finished work is filled. */
const SEGMENT: Record<ChainLink, string> = { verified: "var(--ok-mark)", done: "var(--ink-2)", running: "var(--accent)", ready: "color-mix(in oklab, var(--accent) 45%, transparent)", needs_you: "var(--needs)", failed: "var(--bad)", waiting: "var(--rule-2)", stopped: "var(--rule-2)" };
/** A chain as one bar of segments, so that a row of a long list holds one element for it. */
function bar(links: readonly ChainLink[]): string {
  const part = 100 / links.length;
  const stops = links.map((link, index) => `${SEGMENT[link]} ${index * part}% ${(index + 1) * part - (index < links.length - 1 ? 1.5 : 0)}%, transparent 0 ${(index + 1) * part}%`);
  return `linear-gradient(var(--to), ${stops.join(", ")})`;
}

/** One goal: its state, its title with what it needs, its chain, when it began and what it cost. The row opens it; its checkbox selects it. */
function GoalRow(props: { task: TaskSummary; /** A heading above says its state: only a finished goal says more (verified, or not made). */ wordless: boolean; slug: string; where: string | undefined; /** The person only reads this workspace: what waits is not theirs to decide. */ others: boolean; selectable: boolean; selected: boolean; active: boolean; /** Its place among the goals, and how many there are. */ place: number; of: number; onSelect: (on: boolean) => void; height: number }): JSX.Element {
  const task = (): TaskSummary => props.task;
  const state = (): TaskState => shownState(task());
  /** What needs this person or failed is pulled forward by an edge; what is done recedes. */
  const attention = (): boolean => !props.others && ATTENTION.has(state());
  /** What the goal asks, or says of itself. */
  const note = (): string | undefined => {
    const need = task().needs;
    if (need) return needText(need);
    if (task().supersededBy) return t("tasks.superseded");
    // A question put in a goal's conversation is a goal of its own: it is said to be one, and about which.
    if (task().asked) return t("tasks.asked", { goal: isolate(task().asked?.title ?? "") });
    return undefined;
  };
  /** The words under the title: the workspace, who started it, or the Play. */
  const origin = (): string => [task().evaluation ? t("eval.badge") : undefined, props.where, task().createdByName ? t("tasks.by", { name: task().createdByName ?? "" }) : task().play].filter(Boolean).join(" · ");
  const links = (): readonly ChainLink[] => task().links ?? [];
  const words = (): string => tn("chain.label", links().length, { done: links().filter((link) => link === "done" || link === "verified").length, verified: links().filter((link) => link === "verified").length });
  return (
    <li id={`goal-${task().id}`} class="row transition-colors hover:bg-wash" data-attn={attention() ? state() : undefined} data-active={props.active ? "" : undefined} data-testid="goal-row" style={{ height: `${props.height}px`, "min-height": "0" }} aria-posinset={props.place} aria-setsize={props.of}>
      <span class="relative z-10 flex w-5 shrink-0 justify-center">
        <Show when={props.selectable}><input type="checkbox" class="check" checked={props.selected} onChange={(event) => props.onSelect(event.currentTarget.checked)} aria-label={t("work.goals.select", { goal: goalName(task()) })} /></Show>
      </span>
      <StateWord row iconOnlyOnPhone wordless={props.wordless} class={`shrink-0 ${props.wordless ? "" : "w-40 max-md:w-auto"}`} state={state()} paused={task().paused} others={props.others} verified={allVerified(task())} unmade={task().unmade} />
      <span class="min-w-0 flex-1">
        <A href={`/w/${props.slug}/tasks/${task().id}`} class={`page-start block truncate t-text font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent ${state() === "done" ? "text-ink-2" : "text-ink"}`} dir="auto">{goalName(task())}</A>
        <span class="row-meta flex min-w-0 items-center gap-2 t-meta text-ink-3">
          <Show when={note()}>{(text) => <span class={`min-w-0 max-w-full shrink-0 truncate ${props.others ? "" : "text-needs-text"}`} data-keep>{text()}</span>}</Show>
          {/* Compact rows keep the workspace's name where goals of several are listed together: two alike titles are told apart by it. */}
          <Show when={density() === "comfortable" ? origin() : (props.where ?? "")}>{(text) => <span class={`min-w-0 truncate ${note() ? "max-sm:hidden" : ""}`}>{text()}</span>}</Show>
          {/* Where the bar of the chain is not drawn, its count is said in words. */}
          <Show when={links().length > 0}><span class="shrink-0 tabular lg:hidden" role="img" aria-label={words()}>{links().filter((link) => link === "done" || link === "verified").length}/{links().length}</span></Show>
        </span>
      </span>
      <Show when={links().length > 0}><span class="chain-bar max-lg:hidden" role="img" aria-label={words()} title={words()} style={{ "background-image": bar(links()), "inline-size": `${Math.min(88, Math.max(20, links().length * 18))}px`, opacity: state() === "done" ? 0.55 : 1 }} /></Show>
      <Ago narrow class="w-24 shrink-0 truncate whitespace-nowrap text-end t-meta tabular text-ink-3 max-sm:w-16" at={task().createdAt} />
      {/* An evaluation's own goal does no work: what its replays cost is said on its page. */}
      <span class="w-28 shrink-0 whitespace-nowrap text-end t-text tabular text-ink-2 max-sm:hidden">{task().evaluation === "run" || (task().unpriced && task().microUsd <= 0) ? "" : costOf(task())}</span>
    </li>
  );
}

/** The days goals began on, in the person's language: today and yesterday by name, other days by date. */
const dayKey = (at: number): string => { const date = new Date(at); return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`; };
function dayName(key: string): string {
  const [year, month, date] = key.split("-").map(Number) as [number, number, number];
  const then = new Date(year, month - 1, date);
  const today = new Date();
  const away = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - then.getTime()) / 86_400_000);
  if (away === 0 || away === 1) { const name = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" }).format(-away, "day"); return name.charAt(0).toLocaleUpperCase(intlLocale()) + name.slice(1); }
  return new Intl.DateTimeFormat(intlLocale(), { weekday: "long", day: "numeric", month: "long", ...(then.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) }).format(then);
}

/** What a list was when the person went into a goal: given back, as far as it is still fresh, when they return by the back button. */
interface Left { readonly entry: number | undefined; readonly held: Held; readonly top: number; readonly selected: ReadonlySet<string>; readonly active: string | undefined; readonly at: number }
const left = new Map<string, Left>();
const FRESH_MS = 15 * 60_000;
const KEPT = 6;
/** The entry of the browser's history the page is at: the router stamps each with its depth, so coming back to this entry is going back (or forward) to it. */
const entryOf = (): number | undefined => { const depth = (window.history.state as { _depth?: unknown } | null)?._depth; return typeof depth === "number" ? depth : undefined; };

/** The goals, grouped and counted by the Governor, of one workspace or all: filtered by state, Play, agent and words, several stopped at once. */
export function Goals(props: { scope: WorkScope }): JSX.Element {
  const session = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const mounted = location.pathname;
  const [params, setParams] = useSearchParams<{ state?: string; group?: string; order?: string; play?: string; agent?: string }>();
  const group = (): Group => ((GROUPS as readonly string[]).includes(params.group ?? "") ? (params.group as Group) : "state");
  const order = (): (typeof ORDERS)[number] => (params.order === "oldest" ? "oldest" : "newest");
  const state = (): TaskState | undefined => ((TASK_STATES as readonly string[]).includes(params.state ?? "") ? (params.state as TaskState) : undefined);
  const facet = (value: string | undefined): string | undefined => (typeof value === "string" && value !== "" ? (value === NO ? "" : value) : undefined);
  const play = (): string | undefined => facet(params.play);
  const agent = (): string | undefined => facet(params.agent);
  const [words, setWords] = createSignal(props.scope.search().trim());
  createEffect(() => { const typed = props.scope.search().trim(); const timer = setTimeout(() => setWords(typed), SETTLE_MS); onCleanup(() => clearTimeout(timer)); });
  const workspaceId = (): string | undefined => props.scope.workspace()?.id;
  /** What the Governor groups by: a list of one state has no groups of states. */
  const grouped = (): "state" | "play" | "agent" | undefined => { const now = group(); return now === "state" ? (state() ? undefined : "state") : now === "play" || now === "agent" ? now : undefined; };
  const ask = (): GoalAsk => {
    const by = grouped();
    return {
      ...(workspaceId() ? { workspaceId: workspaceId() as string } : {}), rootsOnly: true, ...(state() ? { state: state() as TaskState } : {}), ...(play() !== undefined ? { play: play() as string } : {}), ...(agent() !== undefined ? { agent: agent() as string } : {}),
      ...(words() !== "" ? { search: words() } : {}), order: order(), ...(by ? { group: by } : {}), counts: by === "play" || by === "agent" ? ["state", by] : ["state"],
    };
  };
  const sameView = (): string => `${workspaceId() ?? "all"}\n${JSON.stringify(ask())}`;
  /** The view this list is of while the page is this page: what it was when the person left is not read from the address of the place they went to. */
  let leaving = sameView();
  createEffect(() => { const now = sameView(); if (location.pathname === mounted) leaving = now; });
  const here = entryOf();
  /** The router says a traversal of the history by how many entries it moves: a negative one goes back past this page. */
  let wentBack = false;
  useBeforeLeave((event) => { wentBack = typeof event.to === "number" && event.to < 0; });
  const before = left.get(sameView());
  const fresh = before && here !== undefined && before.entry === here && Date.now() - before.at < FRESH_MS ? before : undefined;
  const feed = createFeed(ask, fresh?.held);
  const place = (id: string) => session.workspaces().find((workspace) => workspace.id === id);
  const canStop = (task: TaskSummary): boolean => OPEN.includes(task.state) && roleAtLeast(place(task.workspaceId)?.role ?? "viewer", "member") && place(task.workspaceId)?.status === "active";
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(fresh?.selected ?? new Set<string>());
  const [active, setActive] = createSignal<string | undefined>(fresh?.active);
  createEffect(on(sameView, () => { setSelected(new Set<string>()); setActive(undefined); }, { defer: true }));
  const picked = (): TaskSummary[] => feed.rows().map((row) => row.task).filter((task) => selected().has(task.id) && canStop(task));
  const stop = useAction(async () => {
    const goals = picked();
    // Each goal is stopped on its own: one that cannot be (it ended meanwhile) is left selected and said, the others are stopped.
    const stopped = new Set<string>();
    let refusal: unknown;
    for (const task of goals) {
      try { await command("task.stop", { workspaceId: task.workspaceId, taskId: task.id }); stopped.add(task.id); }
      catch (reason) { refusal ??= reason; }
    }
    setSelected(new Set([...selected()].filter((id) => !stopped.has(id))));
    if (stopped.size > 0) done(tn("toast.goalsStopped", stopped.size));
    if (refusal !== undefined) throw refusal;
  });
  const select = (id: string, on: boolean): void => { const next = new Set(selected()); if (on) next.add(id); else next.delete(id); setSelected(next); };

  // --- what is drawn ---
  const items = createMemo<Item[]>(() => {
    const list: Item[] = [];
    let before: string | undefined;
    for (const row of feed.rows()) {
      const at = group() === "day" ? dayKey(row.task.createdAt) : grouped() ? row.group : undefined;
      if (at !== undefined && at !== before) { list.push({ kind: "heading", key: `group:${at}`, group: at }); before = at; }
      list.push({ kind: "row", key: row.task.id, row });
    }
    if (feed.hasMore()) list.push({ kind: "more", key: "more" });
    return list;
  });
  const places = createMemo(() => new Map(feed.rows().map((row, index) => [row.task.id, index + 1])));
  const height = (item: Item): number => (item.kind === "heading" ? HEADING_PX : rowPx());
  const label = (name: string): string => (group() === "day" ? dayName(name) : name !== "" ? name : t(group() === "play" ? "tasks.group.typed" : "tasks.group.noagent"));
  /** How many goals a group holds, as the Governor counted them under the other filters. */
  const held = (name: string): number => { const by = grouped(); return group() === "day" || !by ? 0 : (feed.counts()?.[by]?.[name] ?? 0); };
  const only = (name: string): void => { setParams(group() === "play" ? { play: name === "" ? NO : name } : { agent: name === "" ? NO : name }, { replace: true }); };

  // --- the keys ---
  let list: WindowedList | undefined;
  const [near, setNear] = createSignal(false);
  createRenderEffect(on(sameView, () => setNear(false), { defer: true }));
  createEffect(() => { if (near() && feed.hasMore() && !feed.busy() && !feed.error()) feed.loadMore(); });
  const rowIndexes = (): number[] => items().flatMap((item, index) => (item.kind === "row" ? [index] : []));
  let waits = false;
  const focusRow = (id: string): void => { queueMicrotask(() => document.querySelector<HTMLElement>(`#goal-${CSS.escape(id)} a`)?.focus({ preventScroll: true })); };
  const move = (step: 1 | -1): void => {
    const rows = rowIndexes();
    const from = rows.findIndex((index) => (items()[index] as { key: string }).key === active());
    const to = from < 0 ? (step === 1 ? 0 : rows.length - 1) : from + step;
    // Past the last row read, the next page is read and the move is made when it arrives.
    if (to >= rows.length && step === 1 && feed.hasMore()) { waits = true; feed.loadMore(); return; }
    const index = rows[Math.max(0, Math.min(rows.length - 1, to))];
    const item = index === undefined ? undefined : items()[index];
    if (!item || item.kind !== "row") return;
    setActive(item.key);
    list?.reveal(index as number);
    focusRow(item.key);
  };
  createEffect(on(() => rowIndexes().length, () => { if (waits) { waits = false; move(1); } }, { defer: true }));
  const keys = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || target.closest("input,textarea,select,[contenteditable],[role=dialog],[role=menu],[role=listbox]")) return;
    // The rows are the list: j and k leave a chip or a button of the toolbar alone.
    const inList = target.closest(".goals-list") !== null;
    if (!inList && target !== document.body && target.id !== "app-shell-content") return;
    const on = items().map(taskOf).find((task) => task?.id === active());
    if (event.key === "j" || (inList && event.key === "ArrowDown")) { event.preventDefault(); move(1); }
    else if (event.key === "k" || (inList && event.key === "ArrowUp")) { event.preventDefault(); move(-1); }
    else if (event.key === "x" && on && canStop(on)) { event.preventDefault(); select(on.id, !selected().has(on.id)); }
    else if (event.key === "Enter" && on && !inList) { event.preventDefault(); navigate(`/w/${place(on.workspaceId)?.slug ?? ""}/tasks/${on.id}`); }
    else if (event.key === "/") { const field = document.querySelector<HTMLElement>("input[type=search]"); if (field) { event.preventDefault(); field.focus(); } }
  };
  // A row focused by the keyboard or the pointer is the one the keys go on from.
  const focused = (event: FocusEvent): void => { const row = (event.target as HTMLElement).closest<HTMLElement>("[id^=goal-]"); if (row && row.id.slice(5) !== active()) setActive(row.id.slice(5)); };
  let top = fresh?.top ?? 0;
  onMount(() => {
    document.addEventListener("keydown", keys);
    const box = document.getElementById("app-shell-content");
    const watch = (): void => { if (location.pathname === mounted) top = list?.top() ?? top; };
    box?.addEventListener("scroll", watch, { passive: true });
    // Back from a goal comes to the place it left, once the page has been moved to its top.
    if (fresh) requestAnimationFrame(() => requestAnimationFrame(() => list?.to(fresh.top)));
    onCleanup(() => {
      document.removeEventListener("keydown", keys);
      box?.removeEventListener("scroll", watch);
      // Going back past the list (to the page before it) leaves nothing to give back: the next visit, by a link, starts at the top.
      if (wentBack) left.delete(leaving);
      else left.set(leaving, { entry: here, held: feed.held(), top, selected: selected(), active: active(), at: Date.now() });
      for (const key of [...left.keys()].slice(0, Math.max(0, left.size - KEPT))) left.delete(key);
    });
  });

  // --- the toolbar ---
  const filters = (): number => (state() ? 1 : 0) + (words() !== "" ? 1 : 0) + (play() !== undefined ? 1 : 0) + (agent() !== undefined ? 1 : 0);
  const clear = (): void => { setParams({ state: undefined, play: undefined, agent: undefined, q: undefined }, { replace: true }); };
  const first = (): string | undefined => startable(session.workspaces()).find((workspace) => !workspaceId() || workspace.id === workspaceId())?.slug;
  const counts = (): Readonly<Record<string, number>> => feed.counts()?.state ?? {};
  const chips = (): Array<TaskState | undefined> => [undefined, ...TASK_STATES.filter((value) => feed.counts() === undefined || (counts()[value] ?? 0) > 0 || value === state())];
  const all = (): number => Object.values(counts()).reduce((sum, n) => sum + n, 0);
  const choose = (name: "group" | "order", value: string, fallback: string): void => { setParams({ [name]: value === fallback ? undefined : value }, { replace: true }); };
  const shown = (): number => feed.rows().length;
  const [options, setOptions] = createSignal(false);
  return (
    <div class="flex flex-col gap-3" data-goals>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div class="order-1 flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1 max-sm:[mask-image:linear-gradient(var(--to),#000_calc(100%-1.5rem),transparent)] sm:flex-wrap" role="group" aria-label={t("tasks.filter")}>
          <For each={chips()}>
            {(value) => (
              <button type="button" class="chip" aria-pressed={state() === value} onClick={() => setParams({ state: value }, { replace: true })}>
                {value === "running" ? t("tasks.filter.running") : value ? t(`state.${value}`) : t("tasks.filter.all")}
                <Count n={value ? (counts()[value] ?? 0) : all()} needs={value === "needs_you"} />
              </button>
            )}
          </For>
          <Show when={play() !== undefined}><button type="button" class="chip" aria-pressed="true" onClick={() => setParams({ play: undefined }, { replace: true })}>{t("tasks.filter.play", { name: play() === "" ? t("tasks.group.typed") : (play() as string) })}<Icon name="lucide-x" class="size-4" /><span class="sr-only">{t("filters.clear")}</span></button></Show>
          <Show when={agent() !== undefined}><button type="button" class="chip" aria-pressed="true" onClick={() => setParams({ agent: undefined }, { replace: true })}>{t("tasks.filter.agent", { name: agent() === "" ? t("tasks.group.noagent") : (agent() as string) })}<Icon name="lucide-x" class="size-4" /><span class="sr-only">{t("filters.clear")}</span></button></Show>
        </div>
        {/* How the list is grouped and ordered: beside the chips, or, on a phone, behind one button. */}
        <span class="order-2 md:hidden"><button type="button" class="chip" aria-expanded={options()} aria-label={t("tasks.view")} title={t("tasks.view")} onClick={() => setOptions(!options())}><Icon name="lucide-sliders-horizontal" class="size-4" /></button></span>
        <span class={`order-3 flex w-full items-center gap-2 md:order-2 md:ms-auto md:w-auto md:shrink-0 ${options() ? "" : "max-md:hidden"}`}>
          <label class="flex min-w-0 flex-1 items-center gap-1.5 t-meta text-ink-3 md:flex-none">
            <span class="max-lg:sr-only">{t("tasks.group")}</span>
            <select class={`${PICK} min-w-0 flex-1`} onChange={(event) => choose("group", event.currentTarget.value, "state")}>
              <For each={GROUPS}>{(value) => <option value={value} selected={group() === value}>{t(`tasks.group.${value}`)}</option>}</For>
            </select>
          </label>
          <label class="flex min-w-0 flex-1 items-center gap-1.5 t-meta text-ink-3 md:flex-none">
            <span class="max-lg:sr-only">{t("tasks.order")}</span>
            <select class={`${PICK} min-w-0 flex-1`} onChange={(event) => choose("order", event.currentTarget.value, "newest")}>
              <For each={ORDERS}>{(value) => <option value={value} selected={order() === value}>{t(`tasks.order.${value}`)}</option>}</For>
            </select>
          </label>
        </span>
      </div>
      <Failure error={stop.error()} />
      <Ready shape="table" data={feed.ready() ? feed : undefined} error={feed.error()} retry={feed.refetch}>
        {() => (
          <Show when={feed.rows().length > 0} fallback={
            <Show when={filters() > 0} fallback={<Empty bordered icon="lucide-list-checks" title={t("tasks.none")} description={t("tasks.none.text")} action={<Show when={first()}>{(slug) => <Button variant="solid" theme="blue" size="md" route={newGoalHref(slug())}>{t("work.newGoal")}</Button>}</Show>} />}>
              <NoMatch title={t("tasks.none.match")} description={t("tasks.none.match.text")} count={filters()} onClear={clear} label={t("work.filters.clear")} />
            </Show>
          }>
            <div class={`overflow-hidden rounded-card border border-rule bg-sheet transition-opacity ${feed.stale() ? "opacity-60" : ""}`} aria-busy={feed.stale()} onFocusIn={focused}>
              <Windowed items={items()} key={(item) => item.key} height={height} label={t("work.tab.goals")} class="goals-list" ref={(api) => { list = api; }} onNear={(last) => setNear(last >= items().length - 1 - NEAR)}>
                {(item, index) => (
                  <Switch>
                    <Match when={taskOf(item())}>
                      {(task) => (
                        <GoalRow task={task()} wordless={grouped() === "state" && (shownState(task()) !== "done" || !(allVerified(task()) || task().unmade))} slug={place(task().workspaceId)?.slug ?? ""} where={workspaceId() ? undefined : place(task().workspaceId)?.name} others={!roleAtLeast(place(task().workspaceId)?.role ?? "viewer", "member")}
                          selectable={canStop(task())} selected={selected().has(task().id)} active={active() === task().id} place={places().get(task().id) ?? index() + 1} of={feed.total() ?? shown()} onSelect={(on) => select(task().id, on)} height={rowPx()} />
                      )}
                    </Match>
                    <Match when={headingOf(item())}>
                      {(heading) => (
                        <li class="group-heading" data-testid="goal-group" style={{ height: `${HEADING_PX}px` }}>
                          <Show when={grouped() === "state"} fallback={<span class="min-w-0 truncate t-text font-semibold text-ink" dir="auto" role="heading" aria-level="2">{label(heading().name)}</span>}>
                            <span role="heading" aria-level="2"><StateWord state={heading().name as TaskState} class="font-semibold" /></span>
                          </Show>
                          <Count n={held(heading().name)} needs={heading().name === "needs_you"} />
                          <Show when={group() === "play" || group() === "agent"}>
                            <button type="button" class="link ms-auto t-meta" onClick={() => only(heading().name)}>{t("tasks.group.only")}<span class="sr-only"> {label(heading().name)}</span></button>
                          </Show>
                        </li>
                      )}
                    </Match>
                    <Match when={true}>
                      <li class="row" style={{ height: `${rowPx()}px`, "min-height": "0" }} aria-hidden="true"><span class="h-3 w-1/3 animate-pulse rounded bg-wash-2" /></li>
                    </Match>
                  </Switch>
                )}
              </Windowed>
            </div>
            <Failure error={feed.error()} retry={feed.loadMore} />
            <Show when={picked().length > 0}>
              <div class="enter sticky bottom-3 z-20 flex flex-wrap items-center gap-3 rounded-card border border-rule-2 bg-sheet px-3 py-2 bar max-md:bottom-(--bottom-bar)" role="region" aria-label={t("work.goals.selection")}>
                <p class="t-text font-medium text-ink" role="status">{tn("table.selected", picked().length)}</p>
                <span class="ms-auto flex gap-2">
                  <Button variant="ghost" size="md" onClick={() => setSelected(new Set<string>())}>{t("action.cancel")}</Button>
                  <ConfirmButton label={t("tasks.stop.selected")} confirm={tn("work.goals.stop.confirm", picked().length)} busy={stop.busy()} icon="lucide-square" onConfirm={() => void stop.run()} />
                </span>
              </div>
            </Show>
            <p class="flex flex-wrap items-center gap-x-4 t-meta text-ink-3">
              <span>{feed.total() !== undefined && feed.total() !== shown() ? t("tasks.shown", { n: shown(), total: feed.total() ?? 0 }) : tn("table.goals", shown())}</span>
              <span class="max-md:hidden">{t("tasks.keys")}</span>
            </p>
          </Show>
        )}
      </Ready>
    </div>
  );
}
