import { createSignal, For, Show, type JSX } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import { DURATION, durationMs, LIMIT_DEFAULTS, MAX_ATTEMPTS, MAX_REPLY_TOKENS, MAX_SLICES, MEGABYTE, REPEAT_STOP } from "@brain/contracts/limits";
import { profileOfNative, type Sized } from "@brain/contracts/resources";
import type { AgentFile, LimitName, OverviewWorkspace, Snapshot, SnapshotManifest, Task } from "@brain/contracts";
import { command, query, useAction, useQuery } from "../data/api";
import { usePlace, useSession } from "../data/session";
import { t, tKey, tn } from "../i18n";
import { agentToml, brainOf, brainToml, paths } from "../lib/files";
import { exactMoney, money, titleOf } from "../lib/format";
import { amount, memory, span } from "../lib/amounts";
import { limitPlace, waitText } from "../lib/queue";
import { Failure } from "./ui/states";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";
import { offline } from "../data/live";

type BrainField = "daily_spend_usd" | "running_tasks" | "per_day" | "learning_per_day" | "goal_spend_usd" | "goal_tokens" | "goal_active_time" | "goal_elapsed_time" | "max_subtasks" | "max_depth" | "goal_storage_mb" | "stagnation_tokens" | "archive_after_days";
type Where = { kind: "brain"; field: BrainField } | { kind: "agent"; field: "turns" | "tokens" | "spend_usd" | "memory_mb" };
/** The limits written as a time (`90m`, `4h`, `7d`); every other one is a number. */
const timed = (row: Row): boolean => row.where?.field.endsWith("_time") === true;
const priced = (row: Row): boolean => row.where?.field.endsWith("spend_usd") === true;
interface Row {
  readonly id: string;
  readonly label: string;
  /** The label of the field that changes it, where it names a unit the value alone does not. */
  readonly field?: string;
  /** What a person may change, 0 meaning no cap; absent for a limit that is not edited here. */
  readonly value?: number | string;
  readonly shown: string;
  readonly used?: string;
  /** Where the value comes from, in words. */
  readonly from: string;
  /** A person or a pack set it: it is not Brain's default. */
  readonly changed?: boolean;
  readonly where?: Where;
}
const count = (value: number): string => (value === 0 ? t("limits.noCap") : value.toLocaleString());
/** The size an agent's sandbox follows when it says no memory of its own, in words. */
const sizeName = (agent: Sized): string => t("agent.resources.auto", { size: t(`agent.resources.size.${agent.resources?.profile ?? profileOfNative(agent.native)}`) });
/** An agent's resources with `memoryMb` of its own, which takes the place of a named size; 0 takes the memory away. */
function withMemory(resources: AgentFile["resources"], memoryMb: number): AgentFile["resources"] {
  const cpus = resources?.cpus === undefined ? {} : { cpus: resources.cpus };
  if (memoryMb > 0) return { ...cpus, memory_mb: memoryMb };
  return resources?.profile ? { profile: resources.profile } : resources?.cpus === undefined ? undefined : cpus;
}

