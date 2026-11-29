import { Match, Show, Switch, type JSX } from "solid-js";
import type { InboxItem, JsonValue, TaskNeed } from "@brain/contracts";
import { t, tn } from "../i18n";
import { show } from "../lib/format";
import { askedText } from "./bits";
import { NeedsMark } from "./ui/StateWord";

/** How an item of the inbox is named and summed up, in the list and on Home. */

export function ItemLabel(props: { item: InboxItem }): JSX.Element {
  const label = (): string => (props.item.kind === "memory" ? t("need.memory") : props.item.task ? askedText(props.item.task) : t("link.needsYou"));
  return <span class="inline-flex items-center gap-2 t-text font-semibold text-needs-text"><NeedsMark />{label()}</span>;
}

/** The inputs of a call on one line: what the approver will see in full beside. */
const inputsOf = (input: JsonValue): string => {
  const entries = input !== null && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [["input", input] as const];
  return entries.map(([name, value]) => `${name}: ${show(value).replace(/\s+/gu, " ")}`).join(", ");
};

/** One line that says what is asked, in the interface's words wherever Brain wrote it. */
export function ItemSummary(props: { item: InboxItem }): JSX.Element {
  const need = (): TaskNeed | undefined => props.item.task?.needs ?? undefined;
  const line = "block max-w-full truncate t-meta text-ink-2";
  return (
    <Switch>
      {/* A call is code: it reads from the tool's name, left to right, and is cut at its end, in every language. */}
      <Match when={props.item.approval}>{(approval) => <span class={`${line} text-start`} dir="ltr" data-testid="call-line"><code class="t-code font-medium">{approval().tool}</code> <code class="t-code text-ink-3">{inputsOf(approval().subject.input)}</code></span>}</Match>
      <Match when={props.item.proposal}>{(proposal) => <span class={line} dir="auto">{proposal().body.split("\n").find((text) => text.trim() !== "") ?? proposal().type}</span>}</Match>
      <Match when={need()?.kind === "answer" && (need() as Extract<TaskNeed, { kind: "answer" }>)}>{(asked) => <span class={line} dir="auto">{asked().question}</span>}</Match>
      <Match when={need()?.kind === "reconcile" && (need() as Extract<TaskNeed, { kind: "reconcile" }>)}>{(asked) => <span class={line} dir="ltr"><code class="t-code">{asked().tool}</code></span>}</Match>
      <Match when={need()?.kind === "checkpoint" && (need() as Extract<TaskNeed, { kind: "checkpoint" }>)}>{(point) => <span class={line}>{t(`need.checkpoint.${point().reason}.short`)}</span>}</Match>
      <Match when={need()?.kind === "judge" && (need() as Extract<TaskNeed, { kind: "judge" }>)}>{(asked) => <span class={line}>{tn("inbox.candidates", asked().attemptIds.length)}</span>}</Match>
      <Match when={need()}>{(asked) => <Show when={asked().kind !== "approval"}><span class={line}>{t(`inbox.line.${asked().kind as "confirm-plan" | "check" | "sign-off" | "failed-subtask"}`)}</span></Show>}</Match>
    </Switch>
  );
}
