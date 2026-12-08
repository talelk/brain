import { createMemo, Match, Show, Switch, type JSX } from "solid-js";
import { A, useParams, useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import { useQuery } from "../data/api";
import { useSession } from "../data/session";
import { t } from "../i18n";
import { NewGoal } from "../components/NewGoal";
import { Goals } from "../components/work/Goals";
import { PauseQueue, QueueTab } from "../components/work/QueueTab";
import { AddSchedule, Scheduled } from "../components/work/Scheduled";
import type { WorkScope } from "../components/work/scope";
import { Icon } from "../components/ui/Icon";
import { Page } from "../components/ui/Page";
import { Empty } from "../components/ui/states";
import { LinkTabs } from "../components/ui/Tabs";
import { Count } from "../components/ui/StateWord";

const TABS = ["goals", "queue", "scheduled"] as const;
type Tab = (typeof TABS)[number];

/**
 * Work: what Brain was asked to do, of every workspace the person sees or of one: the goals, the queue and the schedules, behind one
 * header, one search and the workspace the switcher names. Live and Insights are two more views of the same work.
 */
export default function WorkScreen(): JSX.Element {
  const session = useSession();
  const params = useParams<{ slug?: string; tab?: string }>();
  const [search, setSearch] = useSearchParams<{ q?: string }>();
  const tab = (): Tab => ((TABS as readonly string[]).includes(params.tab ?? "") ? (params.tab as Tab) : "goals");
  const workspace = createMemo(() => (params.slug === undefined ? undefined : session.workspaces().find((entry) => entry.slug === params.slug)));
  const scope: WorkScope = { workspace, search: () => (typeof search.q === "string" ? search.q : ""), clear: () => setSearch({ q: undefined }, { replace: true }) };
  const base = (): string => (params.slug === undefined ? "" : `/w/${params.slug}`);
  // The Queue tab draws the rows; the other tabs only its count.
  const queue = useQuery("queue", () => { const view = tab() === "queue" ? {} : { view: "counts" as const }; return params.slug === undefined ? view : workspace() ? { ...view, workspaceId: (workspace() as { id: string }).id } : undefined; });
  const schedules = useQuery("schedules.list", () => (tab() === "scheduled" ? {} : undefined));
  /** The Queue tab counts the tasks that wait for a runner, as the navigation does: those that wait for another task, a person or a next try have their own groups and counts under it. */
  const waiting = (): number => queue.data()?.counts.waiting ?? 0;
  const placeholder = (): string => t(tab() === "goals" ? "tasks.search" : tab() === "queue" ? "queue.search" : "schedule.search");
  return (
    <Page width="list" title={t("nav.work")} text={workspace() ? `${t("nav.work")} · ${workspace()?.name}` : t("nav.work")} description={<span class="max-sm:hidden">{workspace() ? t("work.text.workspace", { name: workspace()?.name ?? "" }) : t("work.text")}</span>}
      actions={<>
        <Button variant="ghost" size="md" iconLeft="lucide-activity" route={`${base()}/live`}><span class="max-sm:sr-only">{t("nav.live")}</span></Button>
        <Button variant="ghost" size="md" iconLeft="lucide-chart-no-axes-combined" route={`${base()}/insights`}><span class="max-sm:sr-only">{t("nav.insights")}</span></Button>
        <NewGoal slug={params.slug} />
      </>}>
      {/* The tabs and the search stay at the top while the list runs under them. */}
      <div class="bar sticky top-0 z-20 -mx-4 flex flex-wrap items-end gap-x-4 gap-y-2 bg-paper px-4 pb-3 pt-1 max-sm:pb-1 sm:-mx-6 sm:flex-nowrap sm:px-6">
        <LinkTabs class="min-w-0 max-sm:w-full sm:flex-1" label={t("work.tabs")} value={tab()} items={TABS.map((value) => ({ value, href: `${base()}/work${value === "goals" ? "" : `/${value}`}`, label: value === "queue" ? <>{t("work.tab.queue")}<Count n={waiting()} label={t("queue.waiting")} /></> : t(`work.tab.${value}`) }))} />
        <div class="relative min-w-0 flex-1 basis-56 sm:max-w-72 sm:flex-none sm:basis-72">
          <Icon name="lucide-search" class="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <TextInput size="md" type="search" class="[&_input]:ps-8" aria-label={placeholder()} placeholder={placeholder()} value={scope.search()} onInput={(event) => setSearch({ q: event.currentTarget.value || undefined }, { replace: true })} />
        </div>
        <Switch>
          <Match when={tab() === "queue"}><span class="flex flex-wrap items-center gap-2"><PauseQueue scope={scope} queue={queue} /></span></Match>
          <Match when={tab() === "scheduled"}><span class="flex flex-wrap items-center gap-2"><AddSchedule scope={scope} /></span></Match>
        </Switch>
      </div>
      <div class="mt-3 max-sm:mt-1">
        <Show when={params.slug === undefined || workspace()} fallback={<Empty bordered icon="lucide-folder-x" title={t("workspace.missing.title")} description={t("workspace.missing.text")} action={<A href="/work" class="link">{t("work.all")}</A>} />}>
          <Switch>
            <Match when={tab() === "goals"}><Goals scope={scope} /></Match>
            <Match when={tab() === "queue"}><QueueTab scope={scope} queue={queue} /></Match>
            <Match when={tab() === "scheduled"}><Scheduled scope={scope} schedules={schedules} /></Match>
          </Switch>
        </Show>
      </div>
    </Page>
  );
}