/** The limits that apply to the workspace, or to one agent: each with its value, what is used, where it comes from, and a way to change it. `?limit=` opens one for change. */
export function LimitsPanel(props: { snapshot: Snapshot; agent?: string; readOnly: boolean }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const [search] = useSearchParams<{ limit?: string }>();
  const queue = useQuery("queue", () => (props.agent === undefined ? { view: "counts" as const } : undefined));
  const [editing, setEditing] = createSignal<string | undefined>(search.limit);
  const [draft, setDraft] = createSignal<string>();
  const mine = (): OverviewWorkspace | undefined => session.overview.data()?.workspaces.find((workspace) => workspace.id === place.id());
  const brainFrom = (value: number | string, standard: number | string): { from: string; changed: boolean } => ({ from: value === standard ? t("limits.in.default") : t("limits.in.workspace"), changed: value !== standard });
  /** What a whole goal may use, and how many sub-tasks it may have. */
  const goalRows = (limits: SnapshotManifest["limits"]): Row[] => {
    const row = (field: Extract<BrainField, `goal_${string}` | `max_${string}`>, id: LimitName, shown: (value: never) => string): Row => {
      // A snapshot made before these limits existed has none.
      const value = (limits as Partial<SnapshotManifest["limits"]>)[field] ?? LIMIT_DEFAULTS[field];
      return { id, label: t(`limit.${id}`), value, shown: shown(value as never), ...brainFrom(value, LIMIT_DEFAULTS[field]), where: { kind: "brain", field } };
    };
    const counted = (id: LimitName) => (value: number): string => (value === 0 ? t("limits.noCap") : amount(id, value));
    const time = (value: string): string => (value === "0" ? t("limits.noCap") : span(durationMs(value)));
    return [
      row("goal_spend_usd", "goal.spend_usd", counted("goal.spend_usd")), row("goal_tokens", "goal.tokens", counted("goal.tokens")), row("goal_active_time", "goal.active_time", time), row("goal_elapsed_time", "goal.elapsed_time", time),
      row("max_subtasks", "goal.max_subtasks", count), row("max_depth", "goal.max_depth", count),
    ];
  };
  /** What holds an idle, a circling or a large goal: 0 turns each off. */
  const holdRows = (limits: SnapshotManifest["limits"]): Row[] => {
    const row = (field: "goal_storage_mb" | "stagnation_tokens" | "archive_after_days", id: string, label: string, shown: (value: number) => string, unit?: string): Row => {
      const value = (limits as Partial<SnapshotManifest["limits"]>)[field] ?? LIMIT_DEFAULTS[field];
      return { id, label, ...(unit ? { field: unit } : {}), value, shown: value === 0 ? t("limits.off") : shown(value), ...brainFrom(value, LIMIT_DEFAULTS[field]), where: { kind: "brain", field } };
    };
    return [
      row("goal_storage_mb", "storage", t("limit.storage"), (value) => amount("storage", value * MEGABYTE), t("limit.storage.mb")),
      row("stagnation_tokens", "stagnation", t("limit.stagnation"), (value) => value.toLocaleString()),
      row("archive_after_days", "archive", t("limit.archive"), (value) => tn("time.days", value), t("limit.archive.days")),
      { id: "repeats", label: t("limit.repeats"), shown: String(REPEAT_STOP), from: t("limits.in.fixed") },
    ];
  };
  const rows = (): Row[] => {
    const { limits, healing } = props.snapshot;
    const { learning } = brainOf(props.snapshot);
    if (props.agent !== undefined) {
      const agent = props.snapshot.agents[props.agent];
      if (!agent) return [];
      const from = (value: number, standard: number): { from: string; changed: boolean } => ({ from: value === standard ? t("limits.in.default") : agent.source === "workspace" ? t("limits.in.agent") : t("limits.in.pack", { pack: agent.source }), changed: value !== standard });
      return [
        { id: "agent.turns", label: t("limit.agent.turns"), value: agent.limits.turns, shown: count(agent.limits.turns), ...from(agent.limits.turns, LIMIT_DEFAULTS.turns), where: { kind: "agent", field: "turns" } },
        { id: "agent.tokens", label: t("limit.agent.tokens"), value: agent.limits.tokens, shown: count(agent.limits.tokens), ...from(agent.limits.tokens, LIMIT_DEFAULTS.tokens), where: { kind: "agent", field: "tokens" } },
        { id: "agent.spend_usd", label: t("limit.agent.spend_usd"), value: agent.limits.spend_usd, shown: agent.limits.spend_usd === 0 ? t("limits.noCap") : exactMoney(agent.limits.spend_usd * 1_000_000), ...from(agent.limits.spend_usd, LIMIT_DEFAULTS.spend_usd), where: { kind: "agent", field: "spend_usd" } },
        // 0 follows the agent's size; a number is its own, which takes the place of a named size.
        { id: "agent.memory_mb", label: t("limit.agent.memory_mb"), field: t("limit.agent.memory_mb.field", { size: t(`agent.resources.size.${agent.resources?.profile ?? profileOfNative(agent.native)}`) }), value: agent.resources?.memory_mb ?? 0, shown: agent.resources?.memory_mb ? memory(agent.resources.memory_mb) : sizeName(agent), ...(agent.resources?.memory_mb ? { from: agent.source === "workspace" ? t("limits.in.agent") : t("limits.in.pack", { pack: agent.source }), changed: true } : { from: t("limits.in.default"), changed: false }), where: { kind: "agent", field: "memory_mb" } },
        { id: "reply", label: t("limit.reply"), shown: t("queue.run.tokens", { n: MAX_REPLY_TOKENS.toLocaleString() }), from: t("limits.in.fixed") },
      ];
    }
    const slots = (queue.data()?.runners ?? []).filter((runner) => runner.online);
    const total = slots.reduce((sum, runner) => sum + runner.slots, 0);
    const used = slots.reduce((sum, runner) => sum + (runner.slots - runner.freeSlots), 0);
    return [
      { id: "workspace.daily_spend_usd", label: t("limit.workspace.daily_spend_usd"), value: limits.daily_spend_usd, shown: limits.daily_spend_usd === 0 ? t("limits.noCap") : exactMoney(limits.daily_spend_usd * 1_000_000), used: t("limit.used.today", { spent: money(mine()?.spend.todayMicroUsd ?? 0) }), ...brainFrom(limits.daily_spend_usd, LIMIT_DEFAULTS.daily_spend_usd), where: { kind: "brain", field: "daily_spend_usd" } },
      { id: "workspace.running_tasks", label: t("limit.workspace.running_tasks"), value: limits.running_tasks, shown: count(limits.running_tasks), used: String(mine()?.attemptsRunning ?? 0), ...brainFrom(limits.running_tasks, LIMIT_DEFAULTS.running_tasks), where: { kind: "brain", field: "running_tasks" } },
      ...goalRows(limits),
      ...holdRows(limits),
      { id: "healing", label: t("limit.healing"), value: healing.per_day, shown: count(healing.per_day), ...brainFrom(healing.per_day, LIMIT_DEFAULTS.healing_per_day), where: { kind: "brain", field: "per_day" } },
      { id: "learning", label: t("limit.learning"), value: learning.per_day, shown: count(learning.per_day), ...brainFrom(learning.per_day, LIMIT_DEFAULTS.learning_per_day), where: { kind: "brain", field: "learning_per_day" } },
      { id: "slots", label: t("limit.slots"), shown: String(total), ...(total > 0 ? { used: t("limit.used.slots", { used, total }) } : {}), from: t("limits.in.runner") },
      { id: "step.max_rounds", label: t("limit.step.max_rounds"), shown: String(LIMIT_DEFAULTS.max_rounds), from: t("limits.in.play") },
      { id: "attempts", label: t("limit.attempts"), shown: String(MAX_ATTEMPTS), from: t("limits.in.fixed") },
      { id: "timeout", label: t("limit.timeout"), shown: span(3_600_000), from: t("limits.in.runner") },
      { id: "slices", label: t("limit.slices"), shown: String(MAX_SLICES), from: t("limits.in.fixed") },
      { id: "sandbox", label: t("limit.sandbox"), shown: t("limit.sandbox.value"), from: t("limits.in.runner") },
      { id: "upload", label: t("limit.upload"), shown: t("limit.upload.value"), from: t("limits.in.fixed") },
    ];
  };
  const save = useAction(async (row: Row) => {
    const text = String(draft() ?? row.value).trim();
    const value = timed(row) ? 0 : Number(text);
    if (!row.where || Number.isNaN(value) || value < 0 || (timed(row) && !DURATION.test(text))) return;
    if (row.where.kind === "brain") {
      const brain = brainOf(props.snapshot);
      const written = timed(row) ? text : priced(row) ? value : Math.round(value);
      const next = row.where.field === "per_day" ? { ...brain, healing: { ...brain.healing, per_day: Math.round(value) } }
        : row.where.field === "learning_per_day" ? { ...brain, learning: { ...brain.learning, per_day: Math.round(value) } }
          : { ...brain, limits: { ...brain.limits, [row.where.field]: written } };
      await command("file.write", { workspaceId: place.id(), files: [{ path: paths.brain, content: brainToml(next) }], message: `Change ${row.label}` });
    } else {
      const name = props.agent as string;
      const { source: _source, prompt: _prompt, ...file } = props.snapshot.agents[name] as AgentFile & { source: string; prompt: unknown };
      const prompt = await query("file.read", { workspaceId: place.id(), path: paths.prompt(name) });
      const changed = row.where.field === "memory_mb" ? { ...file, resources: withMemory(file.resources, Math.round(value)) }
        : { ...file, limits: { ...file.limits, [row.where.field]: row.where.field === "spend_usd" ? value : Math.round(value) } };
      await command("file.write", { workspaceId: place.id(), files: [{ path: paths.agent(name), content: agentToml(changed) }, { path: paths.prompt(name), content: prompt.content }], message: `Change ${row.label} of ${name}` });
    }
    done(t("workspace.saved"));
    setEditing(undefined);
  });
  const set = (): number => rows().filter((row) => row.changed).length;
  return (
    <Disclosure id="limits" open={search.limit !== undefined} class="mt-6 rounded-card border border-rule bg-sheet px-3 py-1.5" summary={<span class="text-ink">{set() === 0 ? t("limits.summary.default") : tn("limits.summary.set", set())}</span>}>
      <section aria-label={t("limits.title")} id="limits">
        <p class="max-w-[62ch] t-text text-ink-2">{t("limits.text")}</p>
        <ul class="mt-2 divide-y divide-rule">
          <For each={rows()}>
            {(row) => (
              <li class={`py-2.5 ${editing() === row.id ? "-mx-2 rounded-control bg-wash px-2" : ""}`} data-limit={row.id}>
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <div class="min-w-0 flex-1 basis-48">
                    <p class="t-text font-medium text-ink">{row.label}</p>
                    <p class="t-meta text-ink-3"><span dir="auto">{row.from}</span><Show when={row.used}> · {t("limits.col.used")}: {row.used}</Show></p>
                  </div>
                  <Show when={editing() !== row.id}><p class="t-text tabular text-ink" dir="auto">{row.shown}</p></Show>
                  <Show when={row.where && !props.readOnly && editing() !== row.id}><Button variant="outline" size="sm" aria-label={t("limits.change.one", { limit: row.label })} onClick={() => { setDraft(undefined); setEditing(row.id); }}>{t("limits.change")}</Button></Show>
                  <Show when={row.id === "slots"}><A href={place.to("/work/queue")} class="link t-text">{t("work.tab.queue")}</A></Show>
                </div>
                <Show when={editing() === row.id}>
                  <form class="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void save.run(row); }}>
                    <div class="min-w-0 flex-1 basis-48 sm:max-w-64"><TextInput size="md" type={timed(row) ? "text" : "number"} min={0} step={priced(row) ? "any" : 1} pattern={timed(row) ? "0|[1-9]\\d{0,4}[mhd]" : undefined} aria-describedby={timed(row) ? "limit-duration-help" : undefined} label={row.field ?? row.label} value={draft() ?? String(row.value ?? 0)} onInput={(event) => setDraft(event.currentTarget.value)} autofocus /></div>
                    <Button type="submit" variant="solid" theme="blue" size="md" loading={save.busy()} disabled={offline()}>{t("limits.save")}</Button>
                    <Button variant="ghost" size="md" onClick={() => setEditing(undefined)}>{t("limits.cancel")}</Button>
                    <Show when={timed(row)}><p id="limit-duration-help" class="basis-full t-meta text-ink-3">{t("limits.duration.help")}</p></Show>
                  </form>
                </Show>
              </li>
            )}
          </For>
        </ul>
        <Failure error={save.error()} class="mt-3" />
      </section>
    </Disclosure>
  );
}

