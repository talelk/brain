import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, Show, type JSX } from "solid-js";
import { A, useParams, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Overview, OverviewEvent } from "@brain/contracts";
import { useQuery } from "../data/api";
import { useSession } from "../data/session";
import { t, tn } from "../i18n";
import { money } from "../lib/format";
import { activityBuckets, feedEvents, groupFeed, mergeEvents, newGoals, pushSamples, goalsLastHour, stageCounts, successRate, type Samples } from "../lib/live";
import { Feed, Lane, reduced, Ring, River, Tick, Ticker, Tile, useTick, visible, watch, type Ending, type Leaving } from "../components/LiveParts";
import type { Station, WorldRun } from "../components/World";
import { Page } from "../components/ui/Page";
import { hrefOf } from "../lib/destinations";
import { goalName, goalNameOf } from "../lib/said";
import { Failure, Loading, Empty } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";

/** The workspaces drawn as tiles before the person asks for the rest: those that need them, then those that run, come first. */
const TILES = 8;
const LEAVE_MS = 6000;
const CELEBRATE_MS = 8000;

/**
 * A goal that finished while the page was open: a ring that completes, a brief glow, then it is gone. One done in part says so, with no
 * glow: a call of it did not go through.
 */
function Celebration(props: { title: string; unmade: boolean }): JSX.Element {
  return (
    <div ref={watch} class={`flex items-center gap-3 rounded-card border bg-sheet px-4 py-3 ${props.unmade ? "border-rule-2" : "live-glow border-accent"}`} role="status" data-testid="live-celebration">
      <Ring fraction={1} tone={props.unmade ? "var(--ink-3)" : "var(--accent)"} size={36} class="live-complete"><Icon name={props.unmade ? "lucide-circle-slash" : "lucide-check"} class={`size-4 ${props.unmade ? "text-ink-2" : "text-accent-text"}`} /></Ring>
      <p class="min-w-0 flex-1 t-text text-ink"><span class="font-medium">{t(props.unmade ? "live.goal.unmade" : "live.goal.done")}</span> <bdi class="text-ink-2">{props.title}</bdi></p>
    </div>
  );
}

/** The village is drawn only on its own view, so Live does not fetch its map, sprites and music. */
const World = lazy(() => import("../components/World").then((module) => ({ default: module.World })));

/**
 * Live: what Brain is doing right now, drawn from the Overview, the Queue and the tasks, which every other screen reads too. A view of
 * Work, with two drawings of the same answers: the flow, runners, workspaces and feed, or the village as a game map (`?view=village`).
 */
