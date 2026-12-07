import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { Button, Checkbox } from "@talelk/newui-atoms";
import type { TaskState, TaskSummary } from "@brain/contracts";
import { command, useAction, useQuery } from "../../data/api";
import { useSession } from "../../data/session";
import { intlLocale, t, tn } from "../../i18n";
import { costOf, isolate, shownState } from "../../lib/format";
import { goalName } from "../../lib/said";
import { Icon } from "../ui/Icon";
import { roleAtLeast, TASK_STATES } from "../../lib/model";
import { allVerified } from "../../lib/progress";
import { ConfirmButton, needText } from "../bits";
import { Keyed } from "../../lib/keyed";
import { newGoalHref } from "../NewGoal";
import { startable } from "../../lib/home";
import { Ago } from "../ui/Ago";
import { ChainProgress } from "../ui/ChainProgress";
import { Empty, Failure, NoMatch, Ready } from "../ui/states";
import { StateWord } from "../ui/StateWord";
import { done } from "../ui/toast";
import type { WorkScope } from "./scope";

const PAGE = 50;
/** The most goals one list holds (the limit of `tasks.list`); older ones are found by their words. */
const MOST = 200;
const ATTENTION: ReadonlySet<TaskState> = new Set(["needs_you", "failed"]);
const OPEN: readonly TaskState[] = ["waiting", "ready", "running", "needs_you"];
/** The words searched for are sent once the person has stopped typing. */
const SETTLE_MS = 250;

/** One goal: its state, its title with what it needs, its chain of steps, when and what it cost. The row opens it; its checkbox selects it. */
function Row(props: { task: TaskSummary; slug: string; where: string | undefined; /** The person only reads this workspace: what waits is not theirs to decide. */ others: boolean; selectable: boolean; selected: boolean; onSelect: (on: boolean) => void }): JSX.Element {
  const task = (): TaskSummary => props.task;
  /** What needs this person or failed is pulled forward by an edge; what is done recedes. */
  const attention = (): boolean => !props.others && ATTENTION.has(shownState(task()));
  const note = (): JSX.Element | undefined => {
    const need = task().needs;
    // A wait further down is already said by the row's state.
    if (need) return <span class={props.others ? "" : "text-needs-text"}>{needText(need)}</span>;
    if (task().supersededBy) return t("tasks.superseded");
    // A question put in a goal's conversation is a goal of its own: it is said to be one, and about which.
    if (task().asked) return t("tasks.asked", { goal: isolate(task().asked?.title ?? "") });
    return task().createdByName ? undefined : (task().play ?? undefined);
  };
  /** Who started it is said whatever the row says besides. */
  const starter = (): string | undefined => (task().createdByName ? t("tasks.by", { name: task().createdByName ?? "" }) : undefined);
  return (
    <li class="row transition-colors hover:bg-wash" data-attn={attention() ? shownState(task()) : undefined} data-testid="goal-row">
      <span class="relative z-10 flex w-5 shrink-0 justify-center">
        <Show when={props.selectable}><Checkbox checked={props.selected} onCheckedChange={(on) => props.onSelect(on === true)} aria-label={t("work.goals.select", { goal: goalName(task()) })} /></Show>
      </span>
      <span class="w-44 shrink-0 max-md:w-auto"><StateWord row iconOnlyOnPhone state={shownState(task())} paused={task().paused} others={props.others} verified={allVerified(task())} unmade={task().unmade} /></span>
      <span class="min-w-0 flex-1">
        <A href={`/w/${props.slug}/tasks/${task().id}`} class={`page-start block truncate t-text font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent ${shownState(task()) === "done" ? "text-ink-2" : "text-ink"}`} dir="auto">{goalName(task())}</A>
        <span class="row-meta flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 t-meta text-ink-3">
                    <Show when={props.where}><span class="truncate">{props.where}</span></Show>
          <Show when={task().evaluation}><span class="inline-flex items-center gap-1 whitespace-nowrap font-medium text-ink-2" data-testid="goal-evaluation"><Icon name="lucide-flask-conical" class="size-3" />{t("eval.badge")}</span></Show>
          <Show when={note()}><span class="min-w-0 truncate" data-keep>{note()}</span></Show>
          <Show when={starter()}><span class="min-w-0 truncate" data-testid="goal-starter">{starter()}</span></Show>
          <Ago class="whitespace-nowrap sm:hidden" at={task().createdAt} />
        </span>
      </span>
      <span class="w-32 shrink-0 max-lg:hidden"><ChainProgress links={task().links ?? []} others={props.others} count quiet={shownState(task()) === "done"} /></span>
      <Ago class="w-28 shrink-0 truncate text-end t-meta text-ink-3 max-sm:hidden" at={task().createdAt} />
      {/* An evaluation's own goal does no work: what its replays cost is said on its page. */}
      <span class="min-w-16 shrink-0 whitespace-nowrap text-end t-text tabular text-ink-2">{task().evaluation === "run" || (task().unpriced && task().microUsd <= 0) ? "" : costOf(task())}</span>
    </li>
  );
}

