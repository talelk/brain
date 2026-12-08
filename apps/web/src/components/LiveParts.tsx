import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Avatar } from "@talelk/newui-atoms";
import type { OverviewWorkspace, QueueAction, QueueRun, QueueRunner } from "@brain/contracts";
import { intlLocale, t, tn } from "../i18n";
import { actionText, ago, count, duration, exactMoney, isolate, money, sentenceStart, spentToday, titleOf } from "../lib/format";
import { areaPath, flowLinks, ribbons, STAGES, successRate, type FeedGroup, type Stage, type StageCounts } from "../lib/live";
import { goalNameOf } from "../lib/said";
import { Keyed } from "../lib/keyed";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";
import { intl } from "../lib/intl";

/** The drawings of the Live screen. Motion is CSS (`.live-*` in index.css) and one counter on `requestAnimationFrame`; all of it stops while the tab is hidden and under `prefers-reduced-motion`. */

const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
export const reduced = (): boolean => motion.matches;

const [seen, setSeen] = createSignal(document.visibilityState === "visible");
document.addEventListener("visibilitychange", () => setSeen(document.visibilityState === "visible"));
/** Whether the tab is on screen. Timers and tweens that nobody sees do nothing. */
export const visible = seen;

/** Marks an element `data-offscreen` while none of it is on screen, so that its animations pause. Used as `ref={watch}`. */
export function watch(element: HTMLElement): void {
  if (typeof IntersectionObserver === "undefined") return;
  const observer = new IntersectionObserver((entries) => { const last = entries.at(-1); if (last) element.toggleAttribute("data-offscreen", !last.isIntersecting); });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
}

/** The time, read again every `everyMs` while the tab is visible. */
export function useTick(everyMs: number): Accessor<number> {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => { if (visible()) setNow(Date.now()); }, everyMs);
  onCleanup(() => clearInterval(timer));
  return now;
}

/** The time of day, for the wall display. */
export const Tick = (props: { now: number }): JSX.Element => <>{intl(Intl.DateTimeFormat, intlLocale(), { hour: "2-digit", minute: "2-digit" }).format(props.now)}</>;

