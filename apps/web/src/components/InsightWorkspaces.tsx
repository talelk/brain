import { Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Badge, Progress } from "@talelk/newui-atoms";
import { Section } from "@talelk/newui-organisms";
import type { OverviewWorkspace } from "@brain/contracts";
import { useSession } from "../data/session";
import { intlLocale, t, tn } from "../i18n";
import { exactMoney, money, sentenceStart, spentToday } from "../lib/format";
import { Ago } from "./ui/Ago";
import { DayBars, Ticks } from "./InsightCharts";
import { PlatformBadge, VisibilityBadge } from "./ui/Badges";
import { Icon } from "./ui/Icon";
import { Ready } from "./ui/states";
import { NeedsCount } from "./ui/StateWord";
import { Table, type Column } from "./ui/Table";
import { intl } from "../lib/intl";

const dayOf = (day: string): string => intl(Intl.DateTimeFormat, intlLocale(), { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(Date.parse(`${day}T00:00:00Z`));
const daily = (workspace: OverviewWorkspace, pick: (day: OverviewWorkspace["days"][number]) => number): number[] => workspace.days.map(pick);

/** Today's spend against the daily cap. */
function Spend(props: { workspace: OverviewWorkspace }): JSX.Element {
  const spend = () => props.workspace.spend;
  return (
    <span class="inline-flex min-w-28 flex-col items-end gap-1 tabular max-sm:items-start">
      <span class="text-ink">{spentToday([props.workspace])}<span class="text-ink-3"> / {spend().capMicroUsd > 0 ? exactMoney(spend().capMicroUsd) : t("spend.nocap")}</span></span>
      <Show when={spend().capMicroUsd > 0}><Progress size="sm" value={Math.min(100, (spend().todayMicroUsd / spend().capMicroUsd) * 100)} class="w-24" aria-label={t("insights.now.spend.meter", { name: props.workspace.name })} /></Show>
    </span>
  );
}

const total = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);
/** Whether goals of these days finished on a model with no price: where they add up to nothing, that says nothing of what they cost. */
const unpricedWork = (workspace: OverviewWorkspace): boolean => workspace.spend.unpriced && workspace.days.some((day) => day.done > 0);
/** A workspace's last 14 days as two small lines, each with what it adds up to in words. */
function Fortnight(props: { workspace: OverviewWorkspace }): JSX.Element {
  const done = (): number[] => daily(props.workspace, (day) => day.done);
  const spent = (): number[] => daily(props.workspace, (day) => day.microUsd);
  const line = (values: number[], said: string): JSX.Element => <span class="flex items-center gap-2" title={said}><Ticks values={values} class="!w-14" /><span class="whitespace-nowrap t-meta text-ink-3">{said}</span></span>;
  const said = (): string => (total(spent()) === 0 && unpricedWork(props.workspace) ? t("cost.unpriced.head") : money(total(spent())));
  return <span class="flex flex-col">{line(done(), tn("insights.now.trend.goals", total(done())))}{line(spent(), said())}</span>;
}

/** One number of today with the words that say what it counts. */
function Figure(props: { label: string; value: JSX.Element; hint?: string; testid?: string }): JSX.Element {
  return (
    <div class="min-w-0 bg-sheet px-4 py-3" data-testid={props.testid}>
      <p class="t-meta text-ink-3">{props.label}</p>
      <p class="t-title tabular text-ink">{props.value}</p>
      <Show when={props.hint}><p class="t-meta text-ink-3">{props.hint}</p></Show>
    </div>
  );
}

/** The last 14 days of the workspaces shown: goals finished and spend, a bar for each day (UTC days). */
function Days(props: { workspaces: readonly OverviewWorkspace[] }): JSX.Element {
  const days = (): readonly string[] => props.workspaces[0]?.days.map((entry) => entry.day) ?? [];
  const total = (pick: (day: OverviewWorkspace["days"][number]) => number): number[] => days().map((_, at) => props.workspaces.reduce((sum, workspace) => { const day = workspace.days[at]; return sum + (day ? pick(day) : 0); }, 0));
  const chart = (title: string, values: () => number[], show: (value: number) => string): JSX.Element => (
    <div class="min-w-0 rounded-card border border-rule bg-sheet p-4">
      <div class="mb-1 flex items-baseline justify-between gap-3"><h3 class="t-text font-medium text-ink-2">{title}</h3><span class="t-head tabular text-ink">{sentenceStart(show(values().reduce((sum, value) => sum + value, 0)))}</span></div>
      <DayBars values={values()} name={title} label={(at) => `${dayOf(days()[at] ?? "")}: ${show(values()[at] ?? 0)}`} />
      <div class="mt-1 flex justify-between t-meta text-ink-3"><span>{dayOf(days()[0] ?? "")}</span><span>{dayOf(days().at(-1) ?? "")}</span></div>
    </div>
  );
  return (
    <div class="grid grid-cols-[minmax(0,1fr)] gap-4 md:grid-cols-2" role="group" aria-label={t("insights.now.chart")}>
      {chart(t("insights.now.chart.goals"), () => total((day) => day.done), (value) => String(value))}
      {/* Days of work nobody priced have no spend to draw. */}
      <Show when={total((day) => day.microUsd).some((spent) => spent > 0) || !props.workspaces.some(unpricedWork)}>{chart(t("insights.now.chart.spend"), () => total((day) => day.microUsd), money)}</Show>
    </div>
  );
}

function Workspaces(props: { workspaces: readonly OverviewWorkspace[] }): JSX.Element {
  const columns: Column<OverviewWorkspace>[] = [
    { id: "name", header: t("insights.now.col.workspace"), phone: "title", sort: (workspace) => workspace.name, cell: (workspace) => (
      <span class="flex min-w-0 flex-col">
        <span class="flex flex-wrap items-center gap-2"><A href={`/w/${workspace.slug}`} class="min-h-6 font-medium text-ink hover:underline"><bdi>{workspace.name}</bdi></A><VisibilityBadge visibility={workspace.visibility} /><Show when={workspace.platform}><PlatformBadge /></Show><Show when={workspace.updates > 0}><Badge theme="gray" size="md" label={t("packs.update.badge")} /></Show></span>
        <Show when={workspace.projects.length > 0}><span class="max-w-64 truncate t-meta text-ink-3" title={workspace.projects.join(", ")}><bdi>{workspace.projects.join(", ")}</bdi></span></Show>
      </span>
    ) },
    { id: "running", header: t("insights.now.col.running"), align: "end", sort: (workspace) => workspace.running, cell: (workspace) => workspace.running },
    { id: "needs", header: t("insights.now.col.needs"), align: "end", sort: (workspace) => workspace.needsYou, cell: (workspace) => (workspace.needsYou > 0 ? <NeedsCount n={workspace.needsYou} /> : 0) },
    { id: "done", header: t("insights.now.col.done"), align: "end", sort: (workspace) => workspace.doneToday, cell: (workspace) => workspace.doneToday },
    { id: "spend", header: t("insights.now.col.spend"), align: "end", sort: (workspace) => workspace.spend.todayMicroUsd, cell: (workspace) => <Spend workspace={workspace} /> },
    { id: "days", header: t("insights.now.col.days"), cell: (workspace) => <Fortnight workspace={workspace} /> },
    { id: "last", header: t("insights.now.col.last"), sort: (workspace) => workspace.lastActivityAt ?? 0, cell: (workspace) => <span class="whitespace-nowrap">{workspace.lastActivityAt ? <Ago at={workspace.lastActivityAt} /> : "—"}</span> },
  ];
  return <Table label={t("insights.now.workspaces")} rows={props.workspaces} by={(workspace) => workspace.id} columns={columns} step={25} count={tn("table.workspaces", props.workspaces.length)} />;
}

/** Today and the last 14 days, of every workspace the person sees or of one: what runs and waits, spend against the caps, and each workspace. */
export function Now(props: { slug: string | undefined }): JSX.Element {
  const session = useSession();
  const shown = (workspaces: readonly OverviewWorkspace[]): OverviewWorkspace[] => workspaces.filter((workspace) => props.slug === undefined || workspace.slug === props.slug);
  return (
    <Ready shape="cards" data={session.overview.data()} error={session.overview.error()} retry={session.overview.refetch}>
      {(overview) => {
        const list = (): OverviewWorkspace[] => shown(overview().workspaces);
        const sum = (pick: (workspace: OverviewWorkspace) => number): number => list().reduce((total, workspace) => total + pick(workspace), 0);
        const capped = (): boolean => list().length > 0 && list().every((workspace) => workspace.spend.capMicroUsd > 0);
        return (
          <Show when={list().length > 0}>
            <Section title={t("insights.now")} description={t("insights.now.text")} headingLevel={2}>
              <div class="flex flex-col gap-4">
                <div class="grid grid-cols-2 gap-px overflow-hidden rounded-card border border-rule bg-rule md:grid-cols-4">
                  <Figure label={t("insights.now.stat.running")} value={sum((workspace) => workspace.running)} />
                  <Figure label={t("insights.now.stat.needs")} value={<span class={sum((workspace) => workspace.needsYou) > 0 ? "text-needs-text" : ""}>{sum((workspace) => workspace.needsYou)}</span>} />
                  <Figure testid="done-today" label={t("insights.now.stat.done")} value={sum((workspace) => workspace.doneToday)} {...(sum((workspace) => workspace.failedToday) > 0 ? { hint: tn("insights.now.stat.done.failed", sum((workspace) => workspace.failedToday)) } : {})} />
                  <Figure testid="spend-today" label={t("insights.now.stat.spend")} value={sentenceStart(spentToday(list()))} hint={capped() ? t("insights.now.stat.spend.caps", { caps: exactMoney(sum((workspace) => workspace.spend.capMicroUsd)) }) : t("insights.now.stat.spend.nocap")} />
                </div>
                <Show when={list().some((workspace) => workspace.spend.unpriced)}><p class="flex gap-1.5 t-meta text-ink-2" data-testid="unpriced"><Icon name="lucide-info" class="mt-0.5 size-4 text-ink-3" /><span>{t("today.spend.unpriced")}</span></p></Show>
                <Days workspaces={list()} />
                <Workspaces workspaces={list()} />
              </div>
            </Section>
          </Show>
        );
      }}
    </Ready>
  );
}
