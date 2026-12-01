import type { JSX } from "solid-js";
import type { RunnerUse } from "@brain/contracts";
import { t } from "../../i18n";
import { cpusUsed, memoryUsed } from "../../lib/amounts";

function Meter(props: { label: string; runner: string; used: number; total: number; say: (used: number, total: number) => { used: string; total: string } }): JSX.Element {
  const share = (): number => (props.total <= 0 ? 0 : Math.min(100, (props.used / props.total) * 100));
  const words = (): string => t("capacity.of", props.say(props.used, props.total));
  return (
    <div class="flex min-w-0 flex-col gap-1">
      <p class="flex flex-wrap items-baseline justify-between gap-x-3 t-meta text-ink-3"><span>{props.label}</span><span class="tabular-nums text-ink-2">{words()}</span></p>
      <div class="h-2 overflow-hidden rounded-full border border-rule-2 bg-wash" role="meter" aria-label={t("capacity.label", { what: props.label, name: props.runner })} aria-valuemin={0} aria-valuemax={props.total} aria-valuenow={Math.min(props.used, props.total)} aria-valuetext={words()}>
        <div class="h-full rounded-full bg-accent transition-[width] motion-reduce:transition-none" style={{ width: `${share()}%` }} />
      </div>
    </div>
  );
}

/** What a runner's running attempts hold of its memory and CPU: no work is given to it that would pass either. */
export function Capacity(props: { runner: string; resources: RunnerUse; class?: string }): JSX.Element {
  return (
    <div class={`grid gap-x-6 gap-y-2 sm:grid-cols-2 ${props.class ?? ""}`} data-testid="capacity">
      <Meter label={t("capacity.memory")} runner={props.runner} used={props.resources.reservedMemoryMb} total={props.resources.memoryMb} say={memoryUsed} />
      <Meter label={t("capacity.cpu")} runner={props.runner} used={props.resources.reservedCpuMillicores} total={props.resources.cpuMillicores} say={cpusUsed} />
    </div>
  );
}
