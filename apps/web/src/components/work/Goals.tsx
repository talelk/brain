import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { Button, Checkbox } from "@talelk/newui-atoms";
import type { TaskState, TaskSummary } from "@brain/contracts";
import { command, query, useAction, useLive } from "../../data/api";
import { useSession } from "../../data/session";
import { t, tn } from "../../i18n";
import { ago, money, shownState } from "../../lib/format";
import { roleAtLeast, TASK_STATES } from "../../lib/model";
import { allVerified } from "../../lib/progress";
import { ConfirmButton, Keyed, needText } from "../bits";
import { newGoalHref } from "../NewGoal";
import { startable } from "../../lib/home";
import { ChainProgress } from "../ui/ChainProgress";
import { Empty, Failure, Ready } from "../ui/states";
import { StateWord } from "../ui/StateWord";
import { done } from "../ui/toast";
import type { WorkScope } from "./scope";

const PAGE = 50;
/** The most goals one list holds (the limit of `tasks.list`); older ones are found by their words. */
const MOST = 200;
const OPEN: readonly TaskState[] = ["waiting", "ready", "running", "needs_you"];
/** The words searched for are sent once the person has stopped typing. */
const SETTLE_MS = 250;

/** One goal: its state, its title with what it needs, its chain of steps, when and what it cost. The row opens it; its checkbox selects it. */
function Row(props: { task: TaskSummary; slug: string; where: string | undefined; /** The person only reads this workspace: what waits is not theirs to decide. */ others: boolean; selectable: boolean; selected: boolean; onSelect: (on: boolean) => void }): JSX.Element {
  const task = (): TaskSummary => props.task;
  const note = (): JSX.Element | undefined => {
    const need = task().needs;
    if (need) return <span class={props.others ? "" : "text-needs-text"}>{needText(need)}</span>;
    if (task().waitingForYou > 0) return props.others ? t("state.others") : <span class="text-needs-text">{t("link.needsYou")}</span>;
    if (task().supersededBy) return t("tasks.superseded");
    return task().createdByName ? t("tasks.by", { name: task().createdByName ?? "" }) : (task().play ?? undefined);
  };
  return (
    <li class="goal-row relative flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-wash sm:px-4" data-testid="goal-row">
      <span class="relative z-10 flex w-5 shrink-0 justify-center">
        <Show when={props.selectable}><Checkbox checked={props.selected} onCheckedChange={(on) => props.onSelect(on === true)} aria-label={t("work.goals.select", { goal: task().title })} /></Show>
      </span>
      <span class="w-30 shrink-0 max-md:hidden"><StateWord state={shownState(task())} paused={task().paused} others={props.others} verified={allVerified(task())} /></span>
      <span class="min-w-0 flex-1">
        <A href={`/w/${props.slug}/tasks/${task().id}`} class="page-start block truncate t-text font-medium text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent" dir="auto">{task().title}</A>
        <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 t-meta text-ink-3">
          <span class="md:hidden"><StateWord state={shownState(task())} paused={task().paused} others={props.others} verified={allVerified(task())} class="!text-xs" /></span>
          <Show when={props.where}><span class="truncate">{props.where}</span></Show>
          <Show when={note()}><span class="min-w-0 truncate">{note()}</span></Show>
          <span class="whitespace-nowrap sm:hidden">{ago(task().createdAt)}</span>
        </span>
      </span>
      <span class="w-32 shrink-0 max-lg:hidden"><ChainProgress links={task().links ?? []} count /></span>
      <time class="w-28 shrink-0 truncate text-end t-meta text-ink-3 max-sm:hidden" datetime={new Date(task().createdAt).toISOString()}>{ago(task().createdAt)}</time>
      <span class="w-16 shrink-0 text-end t-text tabular-nums text-ink-2">{money(task().microUsd)}</span>
    </li>
  );
}

