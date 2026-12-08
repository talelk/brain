import { createEffect, createSignal, For, on, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Badge, Button } from "@talelk/newui-atoms";
import type { Priority, Queue, QueueItem, QueueRun, QueueRunner } from "@brain/contracts";
import { PRIORITIES } from "@brain/contracts/limits";
import { HOST_CAPABILITY } from "@brain/contracts/launcher";
import { command, query, useAction, type Loaded } from "../../data/api";
import { offline } from "../../data/live";
import { useSession } from "../../data/session";
import { t, tn } from "../../i18n";
import { useNow } from "../../lib/clock";
import { count, dateTime, duration, money, titleOf } from "../../lib/format";
import { brainOf, brainToml, paths } from "../../lib/files";
import { noRoom, waitText } from "../../lib/queue";
import { goalNameOf } from "../../lib/said";
import { ConfirmButton } from "../bits";
import { Keyed } from "../../lib/keyed";
import { DomainBadges } from "../Trust";
import { Capacity } from "../ui/Capacity";
import { Disclosure } from "../ui/Disclosure";
import { Icon } from "../ui/Icon";
import { Empty, Failure, NoMatch, Ready } from "../ui/states";
import { done } from "../ui/toast";
import { matches, type WorkScope } from "./scope";

const reduced = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Moves a list's rows smoothly when their order changes: each row is measured, and one that moved slides from where it was. Nothing moves for a person who asked for less motion. */
function flip(list: () => HTMLElement | undefined, order: () => readonly string[]): void {
  let last = new Map<string, number>();
  createEffect(on(order, () => {
    const box = list();
    if (!box) return;
    queueMicrotask(() => {
      const next = new Map<string, number>();
      for (const row of box.querySelectorAll<HTMLElement>("[data-flip]")) {
        const key = row.dataset["flip"] as string;
        const top = row.offsetTop;
        next.set(key, top);
        const before = last.get(key);
        if (before !== undefined && before !== top && !reduced()) row.animate([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], { duration: 200, easing: "ease-out" });
      }
      last = next;
    });
  }));
}

/** Writes `[limits] paused` into the workspace's brain.toml: nothing of it starts while true, what runs goes on. */
async function setPaused(workspaceId: string, paused: boolean): Promise<void> {
  const brain = brainOf((await query("workspace.get", { workspaceId, view: "brief" })).snapshot);
  await command("file.write", { workspaceId, files: [{ path: paths.brain, content: brainToml({ ...brain, limits: { ...brain.limits, paused } }) }], message: paused ? "Pause the queue" : "Resume the queue" });
  done(t(paused ? "toast.queuePaused" : "toast.queueResumed"));
}

/** An admin's pause of one workspace's whole queue, offered where the queue of that workspace is shown. */
export function PauseQueue(props: { scope: WorkScope; queue: Loaded<Queue> }): JSX.Element {
  const found = () => props.scope.workspace();
  const pause = useAction(async () => { const workspace = found(); if (workspace) await setPaused(workspace.id, true); });
  return (
    <Show when={found()?.role === "admin" && found()?.status === "active" && !props.queue.data()?.paused.some((workspace) => workspace.id === found()?.id)}>
      <Button variant="outline" size="md" iconLeft="lucide-pause" loading={pause.busy()} disabled={offline()} onClick={() => void pause.run()}>{t("queue.pauseWorkspace")}</Button>
      <Failure error={pause.error()} />
    </Show>
  );
}

function Slot(props: { run?: QueueRun; hidden?: boolean; /** What the runner has none left of, so that an empty slot takes nothing. */ full?: "memory" | "cpu" | undefined }): JSX.Element {
  const now = useNow(1000);
  return (
    <li class={`flex min-h-14 flex-col justify-center rounded-control border px-3 py-2 ${props.run ? "border-rule-2 bg-sheet" : "border-dashed border-rule-2 bg-wash"}`}>
      <Show when={props.run} fallback={<span class="t-text text-ink-3">{props.hidden ? t("queue.slot.hidden") : props.full ? t(`queue.slot.full.${props.full}`) : t("queue.slot.free")}</span>}>
        {(run) => (<>
          <A href={`/w/${run().workspaceSlug}/tasks/${run().rootId}?link=${run().taskId}`} class="page-start truncate t-text font-medium text-ink hover:underline" dir="auto">{goalNameOf(run())}</A>
          <span class="t-meta text-ink-3">{run().title !== run().goalTitle ? <><bdi>{titleOf(run())}</bdi> · </> : ""}{run().agent} · {run().workspaceName} · {run().startedAt ? duration(now() - (run().startedAt as number)) : "…"} · <Show when={run().tokens > 0}>{tn("queue.run.used", run().tokens, { n: count(run().tokens) })} · </Show>{money(run().microUsd)}</span>
        </>)}
      </Show>
    </li>
  );
}