export default function LiveScreen(): JSX.Element {
  const [search, setSearch] = useSearchParams<{ view?: string }>();
  const village = (): boolean => search.view === "village";
  const session = useSession();
  const params = useParams<{ slug?: string }>();
  const places = createMemo(() => session.workspaces().filter((workspace) => workspace.status === "active" && (params.slug === undefined || workspace.slug === params.slug)));
  const place = createMemo(() => (params.slug === undefined ? undefined : places()[0]));
  const now = useTick(1000);
  const slow = useTick(15_000);

  const queue = useQuery("queue", () => (params.slug === undefined ? { view: "counts" as const } : place() ? { workspaceId: (place() as { id: string }).id, view: "counts" as const } : undefined));
  // Tokens move between live changes: a slow read keeps the streams moving while the page is on screen.
  const poll = setInterval(() => { if (visible()) queue.refetch(); }, 5000);
  onCleanup(() => clearInterval(poll));

  const overview = createMemo((): Overview | undefined => {
    const data = session.overview.data();
    if (!data) return undefined;
    const ids = new Set(places().map((workspace) => workspace.id));
    return { ...data, workspaces: data.workspaces.filter((workspace) => ids.has(workspace.id)), needsYou: data.needsYou.filter((need) => ids.has(need.workspaceId)) };
  });
  const [allTiles, setAllTiles] = createSignal(false);
  const tiles = createMemo(() => {
    const all = overview()?.workspaces ?? [];
    // One order whatever their number, so that a ninth workspace reorders none of the tiles.
    const ordered = [...all].sort((a, b) => b.needsYou - a.needsYou || b.attemptsRunning - a.attemptsRunning || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    return allTiles() || ordered.length <= TILES ? ordered : ordered.slice(0, TILES);
  });
  const counts = createMemo(() => stageCounts(queue.data(), overview()));
  const goalsLast = createMemo(() => goalsLastHour(overview()));

  // The feed is told by the Governor's events, each once by its id; what was told stays while newer answers arrive.
  const [told, setTold] = createSignal<ReadonlyMap<number, OverviewEvent>>(new Map());
  createEffect(on(() => places().map((workspace) => workspace.id).join(","), () => setTold(new Map())));
  createEffect(on(() => session.overview.data(), (data) => { if (data) setTold((before) => mergeEvents(before, data.events, Date.now())); }));
  const names = createMemo(() => new Map(places().map((workspace) => [workspace.id, { slug: workspace.slug, name: workspace.name }] as const)));
  const events = createMemo(() => feedEvents([...told().values()].filter((event) => names().has(event.workspaceId)), names()));
  const groups = createMemo(() => groupFeed(events().filter((event) => event.at >= slow() - 6 * 3_600_000)));
  const activity = createMemo(() => activityBuckets(events(), slow()));

  // Token samples of each running attempt, for the sparklines.
  const [samples, setSamples] = createSignal<Samples>(new Map());
  const runs = createMemo(() => (queue.data()?.runners ?? []).flatMap((runner) => runner.occupied.map((run) => ({ runner: runner.id, run }))));
  createEffect(on(runs, (list) => setSamples((before) => pushSamples(before, list.map((entry) => entry.run)))));

  // An attempt that leaves its slot stays a few seconds, in the colour of how it ended, then the slot is free again.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (run: () => void, ms: number): void => { const timer = setTimeout(() => { timers.delete(timer); run(); }, ms); timers.add(timer); };
  onCleanup(() => { for (const timer of timers) clearTimeout(timer); timers.clear(); });
  const [leaving, setLeaving] = createSignal<ReadonlyArray<{ runner: string; run: Leaving["run"] }>>([]);
  let before: ReadonlyMap<string, { runner: string; run: Leaving["run"] }> | undefined;
  createEffect(on(runs, (list) => {
    const current = new Map(list.map((entry) => [entry.run.attemptId, entry]));
    if (before && visible()) {
      for (const [id, entry] of before) {
        if (current.has(id)) continue;
        setLeaving((all) => [...all.filter((other) => other.run.attemptId !== id), entry]);
        later(() => setLeaving((all) => all.filter((other) => other.run.attemptId !== id)), LEAVE_MS);
      }
    }
    before = current;
  }));
  // How a task last ended or moved, as the Governor told it.
  const ending = (taskId: string): Ending => {
    const last = [...told().values()].filter((event) => event.taskId === taskId && event.type.startsWith("task.") && event.type !== "task.checked").sort((a, b) => b.at - a.at || b.id - a.id)[0];
    return last?.type === "task.failed" ? "failed" : last?.type === "task.stopped" ? "stopped" : last?.type === "task.running" ? "running" : last?.type === "task.needs_you" ? "needs_you" : "done";
  };
  const leavers = createMemo((): readonly Leaving[] => leaving().map((entry) => ({ ...entry, state: ending(entry.run.taskId) })));

  // A goal that finishes while the page is open rings once: every goal the Governor says finished in the last hour, not only the latest rows.
  const [celebrating, setCelebrating] = createSignal<ReadonlyArray<{ id: string; title: string; slug: string; unmade: boolean }>>([]);
  let known: Set<string> | undefined;
  createEffect(on(overview, (data) => {
    if (!data) return;
    const ids = new Set(places().map((workspace) => workspace.id));
    const goals = (session.overview.data()?.goalsDone ?? []).filter((goal) => ids.has(goal.workspaceId));
    for (const id of newGoals(known, goals)) {
      const goal = goals.find((entry) => entry.id === id);
      const title = goal?.title ?? "";
      const slug = places().find((workspace) => workspace.id === goal?.workspaceId)?.slug ?? "";
      setCelebrating((all) => [...all.filter((entry) => entry.id !== id), { id, title, slug, unmade: goal?.unmade === true }]);
      later(() => setCelebrating((all) => all.filter((entry) => entry.id !== id)), CELEBRATE_MS);
    }
    known = new Set(goals.map((goal) => goal.id));
  }));
  // Another set of workspaces is another first read: its finished goals are not news, and the runs of the old set did not leave.
  createEffect(on(() => places().map((workspace) => workspace.id).join(","), () => { known = undefined; before = undefined; }, { defer: true }));

  // Ambient: the same page filling the screen for a wall display; Escape or the button leaves.
  const [ambient, setAmbient] = createSignal(false);
  const [idle, setIdle] = createSignal(false);
  let wake: { release: () => Promise<void> } | undefined;
  let asking = false;
  let gone = false;
  let hush: ReturnType<typeof setTimeout> | undefined;
  const wakeIdle = (): void => { setIdle(false); clearTimeout(hush); hush = setTimeout(() => setIdle(true), 4000); };
  const enter = (): void => {
    setAmbient(true);
    wakeIdle();
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
    if (wake || asking) return;
    asking = true;
    void (navigator as unknown as { wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request("screen")
      .then((lock) => { asking = false; if (ambient() && !gone) wake = lock; else void lock.release().catch(() => undefined); })
      .catch(() => { asking = false; });
  };
  const leave = (): void => {
    setAmbient(false);
    clearTimeout(hush);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    void wake?.release().catch(() => undefined);
    wake = undefined;
  };
  // While the overlay fills the screen, the rest of the page cannot be reached by keyboard or screen reader.
  let root: HTMLElement | undefined;
  createEffect(() => {
    if (!ambient() || !root) return;
    const hidden: HTMLElement[] = [];
    for (let node: HTMLElement = root; node.parentElement; node = node.parentElement) {
      for (const sibling of node.parentElement.children) if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert) { sibling.inert = true; hidden.push(sibling); }
      if (node.parentElement === document.body) break;
    }
    onCleanup(() => { for (const element of hidden) element.inert = false; });
  });
  const key = (event: KeyboardEvent): void => { if (event.key === "Escape" && ambient()) leave(); };
  document.addEventListener("keydown", key);
  const fullscreen = (): void => { if (!document.fullscreenElement && ambient()) leave(); };
  document.addEventListener("fullscreenchange", fullscreen);
  onCleanup(() => { gone = true; document.removeEventListener("keydown", key); document.removeEventListener("fullscreenchange", fullscreen); clearTimeout(hush); void wake?.release().catch(() => undefined); if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); });

  const spent = (): number => (overview()?.workspaces ?? []).reduce((sum, workspace) => sum + workspace.spend.todayMicroUsd, 0);
  const cap = (): number => ((overview()?.workspaces ?? []).some((workspace) => workspace.spend.capMicroUsd === 0) ? 0 : (overview()?.workspaces ?? []).reduce((sum, workspace) => sum + workspace.spend.capMicroUsd, 0));
  const days = (): number[] => (overview()?.workspaces[0]?.days ?? []).map((_, index) => (overview()?.workspaces ?? []).reduce((sum, workspace) => sum + (workspace.days[index]?.microUsd ?? 0), 0) / 1_000_000);
  const inFlight = (): number => runs().reduce((sum, entry) => sum + entry.run.tokens, 0);
  // The village: per workspace, who works now (from the runners), who spoke lately (from the feed), what waits and how the day went.
  const stations = createMemo((): Station[] => (overview()?.workspaces ?? []).map((workspace) => {
    const busy = new Set(runs().filter((entry) => entry.run.workspaceSlug === workspace.slug).map((entry) => entry.run.agent));
    const recent = [...new Set(events().filter((event) => event.slug === workspace.slug && event.agent !== null).map((event) => event.agent as string))].filter((agent) => !busy.has(agent)).slice(0, 3);
    return { slug: workspace.slug, name: workspace.name, platform: workspace.platform !== null, recent, needs: workspace.needsYou, waiting: queue.data()?.counts.dueByWorkspace[workspace.slug] ?? 0, done: workspace.doneToday, failed: workspace.failedToday, running: runs().filter((entry) => entry.run.workspaceSlug === workspace.slug).length, rate: successRate(workspace.doneToday, workspace.failedToday) };
  }));
  const heroes = createMemo((): WorldRun[] => runs().map(({ run }) => ({ id: run.attemptId, agent: run.agent, kind: run.kind, slug: run.workspaceSlug, workspace: run.workspaceName, goal: goalNameOf(run), rootId: run.rootId, href: `/w/${run.workspaceSlug}/tasks/${run.rootId}?link=${run.taskId}`, doing: run.doing, startedAt: run.startedAt, microUsd: run.microUsd })));
  const totals = createMemo(() => { const done = stations().reduce((n, s) => n + s.done, 0); const failed = stations().reduce((n, s) => n + s.failed, 0); const c = counts(); const open = c.queued + c.running + c.checking + c.needs; return { rate: successRate(done, failed), progress: done + failed + open === 0 ? 0 : (done + failed) / (done + failed + open) }; });
  /** The decisions the person can take, as the Inbox counts them; the tasks named beside it are the first of those. */
  const waitingCount = (): number => (overview()?.workspaces ?? []).reduce((sum, workspace) => sum + workspace.needsYou, 0);
  /** One link for each goal that waits, to the first of its decisions. */
  const needs = (): NonNullable<ReturnType<typeof overview>>["needsYou"] => [...new Map([...(overview()?.needsYou ?? [])].reverse().map((need) => [need.rootId, need])).values()].reverse();
  const ready = (): boolean => queue.data() !== undefined && overview() !== undefined;

  /** The flow and the village are two drawings of one page. */
  const toggle = (): JSX.Element => (
    <div class="segmented" role="group" aria-label={t("live.view")}>
      <button type="button" aria-pressed={!village()} onClick={() => setSearch({ view: undefined }, { replace: true })}><Icon name="lucide-workflow" class="size-4" />{t("live.view.flow")}</button>
      <button type="button" aria-pressed={village()} onClick={() => setSearch({ view: "village" }, { replace: true })}><Icon name="lucide-castle" class="size-4" />{t("nav.village")}</button>
    </div>
  );

  return (
    <Page width="full" title={t(village() ? "nav.village" : "live.title")} description={t(village() ? "village.text" : "live.text")} back={{ href: hrefOf("work", params.slug), label: t("nav.work") }}
      actions={<>{toggle()}<Button variant="outline" size="md" iconLeft="lucide-maximize" onClick={enter}>{t("live.ambient")}</Button></>}>
      <Failure error={queue.error()} retry={queue.refetch} />
      <Show when={params.slug !== undefined && !place()}>
        <Empty icon="lucide-search-x" bordered title={t("live.notfound.title")} description={t("live.notfound.text")} action={<A href={village() ? "/live?view=village" : "/live"} class="link">{t("live.notfound.all")}</A>} />
      </Show>
      <Show when={params.slug === undefined || place()}>
      <Show when={ready()} fallback={<Show when={!queue.error()}><Loading shape="cards" /></Show>}>
        <div ref={(element) => { root = element; }} class={`live-root flex flex-col gap-4 ${ambient() ? (village() ? "fixed inset-0 z-50 bg-paper p-3 lg:p-4" : "fixed inset-0 z-50 overflow-auto bg-paper p-6 lg:p-10") : ""} ${ambient() && idle() ? "cursor-none" : ""}`} data-ambient={ambient() || undefined} data-hidden={!visible() || undefined} data-still={reduced() || undefined}
          onPointerMove={() => { if (ambient()) wakeIdle(); }}>
          <Show when={ambient()}>
            <div class="flex items-center gap-4">
              <h2 class="font-display text-2xl font-semibold text-ink">{t(village() ? "nav.village" : "live.title")}{place() ? ` · ${place()?.name}` : ""}</h2>
              <span class="ms-auto t-title text-ink-2 tabular" dir="ltr"><Tick now={now()} /></span>
              <Button variant="outline" size="md" iconLeft="lucide-minimize" onClick={leave} class={idle() ? "opacity-0 focus-visible:opacity-100" : ""}>{t("live.ambient.exit")}</Button>
            </div>
          </Show>
          <Show when={!village()}><For each={celebrating()}>{(goal) => <Celebration title={goal.title} unmade={goal.unmade} />}</For></Show>
          <Show when={waitingCount() > 0}>
            <section ref={watch} class="live-attn-bar flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-[var(--needs-line)] bg-needs-soft px-4 py-3" aria-label={t("live.need.title", { n: waitingCount() })} data-testid="live-attention">
              <span class="live-dot size-2.5 rounded-full bg-needs" aria-hidden="true" />
              <p class="t-text font-medium text-ink"><A href={hrefOf("inbox", params.slug)} class="hover:underline">{t("live.need.title", { n: waitingCount() })}</A></p>
              <ul class="hidden min-w-0 flex-1 flex-wrap gap-x-4 gap-y-1 t-text sm:flex">
                <For each={needs().slice(0, 3)}>{(need) => <li class="min-w-0 max-w-full"><A href={`/w/${need.workspaceSlug}/tasks/${need.rootId}?link=${need.id}`} class="block max-w-[22rem] truncate text-needs-text hover:underline" dir="auto">{goalName({ ...need, title: need.goalTitle })}</A></li>}</For>
              </ul>
            </section>
          </Show>
          <Show when={village()}>
  <Show when={stations().length > 0}><World stations={stations()} runs={heroes()} leaving={leavers().map((entry) => ({ id: entry.run.attemptId, state: entry.state }))} celebrations={celebrating()} queued={counts().queued} now={now()} ambient={ambient()} spent={money(spent())} progress={totals().progress} rate={totals().rate} /></Show>
          </Show>
          <Show when={!village()}>
          <River counts={counts()} goals={goalsLast()} activity={activity()} ambient={ambient()} />
          <div class="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
            <div class="flex min-w-0 flex-col gap-6">
            <section class="flex min-w-0 flex-col gap-3" aria-labelledby="live-runners">
              <h2 id="live-runners" class="t-head text-ink">{t("live.lanes.title")}</h2>
              <Show when={(queue.data()?.runners ?? []).length > 0} fallback={<Empty icon="lucide-server-off" title={t("queue.runner.none")} />}>
                <ul class="flex flex-col gap-3">
                  <For each={queue.data()?.runners}>{(runner) => <Lane runner={runner} samples={samples()} leaving={leavers()} now={now()} ambient={ambient()} />}</For>
                </ul>
              </Show>
            </section>
              <Show when={(overview()?.workspaces ?? []).length > 0}>
                <section class="flex flex-col gap-3" aria-labelledby="live-tiles">
                  <h2 id="live-tiles" class="t-head text-ink">{t("live.tiles.title")}</h2>
                  <ul class="grid items-start gap-3 sm:grid-cols-2">
                    <For each={tiles()}>{(workspace) => <Tile workspace={workspace} />}</For>
                  </ul>
                  <Show when={(overview()?.workspaces ?? []).length > TILES}>
                    <button type="button" class="link self-start t-meta" aria-expanded={allTiles()} onClick={() => setAllTiles(!allTiles())}>{allTiles() ? t("live.tiles.less") : tn("live.tiles.more", (overview()?.workspaces ?? []).length - TILES)}</button>
                  </Show>
                </section>
              </Show>
            </div>
            <div class="flex min-w-0 flex-col gap-4">
              <Ticker spent={spent()} cap={cap()} days={days()} tokens={inFlight()} />
              <section class="rounded-card border border-rule bg-sheet px-4 py-3" aria-labelledby="live-feed">
                <h2 id="live-feed" class="mb-1 t-head text-ink">{t("live.feed.title")}</h2>
                <Feed groups={groups()} now={slow()} shared={params.slug === undefined} />
              </section>
            </div>
          </div>
          </Show>
        </div>
      </Show>
      </Show>
    </Page>
  );
}