/** A limit's amount where a stop names it: money, time and tokens in their units. */
const hitAmount = (name: string, value: number): string => (name.startsWith("goal.") || name === "storage" || name === "agent.memory_mb" ? amount(name, value) : name.endsWith("spend_usd") ? exactMoney(value * 1_000_000) : value.toLocaleString());
/** What stopped a task or holds it back: the limit, its value, what was used, where it is set, and a button to the form that holds it. Nothing when no limit did. */
export function LimitNotice(props: { task: Task }): JSX.Element {
  const place = usePlace();
  const hit = (): { name: string; value: number; used: number | null; agent?: string | undefined } | undefined => {
    // A goal answers for its sub-tasks: the last limit that stopped an attempt anywhere under it, while it is failed or waits for a person because a sub-task failed.
    const broken = props.task.state === "failed" || props.task.needs?.kind === "failed-subtask";
    // The limit of an agent or of the slices is kept on the last attempt of the work it ended, whatever that attempt's own end was.
    // A goal's own limits, storage included, hold work back and are answered at their checkpoint.
    const failed = broken ? props.task.attempts.findLast((attempt) => attempt.failure?.limit !== undefined && !attempt.failure.limit.name.startsWith("goal.") && attempt.failure.limit.name !== "storage")?.failure?.limit : undefined;
    if (failed) return failed;
    const need = props.task.needs;
    return need?.kind === "check" && props.task.round >= props.task.settings.maxRounds ? { name: "step.max_rounds", value: props.task.settings.maxRounds, used: props.task.round } : undefined;
  };
  const shown = (value: number | null, name: string): string => (value === null ? t("limit.hit.unknown") : hitAmount(name, value));
  const where = (h: { name: string; agent?: string | undefined }): string =>
    h.name.startsWith("agent.") ? t("limits.from.agent", { name: h.agent ?? "" }) : h.name === "step.max_rounds" ? `plays/${props.task.play ?? ""}.toml` : h.name === "attempts" || h.name === "slices" ? t("limits.from.fixed") : t("limits.from.brain");
  const raise = (h: { name: string; agent?: string | undefined }): string | undefined =>
    h.name === "attempts" || h.name === "slices" ? undefined
    // A step's rounds are changed in its Play, which only an admin edits: the way there opens that step.
    : h.name === "step.max_rounds" ? (props.task.play && place.can("admin") ? place.to(`/knowledge/plays/${props.task.play}?edit=${props.task.stepId ?? ""}`) : undefined)
    : limitPlace(place.summary().slug, h.name, h.agent);
  return (
    <Show when={hit()}>
      {(h) => (
        <div class="rounded-card border border-rule-2 bg-wash px-4 py-3" role="note" data-testid="limit-notice">
          <p class="flex items-center gap-2 t-text font-medium text-ink"><Icon name="lucide-gauge" class="size-4 text-bad" />{t("limit.hit.title")}</p>
          <p class="mt-1 t-text text-ink-2" dir="auto">{h().name === "step.max_rounds"
            ? tn("limit.hit.rounds", h().used ?? 0, { limit: tKey(`limit.${h().name}`, h().name), value: shown(h().value, h().name) })
            : t(h().name === "agent.memory_mb" ? "limit.hit.memory" : "limit.hit.text", { limit: tKey(`limit.${h().name}`, h().name), value: shown(h().value, h().name), used: shown(h().used, h().name), where: where(h()) })}</p>
          <Show when={raise(h())}>{(to) => <Button class="mt-2" variant="solid" theme="blue" size="md" route={to()}>{t("queue.raise")}</Button>}</Show>
        </div>
      )}
    </Show>
  );
}