function Lane(props: { runner: QueueRunner }): JSX.Element {
  const r = (): QueueRunner => props.runner;
  const shown = (): number => r().occupied.length + r().hiddenOccupied;
  const free = (): number => Math.max(0, r().slots - shown());
  return (
    <li class="rounded-card border border-rule bg-sheet p-4">
      <div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Icon name={r().online ? "lucide-server" : "lucide-server-off"} class={r().online ? "size-4 text-accent-text" : "size-4 text-ink-3"} />
        <h3 class="t-head text-ink">{r().name}</h3>
        <DomainBadges domains={r().domains} />
        <span class="t-meta text-ink-3">{r().online ? t("queue.runner.online") : t("queue.runner.offline")} · {tn("queue.runner.slots", r().slots, { used: shown() })}</span>
        <Show when={r().engines.length > 0}><span class="ms-auto t-meta text-ink-3" dir="ltr">{r().engines.join(", ")} · {r().capabilities.filter((name) => !name.startsWith(HOST_CAPABILITY)).join(", ")}</span></Show>
      </div>
      <Show when={r().online && r().resources}>{(resources) => <Capacity class="mb-3" runner={r().name} resources={resources()} />}</Show>
      <ul class="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        <For each={r().occupied}>{(run) => <Slot run={run} />}</For>
        <For each={Array.from({ length: r().hiddenOccupied })}>{() => <Slot hidden />}</For>
        <For each={Array.from({ length: free() })}>{() => <Slot full={r().online ? noRoom(r().resources) : undefined} />}</For>
      </ul>
    </li>
  );
}

/** The runners and their slots, closed until a person asks: the line that opens them says how many are online and busy. */
function Runners(props: { queue: Queue }): JSX.Element {
  const online = (): number => props.queue.runners.filter((runner) => runner.online).length;
  const slots = (): number => props.queue.runners.filter((runner) => runner.online).reduce((sum, runner) => sum + runner.slots, 0);
  const busy = (): number => props.queue.runners.reduce((sum, runner) => sum + runner.occupied.length + runner.hiddenOccupied, 0);
  return (
    <Show when={props.queue.runners.length > 0} fallback={<p class="flex items-center gap-2 t-text text-ink-2"><Icon name="lucide-server-off" class="size-4 text-ink-3" />{t("queue.runner.none")}</p>}>
      <Disclosure id="runners" class="rounded-card border border-rule bg-sheet px-3 py-1.5" summary={<span class="flex min-w-0 flex-wrap items-center gap-x-2"><span class="text-ink">{t("queue.runners")}</span><span class="font-normal text-ink-3">{tn("queue.runners.summary", online(), { busy: busy(), slots: slots() })}</span></span>}>
        <ul class="flex flex-col gap-3 pb-2"><Keyed each={props.queue.runners} by={(runner) => runner.id}>{(runner) => <Lane runner={runner()} />}</Keyed></ul>
        <Show when={props.queue.admin}>
          <p class="pb-1 t-meta text-ink-3">{t("queue.runner.how")}</p>
          {/* A command reads left to right in any language. */}
          <p class="pb-2"><code class="t-code code-ltr break-words text-ink-2" dir="ltr">pnpm brain runner --governor {location.origin} --token-file &lt;file&gt;</code></p>
        </Show>
      </Disclosure>
    </Show>
  );
}