/** The goals, newest first, of one workspace or all: filtered by state and words, several stopped at once. */
export function Goals(props: { scope: WorkScope }): JSX.Element {
  const session = useSession();
  const [params, setParams] = useSearchParams<{ state?: string }>();
  const state = (): TaskState | undefined => ((TASK_STATES as readonly string[]).includes(params.state ?? "") ? (params.state as TaskState) : undefined);
  const [limit, setLimit] = createSignal(PAGE);
  const [words, setWords] = createSignal(props.scope.search().trim());
  createEffect(() => { const typed = props.scope.search().trim(); const timer = setTimeout(() => setWords(typed), SETTLE_MS); onCleanup(() => clearTimeout(timer)); });
  createEffect(on(() => [state(), words(), props.scope.workspace()?.id], () => { setLimit(PAGE); setSelected(new Set<string>()); }, { defer: true }));
  const workspaceId = (): string | undefined => props.scope.workspace()?.id;
  /** Goals only: a sub-task is reached through its goal. */
  const list = useLive(() => `${workspaceId() ?? "all"}:${state() ?? "all"}:${words()}:${limit()}`, () => query("tasks.list", { ...(workspaceId() ? { workspaceId: workspaceId() as string } : {}), rootsOnly: true, ...(state() ? { state: state() as TaskState } : {}), ...(words() !== "" ? { search: words() } : {}), limit: limit() }));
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
      <div class="flex flex-wrap gap-1.5" role="group" aria-label={t("tasks.filter")}>
        <For each={[undefined, ...TASK_STATES]}>
          {(value) => (
            <button type="button" class="chip" aria-pressed={state() === value} onClick={() => setParams({ state: value }, { replace: true })}>{value ? t(`state.${value}`) : t("tasks.filter.all")}</button>
          )}
        </For>
      </div>
      <Failure error={stop.error()} />
      <Ready shape="table" data={kept()?.data} error={list.error()} retry={list.refetch}>
        {(loaded) => (
          <Show when={loaded().tasks.length > 0} fallback={
            <Show when={filtered()} fallback={<Empty bordered icon="lucide-list-checks" title={t("tasks.none")} description={t("tasks.none.text")} action={<Show when={first()}>{(slug) => <Button variant="solid" theme="blue" size="md" route={newGoalHref(slug())}>{t("work.newGoal")}</Button>}</Show>} />}>
              <Empty bordered icon="lucide-search-x" title={t("tasks.none.match")} description={t("tasks.none.match.text")} action={<Button variant="outline" size="md" onClick={clear}>{t("work.filters.clear")}</Button>} />
            </Show>
          }>
            <Show when={picked().length > 0}>
              <div class="enter sticky top-0 z-20 flex flex-wrap items-center gap-3 rounded-card border border-rule-2 bg-sheet px-3 py-2 floating" role="region" aria-label={t("work.goals.selection")}>
                <p class="t-text font-medium text-ink" role="status">{tn("table.selected", picked().length)}</p>
                <span class="ms-auto flex gap-2">
                  <Button variant="ghost" size="md" onClick={() => setSelected(new Set<string>())}>{t("action.cancel")}</Button>
                  <ConfirmButton label={t("tasks.stop.selected")} confirm={tn("work.goals.stop.confirm", picked().length)} busy={stop.busy()} icon="lucide-square" onConfirm={() => void stop.run()} />
                </span>
              </div>
            </Show>
            <div class="overflow-hidden rounded-card border border-rule bg-sheet">
              <div class="flex items-center gap-3 border-b border-rule px-3 py-2 t-meta font-medium text-ink-3 max-sm:hidden sm:px-4" aria-hidden="true">
                <span class="w-5 shrink-0" /><span class="w-30 shrink-0 max-md:hidden">{t("tasks.col.state")}</span><span class="flex-1">{t("tasks.col.goal")}</span><span class="w-32 shrink-0 max-lg:hidden">{t("work.col.progress")}</span><span class="w-28 shrink-0 text-end">{t("tasks.col.started")}</span><span class="w-16 shrink-0 text-end">{t("tasks.col.cost")}</span>
              </div>
              <ul class="divide-y divide-rule" aria-label={t("work.tab.goals")}>
                <Keyed each={loaded().tasks} by={(task) => task.id}>
                  {(task) => <Row task={task()} slug={place(task().workspaceId)?.slug ?? ""} where={workspaceId() ? undefined : place(task().workspaceId)?.name} others={!roleAtLeast(place(task().workspaceId)?.role ?? "viewer", "member")} selectable={canStop(task())} selected={selected().has(task().id)} onSelect={(on) => select(task().id, on)} />}
                </Keyed>
              </ul>
            </div>
            <p class="t-meta text-ink-3" role="status">{tn("table.goals", loaded().tasks.length)}</p>
            <Show when={loaded().tasks.length >= limit()}>
              <Show when={limit() < MOST} fallback={<p class="text-center t-meta text-ink-3">{t("tasks.older")}</p>}>
                <div class="text-center"><Button variant="outline" size="md" onClick={() => setLimit(Math.min(MOST, limit() + PAGE))}>{t("tasks.more")}</Button></div>
              </Show>
            </Show>
          </Show>
        )}
      </Ready>
    </div>
  );
}
