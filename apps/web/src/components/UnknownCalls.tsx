import { For, Show, type JSX } from "solid-js";
import type { Task, ToolCall } from "@brain/contracts";
import { t, tn } from "../i18n";
import { dateTime } from "../lib/format";
import { Icon } from "./ui/Icon";

/** Says on the Task page that calls may or may not have happened and Brain is settling them; the one asked of a person has its own card. */
export function UnknownCalls(props: { task: Task }): JSX.Element {
  const asked = (): string | undefined => (props.task.needs?.kind === "reconcile" ? props.task.needs.callId : undefined);
  const calls = (): ToolCall[] => props.task.toolCalls.filter((call) => call.unknown === true && call.id !== asked());
  return (
    <Show when={calls().length > 0}>
      <div class="mb-6 rounded-card border border-dashed border-rule-2 bg-wash px-4 py-3" role="note" data-testid="unknown-calls">
        <p class="flex items-center gap-2 t-text font-medium text-ink"><Icon name="lucide-circle-help" class="size-4 text-ink-2" />{tn("unknown.title", calls().length)}</p>
        <p class="mt-1 t-text text-ink-2">{t("unknown.text")}</p>
        <ul class="mt-2 flex flex-col gap-1">
          <For each={calls()}>{(call) => <li class="flex flex-wrap items-baseline gap-x-2 t-text text-ink-2"><code class="t-code code-ltr font-medium text-ink">{call.tool}</code><bdi class="min-w-0 break-all">{JSON.stringify(call.input).slice(0, 200)}</bdi><span class="text-ink-3">{dateTime(call.at)}</span></li>}</For>
        </ul>
      </div>
    </Show>
  );
}
