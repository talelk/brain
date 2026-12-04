import { createEffect, createSignal, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch, type Accessor, type JSX } from "solid-js";
import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import type { Task } from "@brain/contracts";
import { ASK_PLAY } from "@brain/contracts/setup";
import { ApiFailure, useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { human, t } from "../i18n";
import { ago } from "../lib/format";
import { goalName } from "../lib/said";
import { hasEnded } from "../lib/progress";
import { GoalRail, GoalReading, GoalStatus } from "../components/Cockpit";
import { Controls } from "../components/Controls";
import { DataBadge } from "../components/DataLevel";
import { LeftOut } from "../components/Records";
import { EvidenceView, StepSheet } from "../components/Steps";
import { PageHeader } from "../components/ui/Page";
import { Tabs } from "../components/ui/Tabs";
import { Failure, Loading, Ready } from "../components/ui/states";
import { directingRole } from "../lib/model";

/** The drawings of a goal and the editor of its plan, whose code comes when their view is chosen. */
const TaskGraph = lazy(async () => ({ default: (await import("../components/TaskGraph")).TaskGraph }));
const Timeline = lazy(async () => ({ default: (await import("../components/Timeline")).Timeline }));
const PlanEditor = lazy(async () => ({ default: (await import("../components/PlanEditor")).PlanEditor }));
/** The conversation of a goal, with the chat library it is drawn by: a chunk of its own, read only when a person opens the view. */
const Conversation = lazy(() => import("../interaction/entry").then((chunk) => ({ default: chunk.Conversation }), () => ({ default: NoConversation as never })));
/** What the view says when its chunk cannot be had (offline, blocked, a stale page): the goal's page goes on, and the view is asked for again by reading the page again. */
const NoConversation = (): JSX.Element => <Failure error={new ApiFailure("NETWORK", "")} retry={() => location.reload()} />;

/** The views of a goal, kept in the address as `?view=`; the summary has no name there. */
const VIEWS = ["summary", "evidence", "plan", "timeline", "conversation"] as const;
type View = (typeof VIEWS)[number];

/** A goal's title, two lines at most until the person asks for all of it. */
function Title(props: { text: string }): JSX.Element {
  const [whole, setWhole] = createSignal(false);
  const [cut, setCut] = createSignal(false);
  let words: HTMLElement | undefined;
  const measure = (): void => { if (words && !whole()) setCut(words.scrollHeight > words.clientHeight + 1); };
  onMount(() => { const watch = new ResizeObserver(measure); if (words) watch.observe(words); onCleanup(() => watch.disconnect()); });
  createEffect(on(() => props.text, () => { setWhole(false); queueMicrotask(measure); }));
  return (
    <>
      <bdi ref={words} class={`page-start block [overflow-wrap:anywhere] ${whole() ? "" : "line-clamp-2"}`}>{props.text}</bdi>
      <Show when={cut() || whole()}><button type="button" class="link t-text font-medium" aria-expanded={whole()} onClick={() => setWhole(!whole())}>{t(whole() ? "goal.title.less" : "goal.title.more")}</button></Show>
    </>
  );
}

/** One goal: how it stands and what a person can do to it, then its summary, its evidence, its plan or its timeline, with a step in a sheet beside. */
export default function TaskScreen(): JSX.Element {
  const place = usePlace();
  const params = useParams<{ taskId: string }>();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams<{ link?: string; view?: string }>();
  const record = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: params.taskId, view: "summary" }));
  /** The goal of an evaluation has no plan and no time of its own: its report, and the runs of its tool tests. A replay and a question put in a conversation are not asked about. */
  const views = (): readonly View[] => {
    const read = record.data();
    return read?.evaluation === "run" ? ["summary", "evidence"] : read?.evaluation || read?.play === ASK_PLAY ? VIEWS.filter((one) => one !== "conversation") : VIEWS;
  };
  /** A view the goal does not offer is its summary, however the address asks. */
  const view = (): View => (views() as readonly string[]).includes(search.view ?? "") ? (search.view as View) : "summary";
  /** The evidence and the timeline read every tool call; the rest does not wait for them. */
  const whole = useQuery("task.get", () => (view() === "evidence" || view() === "timeline" ? { workspaceId: place.id(), taskId: params.taskId } : undefined));
  // The address of a step opens its goal with the step beside it.
  createEffect(() => {
    const read = record.data();
    if (read && read.id === params.taskId && read.parentId !== null) navigate(`${place.to(`/tasks/${read.rootId}`)}?link=${read.id}`, { replace: true });
  });
  /** The step the address names, when it is one of this goal's. */
  const link = (): string | undefined => (record.data()?.subtasks.some((sub) => sub.id === search.link) ? search.link : undefined);
  /** The plan and the timeline are drawings: they take the page's width below the tabs, beside nothing but the head. */
  const wide = (): boolean => view() === "plan" || view() === "timeline";
  const show = (next: View): void => setSearch({ view: next === "summary" ? undefined : next }, { replace: true });
  /** Choosing the goal itself in a drawing of it leads to its summary. */
  const select = (id: string): void => { if (id === params.taskId) setSearch({ view: undefined, link: undefined }); else setSearch({ link: id }); };
  const [order, setOrder] = createSignal<readonly string[]>();
  createEffect(on(() => params.taskId, () => setOrder(undefined), { defer: true }));
  /** The goal's Play as people call it, in the page's language. */
  const playName = (name: string): string => { const play = place.brief.data()?.snapshot.plays[name]; return play ? human(play.translations, ["title"], play.title) : name; };
  const unstarted = (task: Task): boolean => place.can(directingRole(task)) && !hasEnded(task) && task.subtasks.some((sub) => sub.parentId === task.id && (sub.state === "waiting" || sub.state === "ready"));
  /** What reads the whole record, once it is there; it is given the record as it is now, so that each newer answer shows in place. */
  const full = (children: (task: Accessor<Task>) => JSX.Element): JSX.Element => (
    <Show when={whole.data()} fallback={<Show when={whole.error()} fallback={<Loading shape="lines" />}><Failure error={whole.error()} retry={whole.refetch} /></Show>}>{(read) => children(read)}</Show>
  );
  return (
    <Ready shape="lines" data={record.data()?.parentId === null ? record.data() : undefined} error={record.error()} retry={record.refetch}>
      {(task) => (
        <div class="goal-frame">
          <div class="goal" data-view={view()}>
            <div class="goal-head flex min-w-0 flex-col gap-4">
              <div class="[&_header]:mb-0">
                <PageHeader title={<Title text={goalName(task())} />} text={goalName(task())} back={{ href: place.to("/work"), label: t("nav.work") }}
                  description={<>
                    {task().createdByName ? t("task.started.by", { name: task().createdByName ?? "", when: ago(task().createdAt) }) : t("task.started", { when: ago(task().createdAt) })}
                    <Show when={task().play}> {t("task.started.play", { play: playName(task().play ?? "") })}</Show>
                    <Show when={task().data !== "internal"}> <DataBadge level={task().data} /></Show>
                  </>} />
              </div>
              <GoalStatus record={task()} />
              <Controls task={task()} />
            </div>
            <Tabs id="goal-view" class="goal-main min-w-0" label={t("task.view")} value={view()} onChange={(value) => show(value as View)} panelClass="pt-5" items={views().map((value) => ({ value, label: t(`goal.view.${value}`) }))}>
              <Suspense fallback={<Loading shape="lines" />}><Switch>
                <Match when={view() === "summary"}><GoalReading record={task()} onSelect={select} onPlan={() => show("plan")} onEvidence={() => show("evidence")} /></Match>
                <Match when={view() === "evidence"}>{full((read) => <EvidenceView record={read()} onSelect={select} />)}</Match>
                <Match when={view() === "conversation"}><Show when={task().id} keyed>{(id) => <Conversation goal={id} record={task()} />}</Show></Match>
                <Match when={view() === "plan"}>
                  <div class="flex flex-col gap-5">
                    <div class="rounded-card border border-rule bg-sheet p-3 sm:p-4">
                      <TaskGraph record={task()} order={task().needs?.kind === "confirm-plan" ? order() : undefined} selected={link() ?? ""} onSelect={select} />
                      <Show when={task().subtasks.length === 0 && task().attempts.some((attempt) => attempt.kind === "plan" && attempt.state === "running")}><p class="mt-3 t-meta text-ink-3">{t("task.planning")}</p></Show>
                    </div>
                    <Show when={unstarted(task())}>
                      <section class="w-full max-w-[47.5rem] rounded-card border border-rule bg-sheet p-4 sm:p-5" aria-label={t("plan.edit.title")}>
                        <h2 class="mb-2 t-head text-ink">{t("plan.edit.title")}</h2>
                        <PlanEditor root={task()} onOrder={setOrder} />
                      </section>
                    </Show>
                  </div>
                </Match>
                <Match when={view() === "timeline"}>{full((read) => <div class="rounded-card border border-rule bg-sheet p-4 sm:p-5"><Timeline record={read()} selected={link() ?? ""} onSelect={select} /><LeftOut record={read()} class="mt-3" /></div>)}</Match>
              </Switch></Suspense>
            </Tabs>
            {/* After the column in the page, so that a keyboard and a screen reader meet what needs the person first; the grid places it. */}
            <aside class="goal-rail" aria-label={t("goal.rail")} data-testid="goal-rail"><GoalRail record={task()} more={!wide()} /></aside>
          </div>
          <StepSheet taskId={link()} onSelect={select} onClose={() => setSearch({ link: undefined }, { replace: true })} />
        </div>
      )}
    </Ready>
  );
}
