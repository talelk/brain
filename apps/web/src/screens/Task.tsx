import { createEffect, createMemo, createSignal, on, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js";
import { A, useParams, useSearchParams } from "@solidjs/router";
import { Button, createMediaQuery } from "@talelk/newui-atoms";
import { DetailHeader, Section } from "@talelk/newui-organisms";
import { PaneLayout } from "@talelk/newui-templates";
import type { Attempt, Check, Task, TaskNeed, TaskSummary } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { ago, dateTime, duration, money, shortHash, titleOf, tokens } from "../lib/format";
import { ApprovalView } from "../components/ApprovalView";
import { TaskGraph } from "../components/TaskGraph";
import { Timeline } from "../components/Timeline";
import { COL_GAP, NODE_W } from "../lib/graph";
import { Evidence } from "../components/Evidence";
import { Markdown } from "../components/Markdown";
import { PlanEditor } from "../components/PlanEditor";
import { DecisionCard } from "../components/Decision";
import { OutcomePanel } from "../components/Outcome";
import { Verifications } from "../components/Verifications";
import { Page } from "../components/ui/Page";
import { Tabs } from "../components/ui/Tabs";
import { done } from "../components/ui/toast";
import { offline } from "../data/live";
import { isVerified, recordVerified } from "../lib/verified";
import { ConfirmButton, Keyed } from "../components/bits";
import { Failure, Loading, Ready } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { StateWord } from "../components/ui/StateWord";
import { LimitNotice, QueuedNotice } from "../components/Limits";
import { UnknownCalls } from "../components/UnknownCalls";
import { SavedProgress } from "../components/SavedProgress";
import { GoalLimits } from "../components/GoalLimits";
import { Waiting } from "../components/Waiting";
import { said } from "../lib/said";
import { Disclosure } from "../components/ui/Disclosure";
import { ProofCard } from "../components/Proof";
import { ProgressNote } from "../components/Progress";

const Part = (props: { title: string; aside?: JSX.Element; children: JSX.Element }): JSX.Element => <Section title={props.title} headingLevel={3} actions={props.aside ? <span class="t-meta text-ink-3">{props.aside}</span> : undefined} class="border-t border-rule py-5 first:border-t-0 first:pt-0">{props.children}</Section>;

/** Names the need a task waits on, so what a person typed for one is not kept for the next. */
const needKey = (task: Task): string | undefined => (task.needs ? `${task.id}:${JSON.stringify(task.needs)}` : undefined);

/** What a task waits for from a person, answered on its page, from its whole record. */
function Needs(props: { task: Task; onSelect: (id: string) => void; onOrder: (ids: readonly string[]) => void }): JSX.Element {
  const place = usePlace();
  return (
    <Show when={needKey(props.task)} keyed>
      <DecisionCard workspaceId={place.id()} role={place.summary().role} task={props.task} record={props.task} need={props.task.needs as TaskNeed} href={place.to(`/tasks/${props.task.rootId}?link=${props.task.id}`)} onSelect={props.onSelect} onOrder={props.onOrder} />
    </Show>
  );
}

function CheckRow(props: { check: Check; /** It judged the goal as a whole against what done means. */ whole: boolean }): JSX.Element {
  return (
    <li class="border-b border-rule py-3 last:border-b-0">
      <p class="flex flex-wrap items-center gap-x-2 t-text">
        <span class={`inline-flex items-center gap-1.5 font-semibold ${props.check.pass ? "text-ok" : "text-bad"}`}><Icon name={props.check.pass ? "lucide-badge-check" : "lucide-undo-2"} />{props.check.pass ? t("check.passed") : t("check.sentBack")}</span>
        <span class="text-ink-2">{t(props.check.by.id === "brain" ? "check.byBrain" : props.check.by.kind === "agent" ? "check.byAgent" : "check.byPerson", { name: props.check.by.name, round: props.check.round })}</span>
        <Show when={props.whole}><span class="rounded-full border border-rule-2 px-2 t-meta font-medium text-ink-2">{t("check.whole")}</span></Show>
        <Show when={props.check.score !== null && props.check.by.id !== "brain"}><span class="text-ink-2">{t("check.score", { score: Math.round((props.check.score ?? 0) * 100) })}</span></Show>
        <span class="ms-auto t-meta text-ink-3">{dateTime(props.check.at)}</span>
      </p>
      {/* The findings of a check that ran something say what its rows say. */}
      <Show when={props.check.verification} fallback={<Show when={props.check.findings}><Markdown text={props.check.findings} class="mt-2" /></Show>}>{(rows) => <Verifications rows={rows()} />}</Show>
    </li>
  );
}

/** What looks into a failed task: its heal task's progress and analysis, and the fix or the question that waits for a person, decided where it is shown. */
function Healing(props: { heal: NonNullable<Task["heal"]> }): JSX.Element {
  const place = usePlace();
  const heal = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: props.heal.taskId }));
  return (
    <div class="mt-5 flex flex-col gap-3" role="group" aria-label={t("heal.title")}>
      <p class="t-text font-semibold text-ink-2">{t("heal.title")}</p>
      <Show when={heal.data()} fallback={<Show when={heal.error()} fallback={<Loading />}><Failure error={heal.error()} retry={heal.refetch} /></Show>}>
        {(healing) => (<>
          <Show when={["waiting", "ready", "running"].includes(healing().state)}><p class="t-text text-ink-2">{t("heal.running")}</p></Show>
          <Needs task={healing()} onSelect={() => undefined} onOrder={() => undefined} />
          <Show when={healing().state === "done" && healing().result}><div class="rounded-card bg-paper px-4 py-3"><Markdown text={healing().result ?? ""} /></div></Show>
          <Show when={healing().state === "failed" || healing().state === "stopped"}><p class="t-text text-ink-2">{t("heal.ended")}</p></Show>
          <p class="t-text"><A href={place.to(`/tasks/${healing().id}`)} class="link">{t("heal.open")}</A></p>
        </>)}
      </Show>
    </div>
  );
}