/** One waiting task: its place, what it is, why it is not running, and what a member may do about it. */
function Row(props: { item: QueueItem; shared: boolean }): JSX.Element {
  const now = useNow(10_000);
  const steer = useAction(async (change: { priority?: Priority; paused?: boolean; wake?: true }) => {
    await command("task.steer", { workspaceId: props.item.workspaceId, taskId: props.item.taskId, ...change });
    done(t(change.wake ? "toast.woken" : change.paused === undefined ? "toast.priority" : change.paused ? "toast.paused" : "toast.resumed"));
  });
  const stop = useAction(async () => { await command("task.stop", { workspaceId: props.item.workspaceId, taskId: props.item.taskId }); done(t("toast.stopped")); });
  const item = (): QueueItem => props.item;
  return (
    <li class="relative grid grid-cols-[2.25rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-(--pad) py-3 transition-colors hover:bg-wash lg:grid-cols-[2.25rem_minmax(0,1fr)_auto]" data-flip={item().taskId} data-testid="queue-row">
      <span class="flex size-8 items-center justify-center rounded-full bg-wash t-text font-semibold text-ink tabular" title={item().rank === null ? undefined : t("queue.rank", { n: item().rank as number })}>{item().rank ?? <Icon name={item().wait.kind === "external" ? "lucide-moon" : "lucide-pause"} />}</span>
      <div class="min-w-0">
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {/* The whole row opens the task; its controls lie above the link. */}
          <A href={`/w/${item().workspaceSlug}/tasks/${item().rootId}?link=${item().taskId}`} class="page-start truncate t-text font-medium text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent" dir="auto">{goalNameOf(item())}</A>
          <Badge theme="gray" size="sm" label={t(`queue.kind.${item().verify ? "verify" : item().kind}`)} />
          <Show when={item().priority !== "normal"}><Badge theme={item().priority === "high" ? "blue" : "gray"} size="sm" label={t(`queue.priority.${item().priority}`)} /></Show>
          <Show when={item().paused}><Badge theme="gray" size="sm" prefix={<Icon name="lucide-pause" class="size-3" />} label={t("state.paused")} /></Show>
        </div>
        <p class="t-meta text-ink-3"><Show when={props.shared}>{item().workspaceName} · </Show><Show when={item().title !== item().goalTitle}><bdi>{titleOf(item())}</bdi> · </Show>{item().agent ? `${item().agent} · ` : ""}{t("queue.since", { age: duration(now() - item().since) })}</p>
        <p class="mt-1 t-text text-ink-2" data-testid="queue-wait">{waitText(item().wait)}<Show when={item().startsAt}> {t("queue.starts", { time: dateTime(item().startsAt as number) })}</Show></p>
        <Failure error={steer.error() ?? stop.error()} class="relative z-10 mt-2" />
      </div>
      <Show when={item().canSteer}>
        <div class="relative z-10 col-start-2 flex flex-wrap items-center gap-2 lg:col-start-3 lg:row-start-1 lg:justify-end">
          <label class="flex items-center gap-1.5 t-meta text-ink-3">
            <span class="sr-only sm:not-sr-only">{t("queue.priority")}</span>
            <select class="h-8 rounded-control border border-rule-2 bg-sheet py-1 pe-8 ps-2 t-text text-ink rtl:bg-[position:left_0.5rem_center]" value={item().priority} aria-label={t("queue.priority")} disabled={offline()} onChange={(event) => void steer.run({ priority: event.currentTarget.value as Priority })}>
              <For each={PRIORITIES}>{(priority) => <option value={priority} selected={item().priority === priority}>{t(`queue.priority.${priority}`)}</option>}</For>
            </select>
          </label>
          <Show when={item().wait.kind === "external"}><Button variant="outline" size="sm" iconLeft="lucide-alarm-clock" loading={steer.busy()} disabled={offline()} title={t("queue.wake.help")} onClick={() => void steer.run({ wake: true })}>{t("queue.wake")}</Button></Show>
          <Show when={item().priority !== "high" && item().rank !== null}><Button variant="outline" size="sm" iconLeft="lucide-chevrons-up" loading={steer.busy()} disabled={offline()} onClick={() => void steer.run({ priority: "high" })}>{t("queue.runNext")}</Button></Show>
          <Button variant="outline" size="sm" iconLeft={item().paused ? "lucide-play" : "lucide-pause"} loading={steer.busy()} disabled={offline()} onClick={() => void steer.run({ paused: !item().paused })}>{item().paused ? t("queue.resume") : t("queue.pause")}</Button>
          <ConfirmButton size="sm" label={t("queue.stop")} confirm={t("queue.stop.confirm")} busy={stop.busy()} icon="lucide-square" onConfirm={() => void stop.run()} />
        </div>
      </Show>
    </li>
  );
}

