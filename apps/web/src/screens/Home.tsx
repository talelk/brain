import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { A, useParams, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Overview, WorkspaceSummary } from "@brain/contracts";
import { useQuery, type Loaded } from "../data/api";
import { PlaceProvider, usePlace, useSession } from "../data/session";
import { t } from "../i18n";
import { isolate } from "../lib/format";
import { modelLabel } from "../lib/model";
import { said } from "../lib/said";
import { homeWorkspace, orderedPlays, splitGoals, startable, troublesOf } from "../lib/home";
import { hrefOf } from "../lib/destinations";
import { connected, ConnectModel, SampleGoal } from "../components/home/FirstRun";
import { GoalBox } from "../components/home/GoalBox";
import { GoalCards, GoalsHead } from "../components/home/Ongoing";
import { Suggested } from "../components/home/Suggested";
import { ModelFix } from "../components/ModelFix";
import { NeedsBanner } from "../components/NeedsBanner";
import { WorkspaceActions } from "../components/Share";
import { Page } from "../components/ui/Page";
import { Empty, Ready } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";

const LAST = "brain.home.workspace";
const recall = (): string | undefined => { try { return localStorage.getItem(LAST) ?? undefined; } catch { return undefined; } };
const remember = (id: string): void => { try { localStorage.setItem(LAST, id); } catch { /* a per-browser convenience only */ } };

/** The one warning strip: only when no runner is online, a model does not answer (which, and why) or the record has a problem. */
function Warning(): JSX.Element {
  const place = usePlace();
  const health = useQuery("health", () => ({ workspaceId: place.id() }));
  const troubles = () => { const answer = health.data(); return answer ? troublesOf(answer) : []; };
  const silent = () => (health.data()?.models ?? []).filter((model) => !model.reachable);
  const others = () => troubles().filter((trouble): trouble is Exclude<typeof trouble, "model"> => trouble !== "model");
  return (
    <Show when={troubles().length > 0}>
      <div class="flex gap-3 rounded-card border border-bad bg-bad-soft px-4 py-3" role="status" data-testid="home-warning">
        <Icon name="lucide-triangle-alert" class="mt-0.5 size-4 shrink-0 text-bad" />
        <ul class="flex min-w-0 flex-1 flex-col gap-2">
          <For each={silent()}>
            {(model) => (
              <li class="t-text text-ink" data-testid="home-model-trouble">
                <p>{t("home.trouble.model", { name: isolate(modelLabel(model)) })}</p>
                <Show when={model.detail}><p class="t-text text-ink-2" dir="auto">{said(model.detail)}</p></Show>
                <p><ModelFix model={model} /></p>
              </li>
            )}
          </For>
          <Show when={others().length > 0}>
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1 t-text text-ink">
              <span class="min-w-0 flex-1 basis-56"><For each={others()}>{(trouble) => <span class="me-2">{t(`home.trouble.${trouble}`)}</span>}</For></span>
              <A href={place.to("/settings/health")} class="link font-medium">{t("home.trouble.open")}</A>
            </li>
          </Show>
        </ul>
      </div>
    </Show>
  );
}