/** What the list can be ordered by. Age is the Governor's order, so it reaches every goal; the rest orders the newest ones read. */
const ORDERS = ["newest", "oldest", "cost", "person", "state"] as const;
type Order = (typeof ORDERS)[number];
/** What waits for a person first, then what is under way, then what ended. */
const STATE_ORDER: readonly TaskState[] = ["needs_you", "running", "ready", "waiting", "failed", "stopped", "done"];

function inOrderOf(tasks: readonly TaskSummary[], order: Order): readonly TaskSummary[] {
  if (order === "newest" || order === "oldest") return tasks;
  if (order === "cost") return [...tasks].sort((a, b) => b.microUsd - a.microUsd);
  if (order === "person") { const names = new Intl.Collator(intlLocale()); return [...tasks].sort((a, b) => names.compare(a.createdByName ?? "", b.createdByName ?? "")); }
  return [...tasks].sort((a, b) => STATE_ORDER.indexOf(shownState(a)) - STATE_ORDER.indexOf(shownState(b)));
}

/** The goals, newest first unless ordered otherwise, of one workspace or all: filtered by state and words, several stopped at once. */
export function Goals(props: { scope: WorkScope }): JSX.Element {
  const session = useSession();
  const [params, setParams] = useSearchParams<{ state?: string; order?: string }>();
  const order = (): Order => ((ORDERS as readonly string[]).includes(params.order ?? "") ? (params.order as Order) : "newest");
  const state = (): TaskState | undefined => ((TASK_STATES as readonly string[]).includes(params.state ?? "") ? (params.state as TaskState) : undefined);
  const [limit, setLimit] = createSignal(PAGE);
  const [words, setWords] = createSignal(props.scope.search().trim());
  createEffect(() => { const typed = props.scope.search().trim(); const timer = setTimeout(() => setWords(typed), SETTLE_MS); onCleanup(() => clearTimeout(timer)); });
  /** The end of the list the Governor is asked for. */
  const end = (): "newest" | "oldest" => (order() === "oldest" ? "oldest" : "newest");
  createEffect(on(() => [state(), words(), props.scope.workspace()?.id, end()].join("\n"), () => { setLimit(PAGE); setSelected(new Set<string>()); }, { defer: true }));
  const workspaceId = (): string | undefined => props.scope.workspace()?.id;
  /** Goals only: a sub-task is reached through its goal. */
  const list = useQuery("tasks.list", () => ({ ...(workspaceId() ? { workspaceId: workspaceId() as string } : {}), rootsOnly: true, ...(state() ? { state: state() as TaskState } : {}), ...(words() !== "" ? { search: words() } : {}), order: end(), limit: limit() }));
  // While another filter or page is on its way the last answer of this workspace stays, so the list keeps its place.
  const kept = createMemo<{ key: string; data: NonNullable<ReturnType<typeof list.data>> } | undefined>((last) => { const data = list.data(); const key = workspaceId() ?? "all"; return data ? { key, data } : last?.key === key ? last : undefined; }, undefined);
  const place = (id: string) => session.workspaces().find((workspace) => workspace.id === id);
  const canStop = (task: TaskSummary): boolean => OPEN.includes(task.state) && roleAtLeast(place(task.workspaceId)?.role ?? "viewer", "member") && place(task.workspaceId)?.status === "active";
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set<string>());
  const picked = (): TaskSummary[] => (kept()?.data.tasks ?? []).filter((task) => selected().has(task.id) && canStop(task));
  const stop = useAction(async () => {
    const goals = picked();
    for (const task of goals) await command("task.stop", { workspaceId: task.workspaceId, taskId: task.id });
    setSelected(new Set<string>());
    done(tn("toast.goalsStopped", goals.length));
  });
  const select = (id: string, on: boolean): void => { const next = new Set(selected()); if (on) next.add(id); else next.delete(id); setSelected(next); };
  const filtered = (): boolean => state() !== undefined || words() !== "";
  const clear = (): void => { setParams({ state: undefined, q: undefined }, { replace: true }); };
  const first = (): string | undefined => startable(session.workspaces()).find((workspace) => !workspaceId() || workspace.id === workspaceId())?.slug;
  return (
    <div class="flex flex-col gap-3">
      <div class="flex items-center gap-2">
      <div class="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1 sm:flex-wrap" role="group" aria-label={t("tasks.filter")}>
        <For each={[undefined, ...TASK_STATES]}>
          {(value) => (
            <button type="button" class="chip" aria-pressed={state() === value} onClick={() => setParams({ state: value }, { replace: true })}>{value === "running" ? t("tasks.filter.running") : value ? t(`state.${value}`) : t("tasks.filter.all")}</button>
          )}
        </For>
      </div>
        <label class="ms-auto flex shrink-0 items-center gap-1.5 t-meta text-ink-3">
          <span class="max-sm:sr-only">{t("tasks.order")}</span>
          <select class="h-8 rounded-control border border-rule-2 bg-sheet py-1 pe-8 ps-2 t-text text-ink rtl:bg-[position:left_0.5rem_center]" onChange={(event) => setParams({ order: event.currentTarget.value === "newest" ? undefined : event.currentTarget.value }, { replace: true })}>
            <For each={ORDERS}>{(value) => <option value={value} selected={order() === value}>{t(`tasks.order.${value}`)}</option>}</For>
          </select>
        </label>
      </div>
      <Failure error={stop.error()} />
      <Ready shape="table" data={kept()?.data} error={list.error()} retry={list.refetch}>
        {(loaded) => (
          <Show when={loaded().tasks.length > 0} fallback={
            <Show when={filtered()} fallback={<Empty bordered icon="lucide-list-checks" title={t("tasks.none")} description={t("tasks.none.text")} action={<Show when={first()}>{(slug) => <Button variant="solid" theme="blue" size="md" route={newGoalHref(slug())}>{t("work.newGoal")}</Button>}</Show>} />}>
              <NoMatch title={t("tasks.none.match")} description={t("tasks.none.match.text")} count={(state() ? 1 : 0) + (words() !== "" ? 1 : 0)} onClear={clear} label={t("work.filters.clear")} />
            </Show>
          }>
            <Show when={picked().length > 0}>
              <div class="enter sticky top-0 z-20 flex flex-wrap items-center gap-3 rounded-card border border-rule-2 bg-sheet px-3 py-2 bar" role="region" aria-label={t("work.goals.selection")}>
                <p class="t-text font-medium text-ink" role="status">{tn("table.selected", picked().length)}</p>
                <span class="ms-auto flex gap-2">
                  <Button variant="ghost" size="md" onClick={() => setSelected(new Set<string>())}>{t("action.cancel")}</Button>
                  <ConfirmButton label={t("tasks.stop.selected")} confirm={tn("work.goals.stop.confirm", picked().length)} busy={stop.busy()} icon="lucide-square" onConfirm={() => void stop.run()} />
                </span>
              </div>
            </Show>
            <div class="overflow-hidden rounded-card border border-rule bg-sheet">
              <div class="flex items-center gap-3 border-b border-rule px-(--pad) py-2 t-meta font-medium text-ink-3 max-sm:hidden" aria-hidden="true">
                <span class="w-5 shrink-0" /><span class="w-44 shrink-0 max-md:hidden">{t("tasks.col.state")}</span><span class="flex-1">{t("tasks.col.goal")}</span><span class="w-32 shrink-0 max-lg:hidden">{t("work.col.progress")}</span><span class="w-28 shrink-0 text-end">{t("tasks.col.started")}</span><span class="w-16 shrink-0 text-end">{t("tasks.col.cost")}</span>
              </div>
              <ul class="divide-y divide-rule" aria-label={t("work.tab.goals")}>
                <Keyed each={inOrderOf(loaded().tasks, order())} by={(task) => task.id}>
                  {(task) => <Row task={task()} slug={place(task().workspaceId)?.slug ?? ""} where={workspaceId() ? undefined : place(task().workspaceId)?.name} others={!roleAtLeast(place(task().workspaceId)?.role ?? "viewer", "member")} selectable={canStop(task())} selected={selected().has(task().id)} onSelect={(on) => select(task().id, on)} />}
                </Keyed>
              </ul>
            </div>
            <p class="t-meta text-ink-3" role="status">{tn("table.goals", loaded().tasks.length)}</p>
            <Show when={order() !== end() && loaded().tasks.length >= limit()}><p class="t-meta text-ink-3" data-testid="order-bound">{tn("tasks.order.loaded", loaded().tasks.length)}</p></Show>
            <Show when={loaded().tasks.length >= limit()}>
              <Show when={limit() < MOST} fallback={<p class="text-center t-meta text-ink-3">{t(end() === "oldest" ? "tasks.newer" : "tasks.older")}</p>}>
                <div class="text-center"><Button variant="outline" size="md" onClick={() => setLimit(Math.min(MOST, limit() + PAGE))}>{t("tasks.more")}</Button></div>
              </Show>
            </Show>
          </Show>
        )}
      </Ready>
    </div>
  );
}