/** A number that glides to its new value; it jumps when the tab is hidden or the person asked for less motion. */
function Counter(props: { value: number; format?: (value: number) => string; class?: string; testId?: string }): JSX.Element {
  const [shown, setShown] = createSignal(props.value);
  let frame = 0;
  createEffect(on(() => props.value, (to) => {
    cancelAnimationFrame(frame);
    const from = shown();
    if (reduced() || !visible() || from === to) { setShown(to); return; }
    const start = performance.now();
    const step = (now: number): void => {
      const progress = Math.min(1, (now - start) / 600);
      setShown(from + (to - from) * (1 - (1 - progress) ** 3));
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }, { defer: true }));
  onCleanup(() => cancelAnimationFrame(frame));
  return <span class={`tabular ${props.class ?? ""}`} data-testid={props.testId} data-value={props.value}>{(props.format ?? ((value: number) => String(Math.round(value))))(shown())}</span>;
}

/** An arc around something: `fraction` of the circle, in the colour of its meaning. Decorative; the number it stands for is written beside it. */
export function Ring(props: { fraction: number | null; size?: number; tone?: string; children?: JSX.Element; class?: string }): JSX.Element {
  const size = (): number => props.size ?? 40;
  return (
    <span class={`relative inline-grid shrink-0 place-items-center ${props.class ?? ""}`} style={{ width: `${size()}px`, height: `${size()}px` }}>
      <svg viewBox="0 0 36 36" class="absolute inset-0 size-full -rotate-90 rtl:scale-x-[-1]" aria-hidden="true" fill="none" stroke-width="3.2">
        <circle cx="18" cy="18" r="15.5" stroke="var(--rule-2)" />
        <Show when={props.fraction !== null}>
          <circle cx="18" cy="18" r="15.5" pathLength="100" stroke={props.tone ?? "var(--accent)"} stroke-linecap="round" stroke-dasharray={`${Math.max(1.5, (props.fraction ?? 0) * 100)} 100`} class="live-arc" />
        </Show>
      </svg>
      <span class="relative">{props.children}</span>
    </span>
  );
}

const STAGE_TONE: Record<Stage, string> = { queued: "var(--ink-gray-5)", running: "var(--accent)", checking: "var(--ink-blue-8)", needs: "var(--needs)", done: "var(--ink-gray-8)", failed: "var(--bad)" };

/** The flow of work: the six counts in a row, thin ribbons between them whose width follows the count, and the last hour's activity underneath. */
export function River(props: { counts: StageCounts; goals: { readonly done: number; readonly failed: number }; activity: readonly number[]; ambient?: boolean }): JSX.Element {
  const links = createMemo(() => ribbons(flowLinks(props.counts)));
  const total = (): number => STAGES.reduce((sum, stage) => sum + props.counts[stage], 0);
  const shape = createMemo(() => areaPath(props.activity, 240, 28));
  return (
    <div ref={watch} class="rounded-card border border-rule bg-sheet px-3 pt-4 pb-3 sm:px-5" data-testid="river">
      <ul class="grid grid-cols-3 gap-y-5 sm:grid-cols-6" aria-label={t("live.flow.title")}>
        <For each={STAGES}>
          {(stage) => (
            <li class="flex flex-col items-center text-center" data-stage={stage}>
              <span class={`relative grid place-items-center rounded-full px-3 ${stage === "needs" && props.counts.needs > 0 ? "live-attn" : ""}`}>
                <Counter value={props.counts[stage]} testId={`stage-${stage}`} class={`font-display font-semibold leading-none text-ink ${props.ambient ? "text-[4.5rem]" : "text-[2.75rem]"}`} />
              </span>
              <span class="mt-2 flex items-center gap-1.5 t-text font-medium text-ink-2"><span class="size-2 rounded-full" style={{ background: STAGE_TONE[stage] }} aria-hidden="true" />{t(`live.stage.${stage}`)}</span>
              <span class="t-meta text-ink-3 min-h-[1.4em] max-w-[11rem]">{stage === "done" || stage === "failed" ? tn("live.stage.ended", props.goals[stage]) : ""}</span>
            </li>
          )}
        </For>
      </ul>
      {/* Wide screens: ribbons between the columns. Phones: one bar with each stage's share. */}
      <svg viewBox="0 0 600 100" preserveAspectRatio="none" class="mt-5 hidden h-28 w-full overflow-visible sm:block rtl:scale-x-[-1]" aria-hidden="true" fill="none">
        <For each={links()}>
          {(link) => {
            // Down from where it starts, across, and up into where it ends: nested ribbons never meet.
            const path = `M${link.start} 0 C${link.start} ${link.depth * 1.33} ${link.end} ${link.depth * 1.33} ${link.end} 0`;
            return (<>
              <path d={path} stroke={STAGE_TONE[link.to]} stroke-opacity="0.26" stroke-width={link.width} stroke-linecap="round" vector-effect="non-scaling-stroke" />
              <path d={path} stroke={STAGE_TONE[link.to]} stroke-opacity="0.75" stroke-width="1.5" stroke-dasharray="3 9" class="live-flow" vector-effect="non-scaling-stroke" />
            </>);
          }}
        </For>
      </svg>
      <div class="mt-2 flex h-2 overflow-hidden rounded-full bg-wash sm:hidden" aria-hidden="true">
        <For each={STAGES}>{(stage) => <span class="h-full transition-[flex-grow] duration-500" style={{ "flex-grow": props.counts[stage], background: STAGE_TONE[stage], opacity: 0.8 }} />}</For>
        <Show when={total() === 0}><span class="h-full grow" /></Show>
      </div>
      <div class="mt-3 flex items-center gap-3 border-t border-rule pt-3">
        <svg viewBox="0 0 240 28" preserveAspectRatio="none" class="h-7 min-w-0 flex-1 rtl:scale-x-[-1]" aria-hidden="true">
          <path d={shape().area} fill="var(--accent)" fill-opacity="0.12" />
          <path d={shape().line} fill="none" stroke="var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
        </svg>
        <span class="shrink-0 t-meta text-ink-3 tabular">{tn("live.activity", props.activity.reduce((sum, n) => sum + n, 0))}</span>
      </div>
    </div>
  );
}

/** An agent's colour: teal or grey, never the orange, green or red that say a state. */
const THEMES = ["blue", "gray"] as const;
/** One agent keeps one colour. */
const themeOf = (name: string): (typeof THEMES)[number] => THEMES[[...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % THEMES.length] ?? "blue";

/** What ended an attempt, for the pill that is leaving. */
/** How a run left its slot: the state its task is in now, so a retried or checked attempt is not shown as done. */
export type Ending = "done" | "failed" | "stopped" | "running" | "ready" | "waiting" | "needs_you";
/** The mark in the ring of a run that left its slot: a tick, a cross, a square, a "!" where a person is waited for, a clock where it goes back to wait, an arrow where it goes on. */
const ENDING_MARK: Record<Ending, string> = {
  done: "M5 12.5l4.5 4.5L19 7.5", failed: "M7 7l10 10M17 7L7 17", stopped: "M8 8h8v8H8z", needs_you: "M12 6v7M12 17.5v.5",
  waiting: "M12 6v6l4 2", ready: "M12 6v6l4 2", running: "M6 12h11M13 7l5 5-5 5",
};
export interface Leaving { readonly runner: string; readonly run: QueueRun; readonly state: Ending }

/** A small line of numbers: tokens used so far, sampled each time the page read them. Drawn once there is a line to draw. */
function Spark(props: { values: readonly number[] }): JSX.Element {
  const shape = createMemo(() => areaPath(props.values, 72, 20));
  return (
    <svg viewBox="0 0 72 20" preserveAspectRatio="none" class="h-5 min-w-0 flex-1 rtl:scale-x-[-1]" aria-hidden="true">
      <path d={shape().area} fill-opacity="0.14" fill="var(--accent)" />
      <path d={shape().line} fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" class="live-spark" />
    </svg>
  );
}

const TEN_MINUTES = 600_000;

const ACTION_ICON = { tool: "lucide-wrench", native: "lucide-terminal", text: "lucide-message-circle", status: "lucide-loader" } as const;
const ACTION_TONE = { tool: "var(--accent)", native: "var(--ink-blue-8)", text: "var(--ink-gray-8)", status: "var(--ink-gray-5)" } as const;
const KIND_ICON: Record<QueueRun["kind"], string> = { work: "lucide-hammer", check: "lucide-shield-check" } as Record<QueueRun["kind"], string>;
/** The icon of what an attempt is for: a check looks, any other work builds. */
const kindIcon = (kind: string): string => (kind === "check" ? "lucide-shield-check" : kind === "plan" ? "lucide-map" : kind === "summary" ? "lucide-file-text" : (KIND_ICON[kind as QueueRun["kind"]] ?? "lucide-hammer"));

/** An attempt in a slot, as a member of the team at work: the agent with the kind of work as a badge, a speech bubble with what it is doing now, the trail of its last actions and the token stream. */
function Pill(props: { run: QueueRun; samples: readonly number[]; now: number; ending?: Ending; ambient?: boolean }): JSX.Element {
  const run = (): QueueRun => props.run;
  const elapsed = (): number => (run().startedAt ? Math.max(0, props.now - run().startedAt!) : 0);
  const tone = (): string => (props.ending === "done" ? "var(--ink-gray-8)" : props.ending === "failed" ? "var(--bad)" : props.ending === "needs_you" ? "var(--needs)" : props.ending === "stopped" || props.ending === "waiting" || props.ending === "ready" ? "var(--ink-gray-5)" : "var(--accent)");
  const last = (): QueueAction | undefined => run().doing.at(-1);
  /** What it did just before, the newest first, each once. */
  const trail = (): readonly string[] => [...new Set(run().doing.slice(0, -1).reverse().filter((action) => action.kind === "tool" || action.kind === "native").map(actionText))].filter((words) => words !== (last() ? actionText(last() as QueueAction) : "")).slice(0, 2);
  /** A line of tokens once there is one to draw: readings that differ. A level line would read as a bar. */
  const drawn = (): boolean => props.samples.some((value) => value !== props.samples[0]);
  return (
    <li class={`live-pill flex flex-col gap-2.5 rounded-card border border-rule-2 bg-sheet p-3 ${props.ending ? "live-leave" : ""}`} data-testid="live-run" data-ending={props.ending}>
      <div class="flex items-center gap-3">
        <span class="relative shrink-0">
          <Ring fraction={props.ending ? 1 : Math.min(1, elapsed() / TEN_MINUTES)} tone={tone()} size={props.ambient ? 60 : 52}>
            <Show when={props.ending} fallback={<Avatar size="md" theme={themeOf(run().agent)} label={run().agent} />}>
              <svg viewBox="0 0 24 24" class="size-5" fill="none" stroke={tone()} stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={ENDING_MARK[props.ending as Ending]} pathLength="1" class="live-check" /></svg>
            </Show>
          </Ring>
          <span class="absolute -bottom-0.5 -end-0.5 grid size-5 place-items-center rounded-full border border-rule-2 bg-sheet text-ink-2" aria-hidden="true"><Icon name={run().verify ? "lucide-terminal" : kindIcon(run().kind)} class="size-3" /></span>
        </span>
        <div class="min-w-0 flex-1">
          <p class="flex items-center gap-1.5 truncate t-text font-medium text-ink"><bdi>{run().agent}</bdi><span class="t-meta font-normal text-ink-3 tabular">· <bdi>{props.ending ? t(`state.${props.ending}`) : run().startedAt ? duration(elapsed()) : "…"}</bdi></span></p>
          <p class="mt-0.5 flex min-w-0 items-center gap-1 t-text text-ink-2"><Icon name="lucide-folder-git-2" class="size-4 text-ink-3" /><bdi class="truncate">{run().workspaceName}</bdi></p>
        </div>
      </div>
      <A href={`/w/${run().workspaceSlug}/tasks/${run().rootId}?link=${run().taskId}`} class="flex items-start gap-1.5 t-text text-ink-2 hover:underline" dir="auto"><Icon name="lucide-target" class="mt-0.5 size-4 text-ink-3" /><span class="line-clamp-2">{goalNameOf(run())}</span></A>
      <Show when={!props.ending}>
        <div class="live-bubble relative rounded-control border border-rule bg-wash px-3 py-2" data-testid="live-bubble">
          <Show when={last()} fallback={<p class="flex items-center gap-2 t-meta text-ink-3"><span class="live-typing" aria-hidden="true"><i /><i /><i /></span>{t("live.doing.thinking")}</p>}>
            {(action) => (
              <Keyed each={[action()]} by={(entry) => `${entry.at}${entry.label}`}>
                {(entry) => (
                  <p class="live-arrive flex items-start gap-2 t-text text-ink">
                    <span class="mt-px grid size-5 shrink-0 place-items-center rounded-full" style={{ background: `color-mix(in oklab, ${ACTION_TONE[entry().kind]} 16%, transparent)`, color: ACTION_TONE[entry().kind] }} aria-hidden="true"><Icon name={ACTION_ICON[entry().kind]} class="size-3" /></span>
                    <span class={`min-w-0 flex-1 ${entry().kind === "text" ? "line-clamp-3" : "truncate font-medium"}`} dir="auto"><span class="sr-only">{t(`live.doing.${entry().kind}`)}: </span>{entry().kind === "text" ? `“${actionText(entry())}”` : actionText(entry())}</span>
                    <span class="live-typing mt-1.5 shrink-0" aria-hidden="true"><i /><i /><i /></span>
                  </p>
                )}
              </Keyed>
            )}
          </Show>
        </div>
        <Show when={trail().length > 0}>
          <p class="flex min-w-0 items-center gap-1.5 t-meta text-ink-3"><Icon name="lucide-history" class="size-4 shrink-0" /><span class="shrink-0">{t("live.doing.before")}</span><bdi class="truncate">{trail().join(" · ")}</bdi></p>
        </Show>
        <Show when={drawn() || run().microUsd > 0}>
          <div class="flex items-center justify-end gap-2">
            <Show when={drawn()}><Spark values={props.samples} /></Show>
            <Show when={run().microUsd > 0}><span class="shrink-0 t-meta text-ink-3 tabular">{money(run().microUsd)}</span></Show>
          </div>
        </Show>
      </Show>
    </li>
  );
}

/** The most attempts a lane draws as cards, newest first; the rest are one compact line each, behind one button. */
const PILLS = 8;
/** The most compact lines drawn for the rest, the rest of those being counted. */
const LINES = 40;
/** Free slots are drawn one by one up to this many; more are one line that counts them. */
const FREE_DRAWN = 3;

/** An attempt that runs past the cards a lane draws: its agent, its goal and how long it has run, on one line. */
function Line(props: { run: QueueRun; now: number }): JSX.Element {
  const run = (): QueueRun => props.run;
  return (
    <li class="flex min-w-0 items-center gap-3 border-t border-rule py-1.5 first:border-t-0 t-text" data-testid="live-run-line">
      <Avatar size="sm" theme={themeOf(run().agent)} label={run().agent} />
      <bdi class="max-w-[40%] shrink-0 truncate font-medium text-ink" title={run().agent}>{run().agent}</bdi>
      <A href={`/w/${run().workspaceSlug}/tasks/${run().rootId}?link=${run().taskId}`} class="min-w-0 flex-1 truncate text-ink-2 hover:underline" dir="auto" title={goalNameOf(run())}>{goalNameOf(run())}</A>
      <span class="shrink-0 t-meta text-ink-3 tabular">{run().startedAt ? duration(Math.max(0, props.now - (run().startedAt as number))) : "…"}</span>
    </li>
  );
}

/** A runner as a lane: its slots in a row, each holding the attempt that runs there, one that just ended (leaving), or nothing. Beyond eight attempts the lane draws the newest as cards and the rest as lines. */
export function Lane(props: { runner: QueueRunner; samples: ReadonlyMap<string, readonly number[]>; leaving: readonly Leaving[]; now: number; ambient?: boolean }): JSX.Element {
  const r = (): QueueRunner => props.runner;
  const mine = (): readonly Leaving[] => props.leaving.filter((entry) => entry.runner === r().id).slice(0, PILLS);
  const used = (): number => r().occupied.length + r().hiddenOccupied;
  const free = (): number => Math.max(0, r().slots - used() - mine().length);
  const newest = createMemo((): readonly QueueRun[] => [...r().occupied].sort((a, b) => (b.startedAt ?? Infinity) - (a.startedAt ?? Infinity)));
  const cards = (): readonly QueueRun[] => newest().slice(0, PILLS);
  const rest = (): readonly QueueRun[] => newest().slice(PILLS);
  return (
    <li ref={watch} class="rounded-card border border-rule bg-sheet p-4" data-testid="live-lane">
      <div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class={`size-2 rounded-full ${r().online ? "bg-accent live-breathe" : "bg-ink-gray-4"}`} aria-hidden="true" />
        <h3 class="t-head text-ink">{r().name}</h3>
        <span class="t-meta text-ink-3">{r().online ? t("queue.runner.online") : t("queue.runner.offline")} · <span data-testid="live-slots">{tn("queue.runner.slots", r().slots, { used: used() })}</span></span>
      </div>
      <ul class="grid gap-3 sm:grid-cols-2">
        <Keyed each={cards()} by={(run) => run.attemptId}>{(run) => <Pill run={run()} samples={props.samples.get(run().attemptId) ?? []} now={props.now} ambient={props.ambient} />}</Keyed>
        <For each={mine()}>{(entry) => <Pill run={entry.run} samples={[]} now={props.now} ending={entry.state} ambient={props.ambient} />}</For>
        <Show when={free() > 0 && free() <= FREE_DRAWN}>
          <For each={Array.from({ length: free() })}>{() => <li class="live-free flex min-h-[7rem] items-center rounded-control border border-dashed border-rule-2 px-3 t-meta text-ink-3">{t("queue.slot.free")}</li>}</For>
        </Show>
      </ul>
      <Show when={rest().length > 0}>
        <Disclosure lazy id={`live-rest-${r().id}`} class="mt-3" summary={<span class="t-text text-ink-2">{tn("live.lane.more", rest().length)}</span>}>
          <ul class="mt-1" aria-label={t("live.lane.more.list", { name: r().name })}>
            <For each={rest().slice(0, LINES)}>{(run) => <Line run={run} now={props.now} />}</For>
          </ul>
          <Show when={rest().length > LINES}><p class="mt-1 t-meta text-ink-3">{tn("live.lane.rest", rest().length - LINES)}</p></Show>
        </Disclosure>
      </Show>
      <Show when={r().hiddenOccupied > 0 || free() > FREE_DRAWN}>
        <p class="mt-3 flex flex-wrap gap-x-4 gap-y-1 t-meta text-ink-3">
          <Show when={r().hiddenOccupied > 0}><span>{tn("live.lane.hidden", r().hiddenOccupied)}</span></Show>
          <Show when={free() > FREE_DRAWN}><span>{tn("live.lane.free", free())}</span></Show>
        </p>
      </Show>
    </li>
  );
}

/** What an event reads as, with the agent and the goal in it. */
const eventText = (group: FeedGroup): string => t(`live.event.${group.kind}`, { agent: group.agent ? isolate(group.agent) : t("live.event.someone"), goal: isolate(group.goalTitle), title: isolate(titleOf(group)) });

const FEED_ICON: Record<string, string> = {
  "goal-done": "lucide-trophy", "goal-unmade": "lucide-circle-slash", "goal-failed": "lucide-circle-x", "goal-started": "lucide-rocket", "task-done": "lucide-circle-check", "task-failed": "lucide-circle-x", "task-started": "lucide-play", "task-stopped": "lucide-square",
  approval: "lucide-key-round", "check-failed": "lucide-shield-alert", "check-passed": "lucide-shield-check", approved: "lucide-thumbs-up", question: "lucide-message-circle-question", plan: "lucide-map", "sign-off": "lucide-signature", judge: "lucide-scale", "failed-subtask": "lucide-triangle-alert",
};

/** The feed: one line per kind of thing that happened to a goal, newest first, with a count when it happened many times. */
const FEED_SHOWN = 12;
export function Feed(props: { groups: readonly FeedGroup[]; now: number; shared: boolean }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const drawn = (): readonly FeedGroup[] => (all() ? props.groups : props.groups.slice(0, FEED_SHOWN));
  return (
    <Show when={props.groups.length > 0} fallback={<p class="px-1 py-6 text-center t-meta text-ink-3">{t("live.feed.empty")}</p>}>
      <ol class="flex flex-col" data-testid="live-feed">
        <Keyed each={drawn()} by={(group) => group.id}>
          {(group) => (
            <li class="live-arrive flex items-start gap-3 border-b border-rule py-2.5 last:border-b-0">
              <Show when={group().agent && !group().kind.startsWith("goal")} fallback={<span class="grid size-8 shrink-0 place-items-center rounded-full bg-wash text-ink-2" aria-hidden="true"><Icon name="lucide-target" /></span>}><Avatar size="xl" theme={themeOf(group().agent ?? "")} label={group().agent ?? ""} /></Show>
              <div class="min-w-0 flex-1">
                <A href={`/w/${group().slug}/tasks/${group().rootId}?link=${group().taskId}`} class="t-text text-ink hover:underline" dir="auto">{eventText(group())}</A>
                <Show when={group().count > 1}><span class="ms-2 rounded-full bg-wash-2 px-1.5 t-meta font-semibold leading-[1.125rem] text-ink-gray-8 tabular"><span aria-hidden="true">×{group().count}</span><span class="sr-only">{tn("live.feed.times", group().count)}</span></span></Show>
                <p class="t-meta text-ink-3"><Show when={props.shared}>{group().workspace} · </Show>{ago(group().at, props.now)}</p>
              </div>
              <Icon name={FEED_ICON[group().kind] ?? "lucide-circle-alert"} class={`mt-1 size-4 ${group().kind.endsWith("failed") || group().kind === "check-failed" ? "text-bad" : group().kind === "check-passed" ? "text-ok" : group().kind.endsWith("done") || group().kind === "goal-unmade" || group().kind === "approved" ? "text-ink-2" : group().kind.endsWith("started") ? "text-accent-text" : group().kind === "task-stopped" ? "text-ink-3" : "text-needs-text"}`} />
            </li>
          )}
        </Keyed>
      </ol>
      <Show when={props.groups.length > FEED_SHOWN}>
        <button type="button" class="link mt-2 t-meta" aria-expanded={all()} onClick={() => setAll(!all())}>{all() ? t("live.feed.less") : tn("live.feed.more", props.groups.length - FEED_SHOWN)}</button>
      </Show>
    </Show>
  );
}

/** Spend today against the cap, with the last fourteen days behind it; the tokens running now are under Details. */
export function Ticker(props: { spent: number; cap: number; days: readonly number[]; tokens: number }): JSX.Element {
  const shape = createMemo(() => areaPath(props.days, 280, 56, 4));
  const share = (): number => (props.cap > 0 ? Math.min(1, props.spent / props.cap) : 0);
  return (
    <section class="flex flex-col gap-3 rounded-card border border-rule bg-sheet p-4" aria-labelledby="live-cost">
      <h2 id="live-cost" class="t-meta font-medium text-ink-3">{t("live.cost.title")}</h2>
      <div class="flex flex-wrap items-baseline gap-x-2">
        <Counter value={props.spent} format={(value) => sentenceStart(money(value))} class="font-display text-3xl font-semibold text-ink" testId="live-spend" />
        <span class="t-meta text-ink-3">{props.cap > 0 ? t("live.cost.cap", { cap: exactMoney(props.cap) }) : t("spend.nocap")}</span>
      </div>
      <Show when={props.cap > 0}><div class="h-1.5 overflow-hidden rounded-full bg-wash" aria-hidden="true"><div class="h-full rounded-full transition-[width] duration-700" style={{ width: `${share() * 100}%`, background: share() > 0.85 ? "var(--bad)" : "var(--accent)" }} /></div></Show>
      <svg viewBox="0 0 280 56" preserveAspectRatio="none" class="h-14 w-full rtl:scale-x-[-1]" role="img" aria-label={t("live.cost.days")}>
        <path d={shape().area} fill="var(--accent)" fill-opacity="0.12" />
        <path d={shape().line} fill="none" stroke="var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
      </svg>
      <Disclosure id="live-cost" summary={t("common.details")}>
        <p class="mt-1 t-meta text-ink-3"><Counter value={props.tokens} format={count} class="font-medium text-ink-2" /> {t("live.cost.tokens")}</p>
      </Disclosure>
    </section>
  );
}

/** A workspace as a tile: a ring for how much of today's work finished, what runs and what needs you, and its week when opened. */
export function Tile(props: { workspace: OverviewWorkspace }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const w = (): OverviewWorkspace => props.workspace;
  const rate = (): number | null => successRate(w().doneToday, w().failedToday);
  const week = (): number[] => w().days.slice(-7).map((day) => day.done);
  const shape = createMemo(() => areaPath(week(), 160, 36, 3));
  return (
    <li class={`rounded-card border bg-sheet p-4 ${w().needsYou > 0 ? "border-[var(--needs-line)]" : "border-rule"}`} data-testid="live-tile">
      <button type="button" class="flex w-full items-center gap-3 rounded-control text-start focus-visible:focus-ring" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Ring fraction={rate()} tone={rate() !== null && (rate() as number) < 0.5 ? "var(--bad)" : "var(--accent)"} size={48}>
          <span class="t-meta font-semibold text-ink tabular">{rate() === null ? "–" : `${Math.round((rate() as number) * 100)}`}</span>
        </Ring>
        <span class="min-w-0 flex-1">
          <span class="block truncate t-text font-medium text-ink">{w().name}</span>
          <span class="block t-meta text-ink-3">{rate() === null ? t("live.tile.rate.none") : t("live.tile.rate", { n: Math.round((rate() as number) * 100) })}</span>
        </span>
        <span class="flex shrink-0 flex-col items-end gap-0.5 t-meta tabular">
          <span class="text-ink-2">{t("live.tile.running", { n: w().attemptsRunning })}</span>
          <Show when={w().needsYou > 0}><span class="font-medium text-needs-text">{t("live.tile.needs", { n: w().needsYou })}</span></Show>
        </span>
        <Icon name="lucide-chevron-down" class={`size-4 text-ink-3 transition-transform ${open() ? "rotate-180" : ""}`} />
      </button>
      <Show when={open()}>
        <div class="live-arrive mt-3 flex flex-col gap-3 border-t border-rule pt-3">
          <svg viewBox="0 0 160 36" preserveAspectRatio="none" class="h-9 w-full rtl:scale-x-[-1]" aria-hidden="true">
            <path d={shape().area} fill="var(--accent)" fill-opacity="0.12" />
            <path d={shape().line} fill="none" stroke="var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke" />
          </svg>
          <p class="t-meta text-ink-3">{t("live.tile.detail", { done: w().doneToday, failed: w().failedToday, waiting: w().attemptsWaiting, spent: spentToday([w()]) })}</p>
          <div class="flex flex-wrap gap-x-4 gap-y-1 t-text">
            <A href={`/w/${w().slug}`} class="font-medium text-accent-text hover:underline">{t("live.tile.open")}</A>
            <A href={`/w/${w().slug}/work`} class="text-ink-2 hover:underline">{t("nav.work")}</A>
            <A href={`/w/${w().slug}/live`} class="text-ink-2 hover:underline">{t("live.tile.live")}</A>
          </div>
        </div>
      </Show>
    </li>
  );
}
