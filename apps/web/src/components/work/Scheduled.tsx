import { createSignal, For, Show, type JSX } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { ScheduleItem } from "@brain/contracts";
import { useAction, type Loaded } from "../../data/api";
import { offline } from "../../data/live";
import { useSession } from "../../data/session";
import { human, t, tn } from "../../i18n";
import { Ago } from "../ui/Ago";
import { useNow } from "../../lib/clock";
import { inZone, webhookWords, words } from "../../lib/schedule";
import { saveTrigger, ScheduleDialog } from "../Schedule";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/Icon";
import { Empty, Failure, NoMatch, Ready } from "../ui/states";
import { Count, StateWord } from "../ui/StateWord";
import { GroupedList, type Group } from "./Grouped";
import { matches, type WorkScope } from "./scope";

type Schedules = Loaded<{ readonly schedules: readonly ScheduleItem[] }>;

/** The workspaces the person may write a schedule in: schedules are part of a Play's file, an admin's to change. */
const useCanSchedule = (scope: WorkScope): (() => boolean) => {
  const session = useSession();
  return () => session.workspaces().some((workspace) => workspace.status === "active" && workspace.role === "admin" && !workspace.viaPublic && (!scope.workspace() || scope.workspace()?.id === workspace.id));
};

/** The tab's own action: schedule a Play. */
export function AddSchedule(props: { scope: WorkScope }): JSX.Element {
  const can = useCanSchedule(props.scope);
  const [open, setOpen] = createSignal(false);
  return (
    <Show when={can()}>
      <Button variant="outline" size="md" iconLeft="lucide-calendar-plus" onClick={() => setOpen(true)}>{t("schedule.add")}</Button>
      <ScheduleDialog open={open()} onOpenChange={setOpen} workspaceId={props.scope.workspace()?.id} />
    </Show>
  );
}

/** One scheduled or webhook Play: when it starts in words, what happened last; what it does is under Details. */
function Row(props: { item: ScheduleItem; shared: boolean; onEdit: (item: ScheduleItem) => void }): JSX.Element {
  const item = (): ScheduleItem => props.item;
  const admin = (): boolean => item().role === "admin";
  const toggle = useAction(async () => {
    const trigger = item().kind === "schedule" ? { schedule: item().spec, ...(item().paused ? {} : { paused: true as const }) } : undefined;
    if (trigger) await saveTrigger(item().workspaceId, item().play, trigger);
  });
  const at = (): string => `/w/${item().workspaceSlug}`;
  const title = (): string => human(item().translations, ["title"], item().title);
  return (
    <li class="px-(--pad) py-2.5 hover:bg-wash focus-within:bg-wash" data-key={`${item().workspaceId}:${item().play}`} data-testid="schedule-row">
      <div class="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 basis-64">
          <div class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h3 class="flex flex-wrap items-center gap-x-2 gap-y-1 t-head text-ink">
              <A class="rounded-control hover:underline" href={`${at()}/knowledge/plays/${item().play}`}><bdi>{title()}</bdi></A>
              <Show when={item().kind === "webhook"}><Badge theme="gray" size="sm" prefix={<Icon name="lucide-webhook" class="size-3" />} label={t("schedule.kind.webhook")} /></Show>
              <Show when={item().kind === "schedule" && item().paused}><Badge theme="gray" size="sm" prefix={<Icon name="lucide-pause" class="size-3" />} label={t("schedule.paused")} /></Show>
            </h3>
            <p class="t-text text-ink-2">{item().kind === "schedule" ? words(item().spec, item().timezone) : webhookWords(item().spec)}</p>
          </div>
          <p class="flex flex-wrap gap-x-3 t-meta text-ink-3">
            <Show when={props.shared}><span>{item().workspaceName}</span></Show>
            <span>
              {t("schedule.next")}: <Show when={item().nextRunAt} fallback={<span class="text-ink-2">{item().kind === "webhook" ? t("schedule.next.webhook") : item().paused ? t("schedule.next.paused") : t("schedule.next.none")}</span>}>{(next) => <time class="text-ink-2" datetime={new Date(next()).toISOString()}>{inZone(next(), item().timezone)}</time>}</Show>
            </span>
            <Show when={item().lastTask && item().lastRunAt}>
              <span class="inline-flex items-center gap-1">
                {t("schedule.last")}: <A class="link" href={`${at()}/tasks/${item().lastTask?.id}`}><Ago at={item().lastRunAt ?? 0} /></A> <StateWord state={item().lastTask?.state ?? "done"} unmade={item().lastTask?.unmade} class="t-meta!" />
              </span>
            </Show>
          </p>
          <Show when={item().skipsNext}><p class="flex items-center gap-1.5 t-meta text-ink-2"><Icon name="lucide-info" class="size-4 text-ink-3" />{t("schedule.skips")}</p></Show>
        </div>
        <Show when={admin() && item().kind === "schedule"}>
          <div class="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" iconLeft={item().paused ? "lucide-play" : "lucide-pause"} loading={toggle.busy()} disabled={offline()} onClick={() => void toggle.run()}>{t(item().paused ? "schedule.resume" : "schedule.pauseNow")}</Button>
            <Button variant="outline" size="sm" iconLeft="lucide-pencil" onClick={() => props.onEdit(item())}>{t("schedule.change")}</Button>
          </div>
        </Show>
      </div>
      <Failure error={toggle.error()} class="mt-2" />
      <Disclosure lazy class="-mt-0.5" row={`schedule:${item().workspaceId}:${item().play}`}>
        <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 t-meta">
          <dt class="text-ink-3">{t("schedule.does")}</dt>
          <dd><ol class="flex flex-col gap-0.5 text-ink-2"><For each={item().steps}>{(step, index) => <li><span class="text-ink-3">{index() + 1}.</span> <span class="t-code" dir="ltr">{step.id}</span> · {step.agent}</li>}</For></ol></dd>
          <dt class="text-ink-3">{t("schedule.play")}</dt>
          <dd class="text-ink-2"><span class="t-code code-ltr" dir="ltr">{item().play}</span><Show when={item().source !== "workspace"}> · {t("workspace.source.pack", { pack: item().source })}</Show></dd>
          <Show when={item().kind === "schedule"}>
            <dt class="text-ink-3">{t("schedule.expression")}</dt><dd class="text-ink-2"><span class="t-code code-ltr" dir="ltr" data-testid="schedule-expression">{item().spec}</span></dd>
            <dt class="text-ink-3">{t("schedule.zone")}</dt><dd class="text-ink-2" dir="ltr">{item().timezone}</dd>
          </Show>
        </dl>
      </Disclosure>
    </li>
  );
}

