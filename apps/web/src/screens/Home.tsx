import { createEffect, createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { useParams, useSearchParams } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Overview, WorkspaceSummary } from "@brain/contracts";
import { settled, useQuery, type Loaded } from "../data/api";
import { PlaceProvider, usePlace, useSession } from "../data/session";
import { t } from "../i18n";
import { homeWorkspace, orderedPlays, splitGoals, startable } from "../lib/home";
import { hrefOf } from "../lib/destinations";
import { connected, ConnectModel, SampleGoal } from "../components/home/FirstRun";
import { canSetUp } from "../components/home/setup";
import { GoalBox } from "../components/home/GoalBox";
import { SuggestionCard } from "../components/home/Suggestion";
import { GoalCards, GoalsHead } from "../components/home/Ongoing";
import { Suggested } from "../components/home/Suggested";
import { Blockers } from "../components/Readiness";
import { NeedsBanner } from "../components/NeedsBanner";
import { WorkspaceActions } from "../components/Share";
import { Page } from "../components/ui/Page";
import { Empty, Loading, Ready } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";

const LAST = "brain.home.workspace";
const recall = (): string | undefined => { try { return localStorage.getItem(LAST) ?? undefined; } catch { return undefined; } };
const remember = (id: string): void => { try { localStorage.setItem(LAST, id); } catch { /* a per-browser convenience only */ } };

/** Under the box: where the goal starts and what its projects let agents do, as `brain.toml` says. */
function Chips(props: { picker: JSX.Element }): JSX.Element {
  const place = usePlace();
  const projects = () => place.brief.data()?.snapshot.projects ?? [];
  const health = place.health;
  /** Without a git store no work on a project runs: a project is not said to take pull requests. */
  const stopped = (): boolean => health.data()?.readiness.some((item) => item.id === "no-store") === true;
  return (
    <Show when={props.picker || projects().length > 0}>
      <div class="flex flex-wrap items-center gap-2" data-testid="home-chips">
        {props.picker}
        <ul class="contents" aria-label={t("home.projects")}>
          <For each={projects()}>
            {(project) => (
              <li class="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-rule bg-sheet px-3 t-meta text-ink-2">
                <Icon name={project.access === "write" ? "lucide-git-pull-request" : "lucide-eye"} class="size-4 shrink-0 text-ink-3" />
                <bdi class="truncate font-medium text-ink">{project.name}</bdi>
                <span class="whitespace-nowrap">{t(stopped() ? "home.project.stopped" : project.access === "write" ? "home.project.write" : "home.project.read")}</span>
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
      <Icon name="lucide-folder-git-2" class="size-4 shrink-0 text-ink-3" />
      <span class="whitespace-nowrap">{t("home.workspace")}</span>
      <select class="min-h-8 min-w-0 max-w-48 truncate rounded-full border-0 bg-transparent py-0 pe-8 ps-1 t-text font-medium text-ink focus:ring-0 focus-visible:outline-none" value={props.value} onChange={(event) => props.onChange(event.currentTarget.value)}>
        <For each={props.choices}>{(workspace) => <option value={workspace.id} selected={workspace.id === props.value}>{workspace.name}</option>}</For>
      </select>
    </label>
  );
}

/**
 * Where work starts: what stops it, then the connect-model card while there is no model, else the goal box, with the Plays worth starting
 * under it. All of it is drawn at once, when each part has its answer, so that nothing moves under a person who reads or types; `onDrawn`
 * then lets what stands below be drawn.
 */
function Start(props: { picker?: JSX.Element; suggestion?: JSX.Element; overview: Loaded<Overview>; onDrawn: () => void }): JSX.Element {
  const place = usePlace();
  const [search, setSearch] = useSearchParams<{ play?: string; new?: string; setup?: string }>();
  /** The goals the workspace started last: they order the Plays, and none at all means a first run. */
  const recent = useQuery("tasks.list", () => ({ workspaceId: place.id(), rootsOnly: true, limit: 50 }));
  const chosen = (): string | undefined => (typeof search.play === "string" ? search.play : undefined);
  const pick = (name: string | undefined): void => setSearch({ play: name }, { replace: true, scroll: false });
  const known = (): boolean => settled(place.health, props.overview, ...(place.can("member") ? [place.brief, recent] : []));
  createEffect(() => { if (known()) props.onDrawn(); });
  return (
    <Show when={known()} fallback={<Loading shape="form" />}>
    <Blockers />
    <Show when={place.can("member")} fallback={<p class="rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2" data-testid="home-viewer">{t("goal.viewer")}</p>}>
      <Ready shape="form" data={place.brief.data()} error={place.brief.error()} retry={place.brief.refetch}>
        {(workspace) => {
          const fresh = (): boolean => recent.data()?.tasks.length === 0;
          return (
            <div class="flex flex-col gap-4">
              <Show when={connected(workspace())} fallback={<><ConnectModel workspace={workspace()} /><Chips picker={props.picker} /><SampleGoal workspace={workspace()} /></>}>
                <GoalBox plays={workspace().snapshot.plays} play={chosen()} onClear={() => pick(undefined)} onPick={pick} autofocus={search.new !== undefined || search.setup !== undefined}
                  setup={place.can("admin") && canSetUp(workspace().snapshot)} startSetup={search.setup !== undefined} chips={<Chips picker={props.picker} />} />
                <Show when={fresh()}><SampleGoal workspace={workspace()} /></Show>
                {props.suggestion}
                <Show when={recent.data()}>{(loaded) => <Suggested plays={workspace().snapshot.plays} names={orderedPlays(workspace().snapshot, loaded().tasks).filter((name) => !(fresh() && name === "hello"))} chosen={chosen()} onPick={pick} />}</Show>
              </Show>
            </div>
          );
        }}
      </Ready>
    </Show>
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
    <Ready shape="lines" data={settled(waiting) ? props.overview.data() : undefined} error={props.overview.error()} retry={props.overview.refetch}>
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
  const chosen = createMemo(() => homeWorkspace(session.workspaces(), last(), session.startedIn()));
  const [, setSearch] = useSearchParams<{ play?: string }>();
  const admin = (): boolean => session.user().instanceAdmin;
  const [drawn, setDrawn] = createSignal(false);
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
                <Start overview={session.overview} onDrawn={() => setDrawn(true)} picker={<Picker choices={startable(session.workspaces())} value={workspace().id} onChange={choose} />}
                  suggestion={<SuggestionCard suggestions={session.overview.data()?.suggestions ?? []} workspaces={session.workspaces()} where={session.workspaces().length > 1} />} />
              </PlaceProvider>
            )}
          </Show>
          <Show when={drawn() || !chosen()}><Ongoing overview={session.overview} slug={undefined} startsHere={chosen() !== undefined} /></Show>
        </Show>
      </div>
    </Page>
  );
}