/**
 * A task that is queued says why it is not running: its place and the reason, with a button to the limit when a limit holds it, and for one
 * that waits for something outside Brain the way to wake it.
 */
export function QueuedNotice(props: { task: Task }): JSX.Element {
  const place = usePlace();
  /** A checkpoint that a used-up limit opened says why its task waits, and holds the way on. */
  const atCheckpoint = (): boolean => props.task.needs?.kind === "checkpoint" && props.task.queued?.wait.kind === "goal-budget";
  const held = (): string | undefined => (props.task.queued?.wait.kind === "goal-budget" ? props.task.subtasks.find((sub) => sub.needs?.kind === "checkpoint")?.id : undefined);
  const outside = (): boolean => props.task.queued?.wait.kind === "external";
  /** What holds it is a model the workspace's settings say. */
  const noModel = (): boolean => { const wait = props.task.queued?.wait; return wait?.kind === "unready" && (wait.problem === "data-class" || wait.problem === "no-model"); };
  const wake = useAction(async (taskId: string) => { await command("task.steer", { workspaceId: place.id(), taskId, wake: true }); done(t("toast.woken")); });
  return (
    <Show when={!atCheckpoint() && props.task.queued}>
      {(queued) => (
        <div class="rounded-card border border-dashed border-rule-2 bg-wash px-4 py-3" role="note" data-testid="queued-notice">
          <p class="flex items-center gap-2 t-text font-medium text-ink"><Show when={outside()}><Icon name="lucide-moon" class="size-4 shrink-0 text-ink-3" /></Show><span class="min-w-0">{queued().taskId !== props.task.id ? <><bdi>{titleOf(queued())}</bdi> · </> : ""}{t(outside() ? "queue.task.outside" : "queue.task.waiting")}{queued().rank !== null ? ` · ${t("queue.rank", { n: queued().rank as number })}` : ""}</span></p>
          <p class="mt-1 break-words t-text text-ink-2">{waitText(queued().wait)}</p>
          <div class="mt-2 flex flex-wrap gap-2">
            <Show when={outside() && place.can("member")}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-alarm-clock" loading={wake.busy()} disabled={offline()} title={t("queue.wake.help")} onClick={() => void wake.run(queued().taskId)}>{t("queue.wake")}</Button></Show>
            <Show when={queued().wait.kind === "running-tasks" || queued().wait.kind === "daily-cap"}>
              <Button variant="solid" theme="blue" size="md" route={limitPlace(place.summary().slug, queued().wait.kind === "daily-cap" ? "workspace.daily_spend_usd" : "workspace.running_tasks", undefined)}>{t("queue.raise")}</Button>
            </Show>
            <Show when={noModel() && place.can("admin")}><Button variant="solid" theme="blue" size="md" route={`${place.to("/settings/general")}?open=models`}>{t("model.change")}</Button></Show>
            <Show when={held()}>{(id) => <Button variant="solid" theme="blue" size="md" route={`${place.to(`/tasks/${props.task.rootId}`)}?link=${id()}`}>{t("need.checkpoint.open")}</Button>}</Show>
            {/* A wait for something outside uses no runner and stands in no queue. */}
            <Show when={!outside()}><Button variant="outline" size="md" route={place.to("/work/queue")}>{t("queue.open")}</Button></Show>
          </div>
          <Failure error={wake.error()} class="mt-2" />
        </div>
      )}
    </Show>
  );
}