/** Under the box: where the goal starts and what its projects let agents do, as `brain.toml` says. */
function Chips(props: { picker: JSX.Element }): JSX.Element {
  const place = usePlace();
  const projects = () => place.workspace.data()?.snapshot.projects ?? [];
  return (
    <Show when={props.picker || projects().length > 0}>
      <div class="flex flex-wrap items-center gap-2" data-testid="home-chips">
        {props.picker}
        <ul class="contents" aria-label={t("home.projects")}>
          <For each={projects()}>
            {(project) => (
              <li class="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-rule bg-sheet px-3 t-meta text-ink-2">
                <Icon name={project.access === "write" ? "lucide-git-pull-request" : "lucide-eye"} class="size-3.5 shrink-0 text-ink-3" />
                <bdi class="truncate font-medium text-ink">{project.name}</bdi>
                <span class="whitespace-nowrap">{t(project.access === "write" ? "home.project.write" : "home.project.read")}</span>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}

/** Which workspace a goal starts in, across all workspaces. */
function Picker(props: { choices: readonly WorkspaceSummary[]; value: string; onChange: (id: string) => void }): JSX.Element {
  return (
    <label class="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-full border border-rule-2 bg-sheet ps-3 t-meta text-ink-2 has-focus-visible:focus-ring">
      <Icon name="lucide-folder-git-2" class="size-3.5 shrink-0 text-ink-3" />
      <span class="whitespace-nowrap">{t("home.workspace")}</span>
      <select class="min-h-8 min-w-0 max-w-48 truncate rounded-full border-0 bg-transparent py-0 pe-8 ps-1 t-text font-medium text-ink focus:ring-0 focus-visible:outline-none" value={props.value} onChange={(event) => props.onChange(event.currentTarget.value)}>
        <For each={props.choices}>{(workspace) => <option value={workspace.id} selected={workspace.id === props.value}>{workspace.name}</option>}</For>
      </select>
    </label>
  );
}

/** Where work starts: the connect-model card while there is no model, else the goal box, with the Plays worth starting under it. */
function Start(props: { picker?: JSX.Element }): JSX.Element {
  const place = usePlace();
  const [search, setSearch] = useSearchParams<{ play?: string; new?: string }>();
  /** The goals the workspace started last: they order the Plays, and none at all means a first run. */
  const recent = useQuery("tasks.list", () => ({ workspaceId: place.id(), rootsOnly: true, limit: 50 }));
  const chosen = (): string | undefined => (typeof search.play === "string" ? search.play : undefined);
  const pick = (name: string | undefined): void => setSearch({ play: name }, { replace: true, scroll: false });
  return (
    <Show when={place.can("member")} fallback={<p class="rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2" data-testid="home-viewer">{t("goal.viewer")}</p>}>
      <Ready shape="form" data={place.workspace.data()} error={place.workspace.error()} retry={place.workspace.refetch}>
        {(workspace) => {
          const fresh = (): boolean => recent.data()?.tasks.length === 0;
          return (
            <div class="flex flex-col gap-4">
              <Show when={connected(workspace())} fallback={<><ConnectModel workspace={workspace()} /><Chips picker={props.picker} /><SampleGoal workspace={workspace()} /></>}>
                <div class="flex flex-col gap-3">
                  <GoalBox plays={workspace().snapshot.plays} play={chosen()} onClear={() => pick(undefined)} autofocus={search.new !== undefined} />
                  <Chips picker={props.picker} />
                </div>
                <Show when={fresh()}><SampleGoal workspace={workspace()} /></Show>
                {/* Suggested once the last goals are known, so the order does not change under the pointer. */}
                <Show when={recent.data()}>{(loaded) => <Suggested plays={workspace().snapshot.plays} names={orderedPlays(workspace().snapshot, loaded().tasks).filter((name) => !(fresh() && name === "hello"))} chosen={chosen()} onPick={pick} />}</Show>
              </Show>
            </div>
          );
        }}
      </Ready>
    </Show>
  );
}

/** What waits for the person and what is under way, of every workspace or of one. */
function Ongoing(props: { overview: Loaded<Overview>; slug: string | undefined; startsHere: boolean }): JSX.Element {
  const session = useSession();
  const workspaces = () => props.overview.data()?.workspaces ?? [];
  const sum = (pick: (workspace: Overview["workspaces"][number]) => number): number => workspaces().reduce((total, workspace) => total + pick(workspace), 0);
  const base = (): string => (props.slug === undefined ? "" : `/w/${props.slug}`);
  /** The two decisions the Inbox would show first. */
  const waiting = useQuery("inbox", () => { const here = props.slug === undefined ? undefined : session.workspaces().find((workspace) => workspace.slug === props.slug)?.id; return { ...(here ? { workspaceId: here } : {}), limit: 2 }; });
  const queue = () => ({ running: sum((workspace) => workspace.attemptsRunning), waiting: sum((workspace) => workspace.attemptsWaiting), href: `${base()}/work/queue` });
  const cards = (label: string, goals: Overview["goals"], needs: Overview["needsYou"]): JSX.Element => (
    <GoalCards label={label} goals={goals} workspaces={session.workspaces()} where={props.slug === undefined && session.workspaces().length > 1} needs={needs} />
  );
  return (
    <Ready shape="lines" data={props.overview.data()} error={props.overview.error()} retry={props.overview.refetch}>
      {(loaded) => {
        const goals = createMemo(() => splitGoals(loaded().goals));
        return (
          <div class="flex flex-col gap-4">
            <NeedsBanner total={sum((workspace) => workspace.needsYou)} items={waiting.data()?.items ?? []} href={hrefOf("inbox", props.slug)} />
            <Show when={loaded().goals.length > 0} fallback={
              // Beside the goal box an empty list says nothing more than the box does.
              <Show when={!props.startsHere}><Empty bordered icon="lucide-list-checks" title={t("home.empty")} description={t("home.empty.text")} action={<Button variant="outline" size="md" route={`${base()}/work`}>{t("home.all")}</Button>} /></Show>
            }>
              <Show when={goals().ongoing.length > 0}>
                <section aria-labelledby="ongoing">
                  <GoalsHead id="ongoing" title={t("home.ongoing")} queue={queue()} workHref={`${base()}/work`} />
                  {cards(t("home.ongoing"), goals().ongoing, loaded().needsYou)}
                </section>
              </Show>
              <Show when={goals().ended.length > 0}>
                <section aria-labelledby="finished">
                  <GoalsHead id="finished" title={t("home.finished")} queue={goals().ongoing.length === 0 ? queue() : undefined} workHref={goals().ongoing.length === 0 ? `${base()}/work` : undefined} />
                  {cards(t("home.finished"), goals().ended, loaded().needsYou)}
                </section>
              </Show>
            </Show>
          </div>
        );
      }}
    </Ready>
  );
}

function Everywhere(): JSX.Element {
  const session = useSession();
  const [last, setLast] = createSignal(recall());
  const chosen = createMemo(() => homeWorkspace(session.workspaces(), last()));
  const [, setSearch] = useSearchParams<{ play?: string }>();
  const admin = (): boolean => session.user().instanceAdmin;
  /** A Play chosen in one workspace is not carried into another. */
  const choose = (id: string): void => { remember(id); setLast(id); setSearch({ play: undefined }, { replace: true, scroll: false }); };
  return (
    <Page width="reading" title={t("home.title")} text={t("nav.home")}
      actions={admin() ? <Button variant="ghost" size="md" class="max-sm:hidden" iconLeft="lucide-plus" route="/new">{t("nav.newWorkspace")}</Button> : undefined}>
      <div class="flex flex-col gap-6">
        <Show when={session.workspaces().some((workspace) => workspace.status === "active")} fallback={
          <Empty bordered icon="lucide-folder-git-2" title={t("home.none")} description={admin() ? t("home.none.text.admin") : t("home.none.text")}
            action={admin() ? <Button variant="solid" theme="blue" size="md" route="/new">{t("nav.newWorkspace")}</Button> : undefined} />
        }>
          <Show when={chosen()} fallback={<p class="rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2" data-testid="home-viewer">{t("goal.viewer")}</p>}>
            {(workspace) => (
              <PlaceProvider summary={workspace}>
                <Warning />
                <Start picker={<Picker choices={startable(session.workspaces())} value={workspace().id} onChange={choose} />} />
              </PlaceProvider>
            )}
          </Show>
          <Ongoing overview={session.overview} slug={undefined} startsHere={chosen() !== undefined} />
        </Show>
      </div>
    </Page>
  );
}

function InWorkspace(): JSX.Element {
  const place = usePlace();
  const overview = useQuery("overview", () => ({ workspaceId: place.id() }));
  const about = (): string => [place.summary().name, place.summary().description].filter(Boolean).join(" · ");
  return (
    <Page width="reading" title={t("home.title")} text={`${t("nav.home")} · ${place.summary().name}`} description={<bdi>{about()}</bdi>} actions={<WorkspaceActions />}>
      <div class="flex flex-col gap-6">
        <Show when={place.summary().status === "active"} fallback={<p class="rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2">{t("workspace.archived.text")}</p>}>
          <Warning />
          <Start />
        </Show>
        <Ongoing overview={overview} slug={place.summary().slug} startsHere={place.can("member") && place.summary().status === "active"} />
      </div>
    </Page>
  );
}

/** Home: what do you want to accomplish, in every workspace or in one (docs/model.md, "Where things are in the app"). */
export default function HomeScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  return <Show when={params.slug} fallback={<Everywhere />}><InWorkspace /></Show>;
}
