import { For, Show, type JSX } from "solid-js";
import type { GoalLimit, Task } from "@brain/contracts";
import { t } from "../i18n";
import { amount } from "../lib/amounts";

function Meter(props: { limit: GoalLimit }): JSX.Element {
  const share = (): number => Math.min(100, Math.round((props.limit.used / props.limit.value) * 100));
  /** Nearly or wholly used: the bar says so beside its colour, which is not the only sign. */
  const tone = (): string => (share() >= 100 ? "bg-bad" : share() >= 80 ? "bg-needs-text" : "bg-ok-mark");
  const words = (): string => t("goal.limits.used", { used: amount(props.limit.name, props.limit.used), value: amount(props.limit.name, props.limit.value) });
  return (
    <li class="min-w-0">
      <div class="flex flex-wrap items-baseline justify-between gap-x-3">
        <span class="t-small font-medium text-ink">{t(`goal.limit.${props.limit.name}`)}</span>
        <span class="t-small text-ink-2 tabular-nums" aria-hidden="true">{words()}</span>
      </div>
      <div class="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-gray-3" role="meter" aria-label={t(`goal.limit.${props.limit.name}`)} aria-valuemin={0} aria-valuemax={props.limit.value} aria-valuenow={Math.min(props.limit.used, props.limit.value)} aria-valuetext={words()}>
        <div class={`h-full rounded-full ${tone()}`} style={{ "inline-size": `${share()}%` }} />
      </div>
    </li>
  );
}

/** What the goal may use and has used, one line each; nothing for a goal with no limit. */
export function GoalLimits(props: { task: Task }): JSX.Element {
  return (
    <Show when={props.task.budget}>
      {(budget) => (
        <section class="mb-6 rounded-xl bg-paper px-4 py-3" aria-label={t("goal.limits.title")} data-testid="goal-limits">
          <p class="mb-2 t-small font-semibold text-ink-2">{t("goal.limits.title")}</p>
          <ul class="grid gap-3"><For each={budget().limits}>{(limit) => <Meter limit={limit} />}</For></ul>
        </section>
      )}
    </Show>
  );
}
