import { createSignal, For, Show, type JSX } from "solid-js";
import { Button, Textarea } from "@talelk/newui-atoms";
import type { Task, TaskNeed, ToolCall } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { t } from "../i18n";
import { dateTime, show } from "../lib/format";
import { Failure } from "./ui/states";
import { done } from "./ui/toast";

type Asked = Extract<TaskNeed, { kind: "reconcile" }>;

/** The inputs of a call, one line each: what a person looks for on the other side. */
function Inputs(props: { input: ToolCall["input"] }): JSX.Element {
  const entries = (): Array<readonly [string, unknown]> => (props.input !== null && typeof props.input === "object" && !Array.isArray(props.input) ? Object.entries(props.input) : [["input", props.input]]);
  return (
    <dl class="grid grid-cols-[minmax(5rem,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 t-text">
      <For each={entries()}>{([name, value]) => <><dt class="font-medium text-ink-3 code-ltr">{name}</dt><dd class="min-w-0 break-words whitespace-pre-wrap text-ink" dir="auto">{show(value)}</dd></>}</For>
    </dl>
  );
}

/** "Did this happen?": a person says whether a call whose outcome is unknown was carried out, after looking where it acts. */
export function Reconcile(props: { workspaceId: string; task: Task; need: Asked }): JSX.Element {
  const [findings, setFindings] = createSignal("");
  const answer = useAction(async (happened: boolean) => { await command("task.check", { workspaceId: props.workspaceId, taskId: props.task.id, pass: happened, findings: findings() }); setFindings(""); done(t("toast.recorded")); });
  const call = (): ToolCall | undefined => props.task.unknownCalls.find((one) => one.id === props.need.callId);
  return (
    <div class="flex flex-col gap-3" data-testid="reconcile">
      <p class="t-text text-ink-2">{t("need.reconcile.text")}</p>
      <div class="flex flex-col gap-2 rounded-card border border-rule bg-paper px-4 py-3">
        <p class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <code class="t-code code-ltr font-semibold text-ink">{props.need.tool}</code>
          <span class="t-meta text-ink-3">{t("need.reconcile.since", { time: dateTime(props.need.since) })}</span>
        </p>
        <Show when={call()}>{(one) => <Inputs input={one().input} />}</Show>
      </div>
      <Show when={call()?.compensate}>{(tool) => <p class="t-text text-ink-2" data-testid="reconcile-undo">{t("need.reconcile.compensate", { tool: tool() })}</p>}</Show>
      <Textarea size="md" label={t("need.reconcile.findings")} description={t("need.reconcile.findings.help")} rows={2} value={findings()} onInput={(event) => setFindings(event.currentTarget.value)} />
      <Failure error={answer.error()} />
      <div class="flex flex-wrap gap-2">
        {/* A question of fact: neither answer is the suggested one. */}
        <Button variant="outline" size="md" loading={answer.busy()} disabled={offline()} onClick={() => void answer.run(true)}>{t("need.reconcile.yes")}</Button>
        <Button variant="outline" size="md" disabled={offline() || answer.busy()} onClick={() => void answer.run(false)}>{t("need.reconcile.no")}</Button>
      </div>
      <p class="t-meta text-ink-3">{t("need.reconcile.unsure")}</p>
    </div>
  );
}
