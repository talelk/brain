import { createSignal, For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { ScheduleItem } from "@brain/contracts";
import { useAction, type Loaded } from "../../data/api";
import { offline } from "../../data/live";
import { useSession } from "../../data/session";
import { human, t, tn } from "../../i18n";
import { Ago } from "../ui/Ago";
import { inZone, webhookWords, words } from "../../lib/schedule";
import { Keyed } from "../../lib/keyed";
import { saveTrigger, ScheduleDialog } from "../Schedule";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/Icon";
import { Empty, Failure, NoMatch, Ready } from "../ui/states";
import { StateWord } from "../ui/StateWord";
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
    <li class="px-(--pad) py-3" data-testid="schedule-row">
      <div class="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1 basis-64">
          <h2 class="flex flex-wrap items-center gap-x-2 gap-y-1 t-head text-ink">
            <A class="rounded-control hover:underline" href={`${at()}/knowledge/plays/${item().play}`}><bdi>{title()}</bdi></A>
            <Show when={item().kind === "webhook"}><Badge theme="gray" size="sm" prefix={<Icon name="lucide-webhook" class="size-3" />} label={t("schedule.kind.webhook")} /></Show>
            <Show when={item().kind === "schedule" && item().paused}><Badge theme="gray" size="sm" prefix={<Icon name="lucide-pause" class="size-3" />} label={t("schedule.paused")} /></Show>
          </h2>
          <p class="t-text text-ink">{item().kind === "schedule" ? words(item().spec, item().timezone) : webhookWords(item().spec)}</p>
          <p class="flex flex-wrap gap-x-3 t-meta text-ink-3">
            <Show when={props.shared}><span>{item().workspaceName}</span></Show>
            <span>
              {t("schedule.next")}: <Show when={item().nextRunAt} fallback={<span class="text-ink-2">{item().kind === "webhook" ? t("schedule.next.webhook") : item().paused ? t("schedule.next.paused") : t("schedule.next.none")}</span>}>{(next) => <time class="text-ink-2" datetime={new Date(next()).toISOString()}>{inZone(next(), item().timezone)}</time>}</Show>
            </span>
            <span class="inline-flex items-center gap-1">
              {t("schedule.last")}: <Show when={item().lastTask && item().lastRunAt} fallback={<span class="text-ink-2">{t("schedule.last.never")}</span>}>
                <A class="link" href={`${at()}/tasks/${item().lastTask?.id}`}><Ago at={item().lastRunAt ?? 0} /></A> <StateWord state={item().lastTask?.state ?? "done"} unmade={item().lastTask?.unmade} class="t-meta!" />
              </Show>
            </span>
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
      <Disclosure class="mt-1">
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

/** Every Play that starts by itself, across the workspaces the person can see or in one. */
export function Scheduled(props: { scope: WorkScope; schedules: Schedules }): JSX.Element {
  const [editing, setEditing] = createSignal<ScheduleItem>();
  const [adding, setAdding] = createSignal(false);
  const can = useCanSchedule(props.scope);
  const inScope = (all: readonly ScheduleItem[]): ScheduleItem[] => all.filter((item) => !props.scope.workspace() || item.workspaceId === props.scope.workspace()?.id);
  const shown = (all: readonly ScheduleItem[]): ScheduleItem[] => inScope(all).filter((item) => matches(props.scope.search(), human(item.translations, ["title"], item.title), item.play, item.workspaceName));
  return (
    <>
      <Ready shape="table" data={props.schedules.data()} error={props.schedules.error()} retry={props.schedules.refetch}>
        {(loaded) => (
          <Show when={shown(loaded().schedules).length > 0} fallback={
            <Show when={inScope(loaded().schedules).length === 0} fallback={<NoMatch title={t("schedule.noMatch")} count={1} onClear={props.scope.clear} />}>
              <Empty bordered icon="lucide-calendar-clock" title={t("schedule.empty")} description={t("schedule.empty.text")}
                action={<Show when={can()}><Button variant="solid" theme="blue" size="md" onClick={() => setAdding(true)}>{t("schedule.add")}</Button></Show>} />
            </Show>
          }>
            <ul class="divide-y divide-rule rounded-card border border-rule bg-sheet" aria-label={t("work.tab.scheduled")}>
              {/* A row is kept across refreshes, so what a person opened in it stays open. */}
              <Keyed each={shown(loaded().schedules)} by={(item) => `${item.workspaceId}:${item.play}`}>{(item) => <Row item={item()} shared={!props.scope.workspace()} onEdit={setEditing} />}</Keyed>
            </ul>
            <p class="mt-3 t-meta text-ink-3" role="status">{tn("schedule.count", shown(loaded().schedules).length)}</p>
          </Show>
        )}
      </Ready>
      <ScheduleDialog open={editing() !== undefined || adding()} onOpenChange={(open) => { if (!open) { setEditing(undefined); setAdding(false); } }} item={editing()} workspaceId={props.scope.workspace()?.id} />
    </>
  );
}
