import { createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { Keyed } from "../lib/keyed";
import { scaled, Windowed } from "./work/Windowed";
import { Button, createMediaQuery } from "@talelk/newui-atoms";
import type { Task, TaskSummary } from "@brain/contracts";
import { direction, intlLocale, t, tn } from "../i18n";
import { useNow } from "../lib/clock";
import { dateTime, duration, isolate, money, titleOf } from "../lib/format";
import { buildTimeline, elapsedLabel, fractionOf, pan, SHORT_SPAN_MS, ticks, zoom, type Timeline as Model, type TimelineBar, type TimelineRow, type TimelineWait, type View } from "../lib/timeline";
import { intl } from "../lib/intl";

/**
 * The Timeline of a goal: a Gantt of its attempts (lib/timeline.ts has the data and the arithmetic). Bars, marks and ticks are drawn as elements positioned by
 * logical, percentage offsets, so a bar is a real button that takes the focus, and right-to-left mirrors the whole axis. The list of attempts is behind it as a table.
 */
const KINDS = ["work", "plan", "check", "judge", "act"] as const;
/** Whom a run that ended unfinished waits for: a person (its call or question), or nobody, as it goes on by itself. */
const heldFor = (bar: TimelineBar): "person" | "own" | undefined => (bar.state !== "held" ? undefined : bar.yield === null || bar.yield === "approval" || bar.yield === "question" ? "person" : "own");
/** The attempts a table lists at first, and each time more are asked for. */
const TABLE_ROWS = 50;
const LANE = 28;
/** The strip above a row's bars that holds the waits for a person: as tall as the least a finger or a pointer can hit. */
const STRIP = 24;
/** Below this width the attempts are read as a table first: bars of a few pixels say nothing on a phone. */
const NARROW = "(max-width: 639px)";

const tickLabel = (at: number, span: number): string =>
  intl(Intl.DateTimeFormat, intlLocale(), span > 2 * 86_400_000 ? { day: "numeric", month: "short" } : span > 600_000 ? { hour: "2-digit", minute: "2-digit" } : { minute: "2-digit", second: "2-digit" }).format(at);

export function Timeline(props: { record: Task; selected: string; onSelect: (id: string) => void }): JSX.Element {
  const now = useNow(3000);
  const narrow = createMediaQuery(NARROW);
  const [asked, setAsked] = createSignal<"chart" | "table">();
  const [listed, setListed] = createSignal(false);
  /** How many attempts the table lists before a person asks for more. */
  const [rows, setRows] = createSignal(TABLE_ROWS);
  const drawn = (): boolean => (asked() ?? (narrow() ? "table" : "chart")) === "chart";
  /** The clock only moves while the goal can still change: a finished goal's model is built once, so its rows and bars keep their identity (and a keyboard user's focus). */
  const settled = (): boolean => ["done", "failed", "stopped"].includes(props.record.state) && props.record.subtasks.every((task) => ["done", "failed", "stopped"].includes(task.state));
  const clock = createMemo((previous: number): number => (settled() ? previous : now()), Date.now());
  const model = createMemo((): Model => buildTimeline(props.record, clock()));
  const whole = (): View => ({ from: model().start, to: model().end });
  const [custom, setCustom] = createSignal<View>();
  const view = (): View => custom() ?? whole();
  const [critical, setCritical] = createSignal(false);
  const [focus, setFocus] = createSignal<string>();
  const [plot, setPlot] = createSignal<HTMLElement>();
  const rtl = (): boolean => direction() === "rtl";
  const zoomed = (): boolean => custom() !== undefined;
  const change = (next: View): void => { setCustom(next.to - next.from >= whole().to - whole().from - 1 ? undefined : next); };
  const zoomBy = (factor: number, anchor = 0.5): void => change(zoom(view(), whole(), factor, rtl() ? 1 - anchor : anchor));
  const panBy = (by: number): void => change(pan(view(), whole(), rtl() ? -by : by));
  const offset = (): number => -new Date().getTimezoneOffset() * 60_000;

  const tasks = createMemo(() => new Map<string, TaskSummary>([props.record, ...props.record.subtasks].map((task) => [task.id, task])));
  const label = (taskId: string): string => (taskId === props.record.id ? t("graph.goal") : titleOf(tasks().get(taskId) as TaskSummary));
  const bars = createMemo((): TimelineBar[] => model().groups.flatMap((group) => group.rows.flatMap((row) => row.bars)));
  const barById = (id: string | undefined): TimelineBar | undefined => bars().find((bar) => bar.id === id);

  const at = (time: number): string => `${fractionOf(view(), time) * 100}%`;
  const wide = (from: number, to: number): string => `${Math.max(0, ((to - from) / (view().to - view().from)) * 100)}%`;
  const inView = (from: number, to: number): boolean => to >= view().from && from <= view().to;

  /** Zoom with a pinch or ctrl and the wheel, move sideways with shift and the wheel or a sideways swipe, drag to move; a plain wheel scrolls the page. */
  const wire = (element: HTMLElement): void => {
    const wheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); const box = (plot() ?? element).getBoundingClientRect(); zoomBy(event.deltaY < 0 ? 1.4 : 1 / 1.4, Math.min(1, Math.max(0, (event.clientX - box.left) / box.width))); }
      else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) { event.preventDefault(); panBy((event.shiftKey ? event.deltaY : event.deltaX) / (plot() ?? element).getBoundingClientRect().width); }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    onCleanup(() => element.removeEventListener("wheel", wheel));
  };
  let drag: { x: number; from: View } | undefined;
  const move = (event: PointerEvent): void => {
    const element = plot();
    if (!drag || !element) return;
    const by = ((drag.x - event.clientX) / element.getBoundingClientRect().width) * (rtl() ? -1 : 1);
    change(pan(drag.from, whole(), by));
  };

  const kindOf = (bar: TimelineBar): string => t(`attempt.kind.${bar.verify ? "verify" : bar.replan ? "replan" : bar.kind}`);
  const stateOf = (bar: TimelineBar): string => (bar.yield ? t(`yield.${bar.yield}`) : t(`attempt.state.${bar.state}`));
  const describe = (bar: TimelineBar): string => {
    const waited = bar.start - bar.queuedAt;
    return [`${kindOf(bar)}, ${bar.agent}${bar.round > 1 ? `, ${t("graph.round", { round: bar.round })}` : ""}${bar.retry ? `, ${t("timeline.retry")}` : ""}`, stateOf(bar), duration(bar.end - bar.start),
      ...(waited >= 1000 ? [t("timeline.waited", { time: duration(waited) })] : []), ...(bar.tokens > 0 ? [t("timeline.tokens", { n: bar.tokens.toLocaleString(intlLocale()) })] : []), ...(bar.microUsd > 0 ? [money(bar.microUsd)] : [])].join(" · ");
  };
  /** Whether the chart draws a wait of a kind. */
  const waited = (of: (kind: TimelineWait["kind"]) => boolean): boolean => model().groups.some((group) => group.rows.some((row) => row.waits.some((wait) => of(wait.kind))));
  const waitText = (wait: TimelineWait): string => `${t(`timeline.wait.${wait.kind}`, { tool: isolate(wait.tool) })}: ${wait.open ? t("timeline.wait.open", { time: duration(wait.to - wait.from) }) : duration(wait.to - wait.from)}`;
  const readout = (): string => {
    const shown = barById(focus());
    if (shown) return `${label(shown.taskId)}: ${describe(shown)}`;
    const mine = bars().filter((bar) => bar.taskId === props.selected);
    const last = mine.at(-1);
    return last ? `${label(last.taskId)}: ${describe(last)}${mine.length > 1 ? ` (${tn("timeline.attempts", mine.length)})` : ""}` : t("timeline.hint");
  };
  const height = (row: TimelineRow): number => row.lanes * LANE + (row.waits.length > 0 ? STRIP : 0) + 8;
  const top = (row: TimelineRow, lane: number): number => (row.waits.length > 0 ? STRIP : 0) + lane * LANE + 4;

  const table = (): JSX.Element => (
    <div class="overflow-x-auto" tabindex="0" role="region" aria-label={t("timeline.table")}>
      {/* On a phone each attempt is a block, so nothing is cut: the roles keep it a table. */}
      <table class="tl-attempts w-full t-text sm:min-w-[34rem]" role="table">
        <thead role="rowgroup"><tr class="text-start text-ink-3" role="row">
          <For each={["timeline.col.task", "timeline.col.attempt", "timeline.col.state", "timeline.col.start", "timeline.col.duration", "timeline.col.waited", "timeline.col.cost"] as const}>{(key) => <th role="columnheader" scope="col" class={`py-1 pe-3 text-start font-medium ${key === "timeline.col.start" || key === "timeline.col.waited" ? "max-sm:hidden" : ""}`}>{t(key)}</th>}</For>
        </tr></thead>
        <tbody role="rowgroup">
          <Keyed each={bars().slice(0, rows())} by={(bar) => bar.id}>
            {(bar) => (
              <tr class="border-t border-rule" role="row">
                <td role="cell" class="py-1.5 pe-3"><bdi>{label(bar().taskId)}</bdi></td>
                <td role="cell" class="py-1.5 pe-3 sm:whitespace-nowrap">{kindOf(bar())}, <bdi>{bar().agent}</bdi>{bar().round > 1 ? `, ${t("graph.round", { round: bar().round })}` : ""}</td>
                <td role="cell" class="py-1.5 pe-3 sm:whitespace-nowrap">{stateOf(bar())}</td>
                <td role="cell" class="py-1.5 pe-3 whitespace-nowrap max-sm:hidden">{dateTime(bar().start)}</td>
                <td role="cell" class="py-1.5 pe-3 whitespace-nowrap tabular">{duration(bar().end - bar().start)}</td>
                <td role="cell" class="py-1.5 pe-3 whitespace-nowrap tabular max-sm:hidden">{duration(bar().start - bar().queuedAt)}</td>
                <td role="cell" class="py-1.5 whitespace-nowrap tabular">{bar().microUsd > 0 ? money(bar().microUsd) : "–"}</td>
              </tr>
            )}
          </Keyed>
        </tbody>
      </table>
      <Show when={bars().length > rows()}><Button variant="ghost" size="sm" class="mt-1" data-more onClick={() => setRows(rows() + TABLE_ROWS)}>{t("evidence.more", { n: bars().length - rows() })}</Button></Show>
    </div>
  );

  return (
    <section class="tl" data-critical={critical()} aria-label={t("timeline.label")} data-testid="timeline" onKeyDown={(event) => {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === "+" || event.key === "=") zoomBy(1.5);
      else if (event.key === "-") zoomBy(1 / 1.5);
      else if (event.key === "0") setCustom(undefined);
    }}>
      <Show when={narrow()}>
        <div class="segmented mb-3" role="group" aria-label={t("timeline.shown")}>
          <button type="button" aria-pressed={!drawn()} onClick={() => setAsked("table")}>{t("timeline.shown.table")}</button>
          <button type="button" aria-pressed={drawn()} onClick={() => setAsked("chart")}>{t("timeline.shown.chart")}</button>
        </div>
      </Show>
      <Show when={drawn()}>
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <div class="flex items-center gap-1" role="group" aria-label={t("timeline.zoom")}>
          <Button variant="outline" size="sm" icon="lucide-zoom-in" aria-label={t("timeline.zoomIn")} onClick={() => zoomBy(1.5)} />
          <Button variant="outline" size="sm" icon="lucide-zoom-out" aria-label={t("timeline.zoomOut")} disabled={!zoomed()} onClick={() => zoomBy(1 / 1.5)} />
          <Button variant="outline" size="sm" icon="lucide-chevron-left" aria-label={t("timeline.earlier")} disabled={!zoomed()} onClick={() => panBy(-0.5)} />
          <Button variant="outline" size="sm" icon="lucide-chevron-right" aria-label={t("timeline.later")} disabled={!zoomed()} onClick={() => panBy(0.5)} />
          <Button variant="ghost" size="sm" disabled={!zoomed()} onClick={() => setCustom(undefined)}>{t("timeline.fit")}</Button>
        </div>
        <label class="ms-auto flex cursor-pointer items-center gap-2 t-text text-ink-2">
          <input type="checkbox" class="size-4 accent-[var(--accent)]" checked={critical()} onChange={(event) => setCritical(event.currentTarget.checked)} />
          {t("timeline.critical")}
        </label>
      </div>

      <div class="tl-grid" ref={wire}>
        <div class="tl-axis" aria-hidden="true" ref={setPlot}>
          {/* A short goal's axis counts from its start: clock times of a few seconds apart say nothing. */}
          <For each={ticks(view(), narrow() ? 4 : 7, view().to - view().from <= SHORT_SPAN_MS ? -model().start : offset())}>{(tick) => <span class="tl-tick-label" style={{ "inset-inline-start": at(tick) }}>{view().to - view().from <= SHORT_SPAN_MS ? elapsedLabel(tick - model().start) : tickLabel(tick, view().to - view().from)}</span>}</For>
        </div>
        {/* Groups, rows, waits, bars and ticks are kept by their ids: an answer every few seconds changes the bars that changed and nothing else. */}
        <Keyed each={model().groups} by={(group) => group.agent}>
          {(group) => (
            <section class="tl-group" aria-label={isolate(group().agent || t("timeline.agent.none"))}>
              <h2 class="tl-agent">{isolate(group().agent || t("timeline.agent.none"))}</h2>
              <Windowed items={group().rows} key={(row) => row.taskId} height={(row) => scaled(height(row) + 36)} label={isolate(group().agent || t("timeline.agent.none"))} measure>
                  {(row) => (
                    <li class="tl-row" data-selected={props.selected === row().taskId} data-critical-row={model().critical.has(row().taskId)} data-state={row().state}>
                      <button type="button" class="tl-label" aria-current={props.selected === row().taskId ? "true" : undefined} onClick={() => props.onSelect(row().taskId)}>
                        <span class="truncate" dir="auto">{label(row().taskId)}</span>
                        <Show when={model().critical.has(row().taskId)}><span class="tl-flag" title={t("timeline.critical.row")}><span class="lucide-flag" aria-hidden="true" /><span class="sr-only">{t("timeline.critical.row")}</span></span></Show>
                      </button>
                      <div class="tl-plot" style={{ height: `${height(row())}px` }} onPointerDown={(event) => { if (!(event.target as HTMLElement).closest("button")) { drag = { x: event.clientX, from: view() }; event.currentTarget.setPointerCapture(event.pointerId); } }} onPointerMove={move} onPointerUp={() => { drag = undefined; }} onPointerCancel={() => { drag = undefined; }}>
                        <For each={ticks(view(), 7, offset())}>{(tick) => <span class="tl-grid-line" aria-hidden="true" style={{ "inset-inline-start": at(tick) }} />}</For>
                        <Keyed each={row().waits} by={(wait) => wait.id}>
                          {(wait) => (
                            <Show when={inView(wait().from, wait().to)}>
                              <button type="button" class="tl-wait" data-open={wait().open} data-kind={wait().kind} style={{ "inset-inline-start": at(wait().from), "inline-size": wide(wait().from, wait().to) }} title={waitText(wait())} aria-label={waitText(wait())} onClick={() => props.onSelect(row().taskId)} />
                            </Show>
                          )}
                        </Keyed>
                        <Keyed each={row().bars} by={(bar) => bar.id}>
                          {(bar) => (
                            <Show when={inView(bar().queuedAt, bar().end)}>
                              <Show when={bar().start - bar().queuedAt > 0}><span class="tl-queued" aria-hidden="true" style={{ "inset-inline-start": at(bar().queuedAt), "inline-size": wide(bar().queuedAt, bar().start), top: `${top(row(), bar().lane)}px` }} /></Show>
                              <button type="button" class="tl-bar" data-kind={bar().kind} data-state={bar().state} data-held={heldFor(bar())} data-selected={props.selected === row().taskId} title={describe(bar())} aria-label={`${label(row().taskId)}: ${describe(bar())}`}
                                style={{ "inset-inline-start": at(bar().start), "inline-size": wide(bar().start, bar().end), top: `${top(row(), bar().lane)}px` }}
                                onClick={() => props.onSelect(row().taskId)} onPointerEnter={() => setFocus(bar().id)} onPointerLeave={() => setFocus(undefined)} onFocus={() => setFocus(bar().id)} onBlur={() => setFocus(undefined)}>
                                <span class="tl-bar-text">{kindOf(bar())}{bar().round > 1 ? ` ${t("timeline.round.short", { round: bar().round })}` : ""}<Show when={bar().retry}> <span class="lucide-rotate-cw" aria-hidden="true" /></Show></span>
                              </button>
                            </Show>
                          )}
                        </Keyed>
                        <Keyed each={row().ticks} by={(call) => `${call.attemptId}:${call.at}:${call.tool}`}>
                          {(call) => {
                            const lane = (): number => row().bars.find((bar) => bar.id === call().attemptId)?.lane ?? 0;
                            const text = (): string => t(call().failed ? "timeline.call.failed" : "timeline.call", { tool: isolate(call().tool) });
                            return <Show when={inView(call().at, call().at)}><button type="button" class="tl-call" data-failed={call().failed} title={text()} aria-label={`${label(row().taskId)}: ${text()}`} style={{ "inset-inline-start": at(call().at), top: `${top(row(), lane()) - 1}px` }} onClick={() => props.onSelect(row().taskId)} /></Show>;
                          }}
                        </Keyed>
                      </div>
                    </li>
                  )}
              </Windowed>
            </section>
          )}
        </Keyed>
      </div>

      <Show when={model().groups.length === 0}><p class="py-6 text-center t-text text-ink-3">{t("timeline.empty")}</p></Show>
      {/* Its height holds on a phone whatever it says: a page that grew or shrank under a finger would move the bar being touched. */}
      <p class="mt-3 min-h-[2.5rem] t-text text-ink-2 max-sm:min-h-[6.25rem]" aria-live="polite" data-testid="timeline-readout">{readout()}</p>
      {/* The legend names what the chart shows, and nothing else. */}
      <ul class="mt-2 flex flex-wrap gap-x-4 gap-y-1.5 t-meta text-ink-3" aria-label={t("timeline.legend")}>
        <For each={KINDS.filter((kind) => bars().some((bar) => bar.kind === kind))}>{(kind) => <li class="flex items-center gap-1.5"><span class="tl-swatch" data-kind={kind} aria-hidden="true" />{t(`attempt.kind.${kind}`)}</li>}</For>
        <Show when={bars().some((bar) => bar.state === "failed")}><li class="flex items-center gap-1.5"><span class="tl-swatch" data-kind="work" data-state="failed" aria-hidden="true" />{t("attempt.state.failed")}</li></Show>
        <For each={(["person", "own"] as const).filter((held) => bars().some((bar) => heldFor(bar) === held))}>{(held) => <li class="flex items-center gap-1.5"><span class="tl-swatch" data-kind="work" data-held={held} aria-hidden="true" />{t(`timeline.legend.held.${held}`)}</li>}</For>
        <Show when={waited((kind) => kind !== "outside")}><li class="flex items-center gap-1.5"><span class="tl-swatch tl-swatch-wait" aria-hidden="true" />{t("timeline.legend.person")}</li></Show>
        <Show when={waited((kind) => kind === "outside")}><li class="flex items-center gap-1.5"><span class="tl-swatch tl-swatch-outside" aria-hidden="true" />{t("timeline.legend.outside")}</li></Show>
        <Show when={bars().some((bar) => bar.start > bar.queuedAt)}><li class="flex items-center gap-1.5"><span class="tl-swatch tl-swatch-queued" aria-hidden="true" />{t("timeline.legend.queued")}</li></Show>
      </ul>
      </Show>
      <Show when={model().notStarted > 0}><p class="mt-2 t-meta text-ink-3">{tn("timeline.notStarted", model().notStarted)}</p></Show>

      {/* Under the chart, closed until asked for; where there is no chart, the table is what is shown. */}
      <Show when={drawn()} fallback={table()}>
        <details class="mt-4" onToggle={(event) => { if (event.currentTarget.open) setListed(true); }}>
          <summary class="cursor-pointer t-text font-medium text-ink-2">{t("timeline.table")}</summary>
          {/* Made when it is first opened: two hundred attempts are a table of sixteen hundred cells. */}
          <div class="mt-2"><Show when={listed()}>{table()}</Show></div>
        </details>
      </Show>
    </section>
  );
}