const BY = ["when", "workspace"] as const;
type By = (typeof BY)[number];
const FILTERS = ["all", "paused", "failing"] as const;
type Filter = (typeof FILTERS)[number];
const DAY_MS = 86_400_000;
const WHEN = ["today", "tomorrow", "week", "later", "event", "paused"] as const;
type When = (typeof WHEN)[number];

/** When a schedule next starts, in the person's own days: today, tomorrow, within a week, later; a webhook starts on an event and a paused schedule does not start. */
function whenOf(item: ScheduleItem, now: number): When {
  if (item.kind === "webhook") return "event";
  if (item.paused) return "paused";
  if (!item.nextRunAt) return "later";
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const away = Math.floor((item.nextRunAt - midnight) / DAY_MS);
  return away <= 0 ? "today" : away === 1 ? "tomorrow" : away < 7 ? "week" : "later";
}
const failing = (item: ScheduleItem): boolean => item.lastTask?.state === "failed";

/** Every Play that starts by itself, across the workspaces the person can see or in one: sorted by next start and grouped by when, or by workspace, with the paused and the failing a chip away. */
export function Scheduled(props: { scope: WorkScope; schedules: Schedules }): JSX.Element {
  const [params, setParams] = useSearchParams<{ group?: string; show?: string }>();
  const by = (): By => ((BY as readonly string[]).includes(params.group ?? "") && !(params.group === "workspace" && props.scope.workspace()) ? (params.group as By) : "when");
  const filter = (): Filter => ((FILTERS as readonly string[]).includes(params.show ?? "") ? (params.show as Filter) : "all");
  // The days are the person's own, so that after midnight "Today" is the new day without anything changing in the data.
  const clock = useNow(60_000);
  const [editing, setEditing] = createSignal<ScheduleItem>();
  const [adding, setAdding] = createSignal(false);
  const can = useCanSchedule(props.scope);
  const inScope = (all: readonly ScheduleItem[]): ScheduleItem[] => all.filter((item) => !props.scope.workspace() || item.workspaceId === props.scope.workspace()?.id);
  const named = (all: readonly ScheduleItem[]): ScheduleItem[] => inScope(all).filter((item) => matches(props.scope.search(), human(item.translations, ["title"], item.title), item.play, item.workspaceName));
  const kept = (item: ScheduleItem): boolean => filter() === "all" || (filter() === "paused" ? item.kind === "schedule" && item.paused === true : failing(item));
  const soonest = (a: ScheduleItem, b: ScheduleItem): number => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || human(a.translations, ["title"], a.title).localeCompare(human(b.translations, ["title"], b.title));
  const groups = (all: readonly ScheduleItem[]): Group<ScheduleItem>[] => {
    const now = clock();
    const made = new Map<string, Group<ScheduleItem> & { entries: ScheduleItem[] }>();
    for (const item of named(all).filter(kept).sort(soonest)) {
      const key = by() === "when" ? whenOf(item, now) : item.workspaceId;
      const found = made.get(key) ?? { key, label: by() === "when" ? t(`schedule.when.${key as When}`) : item.workspaceName, entries: [] };
      found.entries.push(item);
      made.set(key, found);
    }
    return [...made.values()].sort((a, b) => (by() === "when" ? WHEN.indexOf(a.key as When) - WHEN.indexOf(b.key as When) : b.entries.length - a.entries.length || a.key.localeCompare(b.key)));
  };
  const counts = (all: readonly ScheduleItem[]): Record<Filter, number> => { const now = named(all); return { all: now.length, paused: now.filter((item) => item.kind === "schedule" && item.paused).length, failing: now.filter(failing).length }; };
  return (
    <>
      <Ready shape="table" data={props.schedules.data()} error={props.schedules.error()} retry={props.schedules.refetch}>
        {(loaded) => (
          <Show when={named(loaded().schedules).length > 0} fallback={
            <Show when={inScope(loaded().schedules).length === 0} fallback={<NoMatch title={t("schedule.noMatch")} onClear={props.scope.clear} />}>
              <Empty bordered icon="lucide-calendar-clock" title={t("schedule.empty")} description={t("schedule.empty.text")}
                action={<Show when={can()}><Button variant="solid" theme="blue" size="md" onClick={() => setAdding(true)}>{t("schedule.add")}</Button></Show>} />
            </Show>
          }>
            <div class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
              <div class="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1 sm:flex-wrap" role="group" aria-label={t("schedule.filter")}>
                <For each={FILTERS.filter((value) => value === "all" || counts(loaded().schedules)[value] > 0 || filter() === value)}>
                  {(value) => <button type="button" class="chip" aria-pressed={filter() === value} onClick={() => setParams({ show: value === "all" ? undefined : value }, { replace: true })}>{t(`schedule.filter.${value}`)}<Count n={counts(loaded().schedules)[value]} /></button>}
                </For>
              </div>
              <Show when={inScope(loaded().schedules).length > 1}>
                <label class="flex items-center gap-1.5 t-meta text-ink-3">
                  <span>{t("work.groupBy")}</span>
                  <select class="h-8 rounded-control border border-rule-2 bg-sheet py-1 pe-8 ps-2 t-text text-ink rtl:bg-[position:left_0.5rem_center]" onChange={(event) => setParams({ group: event.currentTarget.value === "when" ? undefined : event.currentTarget.value }, { replace: true })}>
                    <For each={props.scope.workspace() ? BY.filter((value) => value !== "workspace") : BY}>{(value) => <option value={value} selected={by() === value}>{t(`work.groupBy.${value}`)}</option>}</For>
                  </select>
                </label>
              </Show>
            </div>
            <Show when={groups(loaded().schedules).length > 0} fallback={<NoMatch title={t("schedule.noMatch")} onClear={() => setParams({ show: undefined }, { replace: true })} label={t("work.filters.clear")} />}>
              <GroupedList level={2} unit={(n) => tn("schedule.count", n)} groups={groups(loaded().schedules)} keyOf={(item) => `${item.workspaceId}:${item.play}`} height={84} label={t("work.tab.scheduled")}>
                {(item) => <Row item={item()} shared={!props.scope.workspace()} onEdit={setEditing} />}
              </GroupedList>
            </Show>
            <p class="mt-3 t-meta text-ink-3" role="status">{tn("schedule.count", named(loaded().schedules).length)}</p>
          </Show>
        )}
      </Ready>
      <ScheduleDialog open={editing() !== undefined || adding()} onOpenChange={(open) => { if (!open) { setEditing(undefined); setAdding(false); } }} item={editing()} workspaceId={props.scope.workspace()?.id} />
    </>
  );
}