/** Everything recorded for the selected link: result, check, evidence, approvals, cost, pull request. */
function Detail(props: { task: Task; isGoal: boolean; onSelect: (id: string) => void; onOrder: (ids: readonly string[]) => void }): JSX.Element {
  const place = usePlace();
  const stop = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.stopped")); });
  const retry = useAction(async () => { await command("task.retry", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.retried")); });
  const task = (): Task => props.task;
  const open = (): boolean => ["waiting", "ready", "running", "needs_you"].includes(task().state);
  const decided = () => task().approvals.filter((approval) => !(task().needs?.kind === "approval" && task().needs && approval.id === (task().needs as { approvalId: string }).approvalId));
  const runs = (): readonly Attempt[] => task().attempts;
  const children = (): TaskSummary[] => (props.isGoal ? [] : task().subtasks.filter((sub) => sub.parentId === task().id));
  const unstarted = (): boolean => props.isGoal && task().needs?.kind !== "confirm-plan" && task().subtasks.some((sub) => sub.parentId === task().id && (sub.state === "waiting" || sub.state === "ready"));
  const skipped = (): boolean => task().state === "done" && task().result === "skipped";
  /** What done means is said of a goal whose work is that of its sub-tasks; a plan that waits to be confirmed shows it with the plan. */
  const outcomeEditable = (): boolean => open() && task().agent === null && place.can("member");
  const outcomeShown = (): boolean => props.isGoal && task().parentId === null && task().needs?.kind !== "confirm-plan" && (task().outcome !== null || (outcomeEditable() && task().heals === undefined));
  return (
    <article aria-label={task().title}>
      <DetailHeader class="mb-5" headingLevel={2} title={<bdi>{props.isGoal ? t("graph.goal") : titleOf(task())}</bdi>}
        subtitle={<span class="flex flex-wrap items-center gap-x-3 gap-y-1"><StateWord state={task().state} verified={recordVerified(task())} /><Show when={task().agent}><span>{t("task.agent", { agent: task().agent ?? "" })}</span></Show></span>}>
        <Show when={place.can("member")}>
          <Show when={task().state === "failed" || (task().state === "stopped" && !task().supersededBy)}><Button variant="outline" size="md" iconLeft="lucide-rotate-cw" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("task.retry")}</Button></Show>
          <Show when={open()}><ConfirmButton label={props.isGoal ? t("task.stop.goal") : t("task.stop")} confirm={t("task.stop.confirm")} busy={stop.busy()} onConfirm={() => void stop.run()} icon="lucide-square" /></Show>
        </Show>
      </DetailHeader>
      <Failure error={stop.error() ?? retry.error()} class="mb-4" />
      <Waiting task={task()} />
      <Needs task={task()} onSelect={props.onSelect} onOrder={props.onOrder} />
      <Show when={task().supersededBy}>
        {(newer) => (
          <p class="mb-6 rounded-card bg-paper px-4 py-3 t-text text-ink-2" role="note" data-superseded>
            {t(`task.superseded.${newer().state}`, { when: dateTime(newer().at), hours: newer().hours })}{" "}
            <A href={`${place.to(`/tasks/${newer().rootId}`)}?link=${newer().taskId}`} class="link">{t("task.superseded.open")}</A>
          </p>
        )}
      </Show>

      <Show when={task().heals}>{(failed) => <p class="mb-6 t-text text-ink-2">{t("heal.for")} <A href={`${place.to(`/tasks/${failed().rootId}`)}?link=${failed().id}`} class="link"><bdi>{failed().title}</bdi></A></p>}</Show>
      <Show when={props.isGoal && !task().heals} fallback={
        <Disclosure class="mb-6" summary={t("task.asked")}>
          <Markdown text={task().goal} class="rounded-card bg-paper px-4 py-3" />
          <Show when={task().settings.when}><p class="mt-2 t-meta text-ink-3">{t("task.when", { when: task().settings.when ?? "" })}</p></Show>
        </Disclosure>
      }>
        <Part title={t("task.goal")}><Markdown text={task().goal} /></Part>
      </Show>
      <Show when={outcomeShown()}>
        <Part title={t("outcome.title")}>
          <Show when={task().outcome} fallback={<Disclosure summary={t("outcome.open")}><OutcomePanel task={task()} editable={outcomeEditable()} /></Disclosure>}><OutcomePanel task={task()} editable={outcomeEditable()} /></Show>
        </Part>
      </Show>
      <Show when={unstarted() && place.can("member")}>
        <Part title={t("plan.edit.title")}><Disclosure summary={t("plan.edit.open")}><PlanEditor root={task()} /></Disclosure></Part>
      </Show>
      <Show when={props.isGoal}><GoalLimits task={task()} /></Show>
      <UnknownCalls task={task()} />
      <SavedProgress task={task()} />
      <QueuedNotice task={task()} />
      <LimitNotice task={task()} />
      <Show when={task().result !== null || task().state === "failed"}>
        <Part title={task().state === "failed" ? t("task.failed") : task().state === "stopped" ? t("task.stopped.why") : t("task.result")}>
          <Show when={!skipped()} fallback={<p class="t-text text-ink-2">{t("task.skipped")}</p>}>
            <Show when={task().state === "failed"} fallback={<Markdown text={task().state === "stopped" ? said(task().result ?? "") : task().result ?? ""} />}><p class="whitespace-pre-wrap rounded-card bg-bad-soft px-4 py-3 t-text text-bad" dir="auto">{said(task().result ?? runs().at(-1)?.failure?.detail ?? t("task.failed.unknown"))}</p><Show when={task().heal}>{(heal) => <Healing heal={heal()} />}</Show></Show>
          </Show>
        </Part>
      </Show>
      <Show when={children().length > 0}>
        <Part title={t("task.subtasks")}>
          <ul><For each={children()}>{(sub) => <li><button type="button" class="flex min-h-11 w-full items-center gap-3 rounded-control px-2 py-2 text-start hover:bg-wash" onClick={() => props.onSelect(sub.id)}><StateWord state={sub.state} verified={isVerified(task().checks, sub)} /><span class="min-w-0 truncate t-text text-ink">{titleOf(sub)}</span></button></li>}</For></ul>
        </Part>
      </Show>
      <Show when={task().checks.length > 0}>
        <Part title={t("task.check")} aside={task().settings.reviewBy ? t("task.check.by", { agent: task().settings.reviewBy ?? "", rounds: task().settings.maxRounds }) : undefined}>
          <ul><Keyed each={task().checks} by={(check) => check.id}>{(check) => <CheckRow check={check()} whole={task().outcome !== null && check().taskId === task().id} />}</Keyed></ul>
        </Part>
      </Show>
      <Show when={!skipped() && (runs().length > 0 || task().toolCalls.length > 0)}>
        <Part title={t("task.evidence")}><Evidence task={task()} /></Part>
      </Show>
      <Show when={decided().length > 0}>
        <Part title={t("task.approvals")}>
          <ul class="flex flex-col gap-5"><Keyed each={decided()} by={(approval) => approval.id}>{(approval) => <li><ApprovalView approval={approval()} workspaceId={place.id()} canDecide={place.can("member")} diff="show" /></li>}</Keyed></ul>
        </Part>
      </Show>
      <Show when={task().pullRequests.length > 0}>
        <Part title={t("task.pullRequests")}>
          <ul><For each={task().pullRequests}>{(pull) => <li class="flex flex-wrap items-center gap-x-3 gap-y-1 t-text"><Icon name="lucide-git-pull-request" class="size-4 text-ink-3" /><a class="link" href={pull.url} target="_blank" rel="noreferrer noopener">{t("task.pullRequest", { number: pull.number, project: pull.project })}</a><span class="t-meta text-ink-3">{pull.state}, {ago(pull.at)}</span></li>}</For></ul>
        </Part>
      </Show>
      <Show when={props.isGoal && task().notes.length > 0}>
        <Part title={t("task.notes")} aside={t("task.notes.help")}>
          <ul class="flex flex-col gap-3"><For each={task().notes}>{(note) => <li class="t-text"><p class="t-meta text-ink-3"><span class="font-semibold text-ink-2">{note.author}</span>, {ago(note.at)}</p><p class="whitespace-pre-wrap text-ink" dir="auto">{note.text}</p></li>}</For></ul>
        </Part>
      </Show>
      <Show when={runs().length > 0}>
        <Part title={t("task.cost")} aside={`${money(task().usage.microUsd)}, ${tokens(task().usage)}`}>
          <Show when={runs().some((attempt) => !attempt.priced)}><p class="mb-2 t-text text-ink-2">{t("task.cost.unpriced")}</p></Show>
          <Disclosure summary={t("task.cost.runs", { n: runs().length })}>
            <div class="overflow-x-auto">
              <table class="w-full t-text">
                <tbody>
                  <For each={runs()}>
                    {(attempt, index) => (
                      <tr class="border-b border-rule last:border-b-0">
                        <td class="whitespace-nowrap py-1.5 pe-3 font-medium text-ink">{t("task.run", { n: index() + 1 })}</td>
                        <td class="whitespace-nowrap py-1.5 pe-3 text-ink-2">{t(`attempt.kind.${attempt.verify ? "verify" : attempt.kind}`)}<Show when={!attempt.verify}>, {attempt.agent}</Show></td>
                        <td class="whitespace-nowrap py-1.5 pe-3 text-ink-3">{attempt.verify ? t("attempt.noModel") : [attempt.engine, attempt.model].filter(Boolean).join(", ")}</td>
                        <td class="whitespace-nowrap py-1.5 pe-3 text-ink-3">{attempt.yield ? t(`yield.${attempt.yield}`) : t(`attempt.state.${attempt.state}`)}<Show when={attempt.startedAt && attempt.finishedAt}> ({duration((attempt.finishedAt ?? 0) - (attempt.startedAt ?? 0))})</Show></td>
                        <td class="whitespace-nowrap py-1.5 pe-3 text-ink-3">{tokens(attempt.usage)}</td>
                        <td class="whitespace-nowrap py-1.5 text-end tabular-nums text-ink">{attempt.priced ? money(attempt.usage.microUsd) : t("cost.unpriced")}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
            <p class="mt-2 t-meta text-ink-3">{t("task.files", { hash: shortHash(task().snapshotDigest) })}</p>
          </Disclosure>
        </Part>
      </Show>
    </article>
  );
}

/** The record's pane needs this many pixels to be read beside the graph (a 520 px card and the gutter before it). */
const RECORD_MIN = 546;
const GRAPH_MIN = 420;
/** The graph may be drawn a little smaller to stand beside the record, never cut: its own gutter, and the share of its width it keeps. */
const GRAPH_GUTTER = 24;
const SHRINK = 0.85;
/** A phone shows one of the two at a time. */
const PHONE = "(max-width: 639px)";

/** The pixels the graph of a goal takes: a column for the goal and one for each step a task waits behind. */
function graphWidth(task: Task): number {
  const by = new Map(task.subtasks.map((sub) => [sub.id, sub]));
  const depths = new Map<string, number>();
  const depth = (id: string, seen: ReadonlySet<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    const sub = by.get(id);
    if (!sub || seen.has(id)) return 0;
    const next = new Set(seen).add(id);
    const value = 1 + Math.max(0, ...[...sub.waitsFor, ...(sub.parentId ? [sub.parentId] : [])].filter((other) => other !== task.id).map((other) => depth(other, next)));
    depths.set(id, value);
    return value;
  };
  const columns = 1 + Math.max(0, ...task.subtasks.map((sub) => depth(sub.id, new Set())));
  return columns * NODE_W + (columns - 1) * COL_GAP + 56;
}

/** The graph of a goal and the record of the selected task: side by side where the whole graph fits beside the record, stacked where not, one at a time on a phone. */
function GraphAndRecord(props: { task: Task; order: readonly string[] | undefined; selected: string; pane: "start" | "end"; onPane: (pane: "start" | "end") => void; onSelect: (id: string) => void; record: JSX.Element }): JSX.Element {
  const [width, setWidth] = createSignal(0);
  const phone = createMediaQuery(PHONE);
  let watched: ResizeObserver | undefined;
  /** Zero is the page set aside while code it needs arrives: the layout stays, and with it what a person had opened in it. */
  const measure = (element: HTMLDivElement): void => { watched = new ResizeObserver((entries) => { const now = Math.round(entries[0]?.contentRect.width ?? 0); if (now > 0) setWidth(now); }); watched.observe(element); };
  onCleanup(() => watched?.disconnect());
  const beside = (): boolean => width() - RECORD_MIN >= Math.max(GRAPH_MIN, graphWidth(props.task) * SHRINK + GRAPH_GUTTER);
  /** A share of the page no larger than leaves the record its room. */
  const share = (): number => Math.max((GRAPH_MIN / width()) * 100, Math.min(((width() - RECORD_MIN) / width()) * 100, (graphWidth(props.task) / width()) * 100));
  const graph = (): JSX.Element => (
    <>
      <TaskGraph record={props.task} order={props.task.needs?.kind === "confirm-plan" ? props.order : undefined} selected={props.selected} onSelect={props.onSelect} />
      <Show when={props.task.subtasks.length === 0 && props.task.state === "running"}><p class="mt-3 t-meta text-ink-3">{t("task.planning")}</p></Show>
    </>
  );
  const card = (): JSX.Element => <div class="rounded-card border border-rule bg-sheet p-4 sm:p-6" data-testid="task-record">{props.record}</div>;
  return (
    <div ref={measure} class="min-w-0">
      <Show when={width() > 0}>
        <Switch>
          <Match when={phone()}>
            <Show when={props.pane === "start"} fallback={<>
              <Button variant="ghost" size="md" iconLeft="lucide-chevron-left" class="mb-3 rtl:[&>span:first-child]:rotate-180" onClick={() => props.onPane("start")}>{t("graph.label")}</Button>
              {card()}
            </>}>{graph()}</Show>
          </Match>
          <Match when={beside()}>
            <PaneLayout compactAt="sm" defaultSize={share()} minStartSize={25} maxStartSize={((width() - RECORD_MIN) / width()) * 100} resizeLabel={t("task.resize")} class="gap-0"
              start={<div class="lg:sticky lg:top-3 lg:pe-5">{graph()}</div>} end={<div class="min-w-0 ps-6">{card()}</div>} />
          </Match>
          <Match when={true}>
            <div class="flex flex-col gap-4">
              <div class="rounded-card border border-rule bg-sheet p-3">{graph()}</div>
              <div class="mx-auto w-full max-w-[47.5rem]">{card()}</div>
            </div>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

/** One goal: its chain of sub-tasks, and what is recorded for the selected link. */
export default function TaskScreen(): JSX.Element {
  const place = usePlace();
  const params = useParams<{ taskId: string }>();
  const [search, setSearch] = useSearchParams<{ link?: string; view?: string }>();
  const [order, setOrder] = createSignal<readonly string[]>();
  createEffect(on(() => params.taskId, () => setOrder(undefined), { defer: true }));
  const [pane, setPane] = createSignal<"start" | "end">("end");
  const record = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: params.taskId }));
  /** The link shown beside the chain: the one in the address, else the first that needs a person, else the one running, else the goal. */
  const selectedId = createMemo((): string => {
    const task = record.data();
    if (!task) return params.taskId;
    if (search.link && (search.link === task.id || task.subtasks.some((sub) => sub.id === search.link))) return search.link;
    const leaf = (sub: TaskSummary): boolean => !task.subtasks.some((other) => other.parentId === sub.id);
    return (task.needs ? task : task.subtasks.find((sub) => sub.state === "needs_you" && leaf(sub)) ?? task.subtasks.find((sub) => sub.state === "running" && leaf(sub)) ?? task).id;
  });
  const sub = useQuery("task.get", () => (selectedId() === params.taskId ? undefined : { workspaceId: place.id(), taskId: selectedId() }));
  /** What was shown stays until the newly selected record is read: a page that collapsed for a moment would jump under a finger. */
  const selected = createMemo((before: Task | undefined): Task | undefined => {
    if (selectedId() === params.taskId) return record.data();
    const read = sub.data();
    return read ?? (sub.error() === undefined && before?.rootId === record.data()?.rootId ? before : undefined);
  }, undefined);
  /** The goal as a graph (the default) or as a timeline, kept in the address as `?view=timeline`. */
  const timeline = (): boolean => search.view === "timeline";
  /** What is recorded for the selected link, beside the graph and under the timeline. */
  const detail = (): JSX.Element => (
    <Show when={selected()} fallback={<Failure error={sub.error()} retry={sub.refetch} />}>
      {(current) => <Detail task={current()} isGoal={current().id === params.taskId} onSelect={select} onOrder={setOrder} />}
    </Show>
  );
  const select = (id: string): void => { setSearch({ link: id }, { replace: true }); setPane("end"); };
  return (
    <Ready shape="split" data={record.data()} error={record.error()} retry={record.refetch}>
      {(task) => (
        <Page width="full" title={<bdi>{task().title}</bdi>} text={task().title}
          back={task().parentId ? { href: place.to(`/tasks/${task().rootId}?link=${task().id}`), label: t("task.back.goal") } : { href: place.to("/work"), label: t("nav.work") }}
          description={<>
            {task().createdByName ? t("task.started.by", { name: task().createdByName ?? "", when: ago(task().createdAt) }) : t("task.started", { when: ago(task().createdAt) })}
            <Show when={task().play}> {t("task.started.play", { play: place.workspace.data()?.snapshot.plays[task().play ?? ""]?.title ?? task().play ?? "" })}</Show>
            <Show when={task().usage.microUsd > 0}> {t(task().finishedAt ? "task.cost.total" : "task.cost.soFar", { cost: money(task().usage.microUsd) })}</Show>
          </>}>
          {/* Of the goal as a whole, whatever is selected below: its proof once it has ended, and before that where it stands. */}
          <Show when={task().parentId === null && task().proof}>{(proof) => <ProofCard task={task()} proof={proof()} />}</Show>
          <Show when={task().parentId === null && task().finishedAt === null}><ProgressNote task={task()} /></Show>
          <Tabs id="task-view" label={t("task.view")} value={timeline() ? "timeline" : "graph"} onChange={(value) => setSearch({ view: value === "timeline" ? "timeline" : undefined }, { replace: true })} panelClass="pt-4"
            items={[{ value: "graph", label: t("task.view.graph") }, { value: "timeline", label: t("task.view.timeline") }]}>
            <Show when={timeline()} fallback={<GraphAndRecord task={task()} order={order()} selected={selectedId()} pane={pane()} onPane={setPane} onSelect={select} record={detail()} />}>
              <div class="flex flex-col gap-5">
                <div class="rounded-card border border-rule bg-sheet p-4 sm:p-5"><Timeline record={task()} selected={selectedId()} onSelect={select} /></div>
                <div class="mx-auto w-full max-w-[47.5rem] rounded-card border border-rule bg-sheet p-4 sm:p-6" data-testid="task-record">{detail()}</div>
              </div>
            </Show>
          </Tabs>
        </Page>
      )}
    </Ready>
  );
}