/** A paused queue is grey with a pause mark: it is a choice someone made, and says how to undo it. */
function Paused(props: { queue: Queue }): JSX.Element {
  const session = useSession();
  const resume = useAction((id: string) => setPaused(id, false));
  return (
    <For each={props.queue.paused}>
      {(workspace) => (
        <div class="flex flex-wrap items-center gap-3 rounded-card border border-dashed border-rule-2 bg-wash px-4 py-3" role="status" data-testid="queue-paused">
          <Icon name="lucide-circle-pause" class="size-5 text-ink-2" />
          <p class="min-w-0 flex-1 t-text text-ink">{t("queue.paused", { name: workspace.name })}</p>
          <Show when={session.workspaces().find((entry) => entry.id === workspace.id)?.role === "admin"}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-play" loading={resume.busy()} disabled={offline()} onClick={() => void resume.run(workspace.id)}>{t("queue.resumeWorkspace")}</Button></Show>
          <Failure error={resume.error()} class="w-full" />
        </div>
      )}
    </For>
  );
}

/** The queue: what waits in the order it will start and why it is not running yet, with the runners and their slots a click away. */
export function QueueTab(props: { scope: WorkScope; queue: Loaded<Queue> }): JSX.Element {
  const [list, setList] = createSignal<HTMLElement>();
  const wanted = (item: { goalTitle: string; title: string; workspaceName: string; agent?: string | null }): boolean => matches(props.scope.search(), item.goalTitle, item.title, item.workspaceName, item.agent);
  const waiting = (): QueueItem[] => props.queue.data()?.waiting.filter(wanted) ?? [];
  flip(list, () => waiting().map((item) => item.taskId));
  return (
    <Ready shape="table" data={props.queue.data()} error={props.queue.error()} retry={props.queue.refetch}>
      {(data) => (
        <div class="flex flex-col gap-5">
          <Paused queue={data()} />
          <section aria-labelledby="queue-waiting" class="flex flex-col gap-2">
            <h2 id="queue-waiting" class="t-head text-ink">{t("queue.waiting")}</h2>
            <Show when={waiting().length > 0} fallback={<Show when={props.scope.search()} fallback={<Empty bordered icon="lucide-check-check" title={t("queue.waiting.none")} description={t("queue.waiting.none.text")} />}><NoMatch title={t("queue.waiting.noMatch")} onClear={props.scope.clear} /></Show>}>
              <ol ref={setList} class="relative divide-y divide-rule rounded-card border border-rule bg-sheet" aria-label={t("queue.waiting")}>
                <Keyed each={waiting()} by={(item) => item.taskId}>{(item) => <Row item={item()} shared={props.scope.workspace() === undefined} />}</Keyed>
              </ol>
            </Show>
            <Show when={data().later > 0}><p class="t-meta text-ink-3">{tn("queue.later", data().later)}</p></Show>
            <Show when={data().hidden > 0}><p class="t-meta text-ink-3">{tn("queue.hidden", data().hidden)}</p></Show>
          </section>
          <Show when={data().blocked.filter(wanted).length > 0}>
            <section aria-labelledby="queue-blocked" class="flex flex-col gap-2">
              <h2 id="queue-blocked" class="t-head text-ink">{t("queue.blocked")}</h2>
              <ul class="divide-y divide-rule rounded-card border border-rule bg-sheet">
                <Keyed each={data().blocked.filter(wanted)} by={(item) => item.taskId}>{(item) => <li><A href={`/w/${item().workspaceSlug}/tasks/${item().rootId}?link=${item().taskId}`} class="block px-(--pad) py-3 hover:bg-wash"><span class="page-start block t-text font-medium text-ink" dir="auto">{goalNameOf(item())}</span><span class="block t-meta text-ink-3">{props.scope.workspace() === undefined ? `${item().workspaceName} · ` : ""}<bdi>{titleOf(item())}</bdi> · {waitText(item().wait)}</span></A></li>}</Keyed>
              </ul>
            </section>
          </Show>
          <Runners queue={data()} />
        </div>
      )}
    </Ready>
  );
}
