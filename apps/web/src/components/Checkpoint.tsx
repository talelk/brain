import { createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button, Textarea, TextInput } from "@talelk/newui-atoms";
import type { GoalLimitName, Role, Task, TaskNeed } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { t, tn } from "../i18n";
import { useSession } from "../data/session";
import { amount, span } from "../lib/amounts";
import { costOf, dateTime, duration } from "../lib/format";
import { activeMs } from "../lib/progress";
import { said } from "../lib/said";
import { ProgressNote } from "./Progress";
import { limitPlace } from "../lib/queue";
import { Failure } from "./ui/states";
import { done } from "./ui/toast";

type Point = Extract<TaskNeed, { kind: "checkpoint" }>;
/** What a raise adds to each limit of a goal, in the units a person types. */
const RAISES: Record<GoalLimitName, { readonly field: "spendUsd" | "tokens" | "activeMinutes" | "elapsedHours"; readonly step: string }> = {
  "goal.spend_usd": { field: "spendUsd", step: "any" }, "goal.tokens": { field: "tokens", step: "1" }, "goal.active_time": { field: "activeMinutes", step: "1" }, "goal.elapsed_time": { field: "elapsedHours", step: "1" },
};

/** How far a goal has come, counted from its record in the page's language: what it cost, where it stands and the latest note on it. */
function SoFar(props: { workspaceId: string; goalId: string }): JSX.Element {
  const goal = useQuery("task.get", () => ({ workspaceId: props.workspaceId, taskId: props.goalId, view: "summary" }));
  return (
    <Show when={goal.data()} fallback={<Show when={goal.error()}><Failure error={goal.error()} retry={goal.refetch} /></Show>}>
      {(read) => (
        <div class="flex flex-col gap-2" data-testid="checkpoint-so-far">
          <p class="t-text text-ink">{t("need.checkpoint.total", { cost: costOf({ microUsd: read().usage.microUsd, unpriced: read().unpriced, tokens: read().usage.inputTokens + read().usage.outputTokens }), time: duration(activeMs(read(), Date.now())) })}</p>
          <ProgressNote task={read()} inside />
          <Show when={read().notes.at(-1)}>{(note) => <p class="line-clamp-4 whitespace-pre-wrap break-words rounded-card bg-paper px-4 py-3 t-text text-ink" dir="auto"><span class="font-semibold text-ink-2"><bdi>{note().author}</bdi></span> {said(note().text)}</p>}</Show>
        </div>
      )}
    </Show>
  );
}

