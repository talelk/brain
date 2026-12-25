import { Match, Show, Switch, type JSX } from "solid-js";
import type { Approval, InboxItem, InboxKind, JsonValue, TaskNeed } from "@brain/contracts";
import { plainPaths } from "@brain/contracts/came";
import { t, tn } from "../i18n";
import { show } from "../lib/format";
import { askedText } from "./bits";
import { Icon } from "./ui/Icon";
import { plainText } from "../lib/markdown-parse";
import { said as inWords } from "../lib/said";
import { ProposalWord } from "./ProposalEvidence";

/** A kind's glyph: the word beside it says what is asked; no kind has a colour of its own. */
const KIND_ICON: Record<InboxKind, string> = {
  approval: "lucide-shield-check", answer: "lucide-message-circle-question", plan: "lucide-list-checks", check: "lucide-file-check", "sign-off": "lucide-signature", judge: "lucide-scale",
  checkpoint: "lucide-flag", reconcile: "lucide-circle-help", failed: "lucide-triangle-alert", memory: "lucide-brain",
};
/** How an item of the inbox is named and summed up, in the list and on Home. */

export function ItemLabel(props: { item: InboxItem }): JSX.Element {
  const label = (): string => (props.item.kind === "memory" ? t("need.memory") : props.item.task ? askedText(props.item.task, props.item.approval, true) : t("link.needsYou"));
  return <span class="inline-flex min-w-0 items-center gap-1.5 t-meta font-medium text-ink-2"><Icon name={KIND_ICON[props.item.kind]} class="size-4 text-ink-3" /><span class="truncate">{label()}</span></span>;
}

const entriesOf = (input: JsonValue): ReadonlyArray<readonly [string, JsonValue]> => (input !== null && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [["input", input]]);
/** The inputs of a call on one line: what the approver will see in full beside. */
const inputsOf = (input: JsonValue): string => entriesOf(input).map(([name, value]) => `${name}: ${show(value).replace(/\s+/gu, " ")}`).join(", ");

/**
 * What a call asks for in the words it was given: a proposed change of the workspace's files says its message; a call whose inputs hold
 * lists or records says its message or reason. A call of a few plain values has no words of its own and is shown as it is.
 */
function wordsOf(approval: Approval): string | undefined {
  const entries = entriesOf(approval.subject.input);
  const said = ["message", "reason", "why"].flatMap((name) => { const value = entries.find(([key]) => key === name)?.[1]; return typeof value === "string" && value.trim() !== "" ? [value] : []; })[0];
  if (approval.tool === "workspace.fix") return said;
  return entries.some(([, value]) => value !== null && typeof value === "object") ? (said ?? t("inbox.line.call", { agent: approval.agent, tool: approval.tool })) : undefined;
}

/** One line that says what is asked, in the interface's words wherever Brain wrote it. */
export function ItemSummary(props: { item: InboxItem }): JSX.Element {
  const need = (): TaskNeed | undefined => props.item.task?.needs ?? undefined;
  const line = "block max-w-full truncate t-meta text-ink-2";
  return (
    <Switch>
      {/* A call is code: it reads from the tool's name, left to right, and is cut at its end, in every language. */}
      <Match when={props.item.approval && wordsOf(props.item.approval)}>{(words) => (
        <>
          <span class={line} dir="auto" data-testid="call-words">{words()}</span>
          {/* A change of the files says how its trial stands, so a person sees what can be decided now. */}
          <Show when={props.item.approval?.evaluation}>{(evaluation) => <ProposalWord evaluation={evaluation()} class="t-meta" />}</Show>
        </>
      )}</Match>
      <Match when={props.item.approval}>{(approval) => <span class={`${line} text-start`} dir="ltr" data-testid="call-line"><code class="t-code font-medium">{approval().tool}</code> <code class="t-code text-ink-3">{inputsOf(approval().subject.input)}</code></span>}</Match>
      <Match when={props.item.proposal}>{(proposal) => <span class={line} dir="auto">{plainText(proposal().body) || proposal().type}</span>}</Match>
      <Match when={need()?.kind === "answer" && (need() as Extract<TaskNeed, { kind: "answer" }>)}>{(asked) => <span class={line} dir="auto">{asked().question}</span>}</Match>
      <Match when={need()?.kind === "reconcile" && (need() as Extract<TaskNeed, { kind: "reconcile" }>)}>{(asked) => <span class={line} dir="ltr"><code class="t-code">{asked().tool}</code></span>}</Match>
      <Match when={need()?.kind === "checkpoint" && (need() as Extract<TaskNeed, { kind: "checkpoint" }>)}>{(point) => <span class={line}>{t(`need.checkpoint.${point().reason}.short`)}</span>}</Match>
      <Match when={need()?.kind === "judge" && (need() as Extract<TaskNeed, { kind: "judge" }>)}>{(asked) => <span class={line}>{tn("inbox.candidates", asked().attemptIds.length)}</span>}</Match>
      <Match when={need()?.kind === "confirm-plan" && (need() as Extract<TaskNeed, { kind: "confirm-plan" }>).replan}>{(replan) => <span class={line} dir="auto">{replan().summary ? inWords(replan().summary) : t("inbox.line.replan")}</span>}</Match>
      <Match when={need()?.kind === "check" && (need() as Extract<TaskNeed, { kind: "check" }>).cause === "unchanged"}><span class={line}>{t("inbox.line.unchanged")}</span></Match>
      {/* A result that did not pass is said by the first thing its review found. */}
      <Match when={need()?.kind === "check" && plainText(plainPaths(inWords((need() as Extract<TaskNeed, { kind: "check" }>).findings)))}>{(found) => <span class={line} dir="auto">{found()}</span>}</Match>
      <Match when={need()}>{(asked) => <Show when={asked().kind !== "approval"}><span class={line}>{t(`inbox.line.${asked().kind as "confirm-plan" | "check" | "sign-off" | "failed-subtask"}`)}</span></Show>}</Match>
    </Switch>
  );
}