function InWorkspace(): JSX.Element {
  const place = usePlace();
  const overview = useQuery("overview", () => ({ workspaceId: place.id() }));
  const [drawn, setDrawn] = createSignal(false);
  const about = (): string => [place.summary().name, place.summary().description].filter(Boolean).join(" · ");
  return (
    <Page width="reading" title={t("home.title")} text={`${t("nav.home")} · ${place.summary().name}`} description={<bdi>{about()}</bdi>} actions={<WorkspaceActions />}>
      <div class="flex flex-col gap-6">
        <Show when={place.summary().status === "active"} fallback={<p class="rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2">{t("workspace.archived.text")}</p>}>
          <Start overview={overview} onDrawn={() => setDrawn(true)} suggestion={<SuggestionCard suggestions={overview.data()?.suggestions ?? []} workspaces={[place.summary()]} />} />
        </Show>
        <Show when={drawn() || place.summary().status !== "active"}><Ongoing overview={overview} slug={place.summary().slug} startsHere={place.can("member") && place.summary().status === "active"} /></Show>
      </div>
    </Page>
  );
}

/** Home: what do you want to accomplish, in every workspace or in one (docs/model.md, "Where things are in the app"). */
export default function HomeScreen(): JSX.Element {
  const params = useParams<{ slug?: string }>();
  return <Show when={params.slug} fallback={<Everywhere />}><InWorkspace /></Show>;
}
