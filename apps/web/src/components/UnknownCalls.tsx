import { For, Show, type JSX } from "solid-js";
import type { Task, ToolCall } from "@brain/contracts";
import { t, tn } from "../i18n";
import { dateTime } from "../lib/format";

/** Whether a call was started and its end is not known: its runner was lost while it ran. */
export const isUnknown = (call: ToolCall): boolean => call.outcome === "failed" && call.output !== null && typeof call.output === "object" && !Array.isArray(call.output) && (call.output as { unknown?: unknown }).unknown === true;

/** Says on the Task page that a call may or may not have happened, so that a person looks before anyone makes it again. */
export function UnknownCalls(props: { task: Task }): JSX.Element {
  const calls = (): ToolCall[] => props.task.toolCalls.filter(isUnknown);
  return (
    <Show when={calls().length > 0}>
      <div class="mb-6 rounded-xl border border-[var(--needs-line)] bg-needs-soft px-4 py-3" role="note" data-testid="unknown-calls">
        <p class="t-text font-medium text-ink">{tn("unknown.title", calls().length)}</p>
        <p class="mt-1 t-text text-ink-2">{t("unknown.text")}</p>
        <ul class="mt-2 flex flex-col gap-1">
          <For each={calls()}>{(call) => <li class="flex flex-wrap items-baseline gap-x-2 t-small text-ink-2"><code class="t-code code-ltr font-medium text-ink">{call.tool}</code><bdi class="min-w-0 break-all">{JSON.stringify(call.input).slice(0, 200)}</bdi><span class="text-ink-3">{dateTime(call.at)}</span></li>}</For>
        </ul>
      </div>
    </Show>
  );
}