/** A goal that paused for a person: at its schedule, at a used-up limit, or because its work stopped moving. */
export function Checkpoint(props: { workspaceId: string; role: Role; task: Task; need: Point }): JSX.Element {
  const session = useSession();
  const slug = (): string => session.workspaces().find((workspace) => workspace.id === props.workspaceId)?.slug ?? "";
  const [goal, setGoal] = createSignal("");
  const [raises, setRaises] = createSignal<Readonly<Record<string, string>>>({});
  /** The limits that can be added to, the used-up one first; none for a cap on sub-tasks, which is raised in brain.toml. */
  const limits = (): GoalLimitName[] => {
    const used = props.need.reason === "budget" ? props.need.limit : undefined;
    if (!used || !(used in RAISES)) return [];
    return [used as GoalLimitName, ...(props.task.budget?.limits ?? []).map((limit) => limit.name).filter((name) => name !== used)];
  };
  /** The goal found no room for a file: an admin adds storage. */
  const full = (): boolean => props.need.reason === "budget" && props.need.limit === "storage";
  const capped = (): boolean => props.need.reason === "budget" && limits().length === 0 && !full();
  const [storage, setStorage] = createSignal("");
  const raise = (): Record<string, number> => {
    if (full()) return Number(storage()) > 0 ? { storageMb: Math.ceil(Number(storage())) } : {};
    return Object.fromEntries(limits().flatMap((name) => { const value = Number(raises()[name] ?? ""); return value > 0 ? [[RAISES[name].field, value]] : []; }));
  };
  const proceed = useAction(async (changed: boolean) => { await command("task.checkpoint", { workspaceId: props.workspaceId, taskId: props.task.id, ...(changed ? { goal: goal() } : {}), ...(Object.keys(raise()).length > 0 ? { raise: raise() } : {}) }); done(t("toast.continued")); });
  const stop = useAction(async () => { await command("task.stop", { workspaceId: props.workspaceId, taskId: props.task.rootId }); done(t("toast.stopped")); });
  const admin = (): boolean => props.role === "admin";
  /** The used-up limit must be added to before the goal can go on. */
  const short = (): boolean => (full() ? !(Number(storage()) > 0) : limits().length > 0 && !(Number(raises()[limits()[0] as string] ?? "") > 0));
  /** A stall of the goal as a whole says how many tokens went by with nothing new. */
  const stagnant = (): boolean => props.need.reason === "stalled" && props.need.used !== undefined;
  return (
    <form class="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void proceed.run(goal().trim() !== ""); }}>
      <Switch>
        <Match when={props.need.reason === "scheduled"}><p class="t-text text-ink-2">{t("need.checkpoint.text", { until: dateTime(props.need.until ?? 0) })}</p></Match>
        <Match when={stagnant()}><p class="t-text text-ink-2">{t("need.checkpoint.stagnant.text", { used: amount("", props.need.used ?? 0), value: amount("", props.need.value ?? 0) })}</p></Match>
        <Match when={props.need.reason === "stalled"}><p class="t-text text-ink-2">{t("need.checkpoint.stalled.text")}</p></Match>
        <Match when={full()}><p class="t-text text-ink-2">{t("need.checkpoint.storage.text", { used: amount("storage", props.need.used ?? 0), value: amount("storage", props.need.value ?? 0) })}</p></Match>
        <Match when={capped()}>
          <p class="t-text text-ink-2">{t("need.checkpoint.caps.text", { limit: t(`limit.${props.need.limit ?? "goal.max_subtasks"}`), used: amount(props.need.limit ?? "", props.need.used ?? 0), value: amount(props.need.limit ?? "", props.need.value ?? 0) })} <A class="link" href={limitPlace(slug(), props.need.limit ?? "", undefined)}>{t("need.checkpoint.caps.open")}</A></p>
        </Match>
        <Match when={props.need.reason === "budget"}>
          <p class="t-text text-ink-2">{t("need.checkpoint.budget.text", { limit: t(`goal.limit.${limits()[0] as GoalLimitName}`), used: amount(props.need.limit ?? "", props.need.used ?? 0), value: amount(props.need.limit ?? "", props.need.value ?? 0) })}</p>
        </Match>
      </Switch>
      {/* A scheduled pause shows how far the goal has come; the others say all they know above. */}
      <Show when={props.need.since}>{(since) => <p class="t-text text-ink" data-testid="checkpoint-since">{tn("need.checkpoint.since", since().runs, { when: dateTime(since().at), time: span(since().ms) })}</p>}</Show>
      <Show when={props.need.reason === "scheduled"}><SoFar workspaceId={props.workspaceId} goalId={props.task.rootId} /></Show>
      <Show when={limits().length > 0}>
        <fieldset class="rounded-card bg-paper px-4 py-3">
          <legend class="sr-only">{t("need.checkpoint.raise.title")}</legend>
          <p class="mb-2 t-text font-semibold text-ink-2" aria-hidden="true">{t("need.checkpoint.raise.title")}</p>
          <div class="grid gap-3 sm:grid-cols-2">
            <For each={limits()}>
              {(name) => (
                <TextInput size="md" type="number" min={0} step={RAISES[name].step} label={t(`need.checkpoint.raise.${RAISES[name].field}`)} disabled={name === "goal.spend_usd" && !admin()}
                  description={name === "goal.spend_usd" && !admin() ? t("need.checkpoint.raise.admin") : undefined} value={raises()[name] ?? ""} onInput={(event) => { const value = event.currentTarget.value; setRaises((all) => ({ ...all, [name]: value })); }} />
              )}
            </For>
          </div>
        </fieldset>
      </Show>
      <Show when={full()}>
        <div class="max-w-xs"><TextInput size="md" type="number" min={1} step={1} label={t("need.checkpoint.raise.storageMb")} disabled={!admin()} description={admin() ? undefined : t("need.checkpoint.raise.storage.admin")} value={storage()} onInput={(event) => setStorage(event.currentTarget.value)} /></div>
      </Show>
      <Textarea size="md" aria-label={t("need.checkpoint.goal")} placeholder={t("need.checkpoint.goal")} rows={3} value={goal()} onInput={(event) => setGoal(event.currentTarget.value)} />
      <Failure error={proceed.error() ?? stop.error()} />
      <div class="flex flex-wrap gap-2">
        <Button type="submit" variant="solid" theme="blue" size="md" loading={proceed.busy()} disabled={offline() || short()}>{t(limits().length > 0 || full() ? "need.checkpoint.raise.go" : goal().trim() !== "" ? "need.checkpoint.change" : "need.checkpoint.continue")}</Button>
        <Button variant="outline" size="md" loading={stop.busy()} disabled={offline()} onClick={() => void stop.run()}>{t("need.checkpoint.stop")}</Button>
      </div>
    </form>
  );
}
