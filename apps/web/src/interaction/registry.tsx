import { createSignal, For, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Task } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { isolate, show } from "../lib/format";
import { directingRole } from "../lib/model";
import { Call } from "../components/Evidence";
import { Failure } from "../components/ui/states";
import { done } from "../components/ui/toast";
import { Icon } from "../components/ui/Icon";
import { CLIENT_TOOLS } from "./projection";
import { say } from "./strings";
import type { MessagePart } from "./library";

/**
 * How each part of an answer is drawn: a registry from the part's name to Brain's own components, never what a model wrote as markup
 * (docs/architecture.md, "The interaction layer"). An answer's text is Markdown through the sanitising component; a call is the card
 * of the evidence; a direction is a card for a person to decide on; a presentation tool is a button the person presses.
 */
export type ToolPart = Extract<MessagePart, { type: "tool-call" }>;

/** What the record said a call came to: `{ outcome, output }` as the projection wrote it. */
function answered(part: ToolPart): { readonly outcome: string; readonly output: unknown } | undefined {
  const output = part.output as { outcome?: unknown; output?: unknown } | undefined;
  return output && typeof output.outcome === "string" ? { outcome: output.outcome, output: output.output } : undefined;
}

const PROPOSE = "goal.propose";
const CLIENT = new Set<string>(Object.values(CLIENT_TOOLS));
export const isProposal = (part: ToolPart): boolean => part.name === PROPOSE;
export const isPresentation = (part: ToolPart): boolean => CLIENT.has(part.name);
/** The words of a direction a call proposed, when the call went through. */
export function proposedText(part: ToolPart): string | undefined {
  const result = answered(part);
  const text = result?.outcome === "succeeded" ? (result.output as { text?: unknown } | null)?.text : undefined;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

const TONE: Record<string, string> = { succeeded: "text-ink-2", failed: "text-bad", rejected: "text-bad", held: "text-needs-text", pending: "text-ink-3" };

/** The calls Brain made to read the record, one line each, the card of a call a click away. */
export function Reads(props: { parts: readonly ToolPart[] }): JSX.Element {
  return (
    <Show when={props.parts.length > 0}>
      <details class="rounded-card border border-rule bg-paper px-3 py-1.5" data-testid="turn-reads">
        <summary class="flex cursor-pointer list-none items-center gap-1.5 rounded-control py-1 t-text font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
          <Icon name="lucide-chevron-right" class="details-mark size-3.5" />
          {say("read.title", { n: props.parts.length })}
        </summary>
        <div class="mt-1">
          <For each={props.parts}>
            {(part) => {
              const result = (): ReturnType<typeof answered> => answered(part);
              const outcome = (): string => result()?.outcome ?? "pending";
              return (
                <Call name={part.name} tool={part.name} meta={show(part.input ?? {}).replace(/\s+/gu, " ").slice(0, 80)} outcome={t(`outcome.${outcome() as "succeeded"}`)} tone={TONE[outcome()] ?? "text-ink-3"}
                  input={show(part.input ?? {})} output={result() === undefined ? null : show(result()?.output)} />
              );
            }}
          </For>
        </div>
      </details>
    </Show>
  );
}

/**
 * A direction Brain proposes, for a person to read and send. Nothing is sent by showing it, and nothing by the assistant: only the press
 * of the button gives the words to the goal (`task.steer`), and what the goal does then is what a direction does anywhere (docs/model.md,
 * "Steering a goal"). Whether it was sent is read from the goal's own record: a direction with these words.
 */
export function Proposal(props: { text: string; record: Task; /** When the question that proposed it was put: a direction given before it is not this one. */ since: number; /** Who asked, when it was not the person looking: only the asker sends what a question proposed. */ asker: string | undefined; /** A later question came after the one that proposed it. */ old: boolean }): JSX.Element {
  const place = usePlace();
  const [set, setSet] = createSignal(false);
  const sent = (): boolean => props.record.notes.some((note) => note.direction === true && note.discarded !== true && note.at >= props.since && note.text.trim() === props.text.trim());
  const ended = (): boolean => props.record.state === "done" || props.record.state === "failed" || props.record.state === "stopped";
  const may = (): boolean => place.can(directingRole(props.record));
  const send = useAction(async () => {
    await command("task.steer", { workspaceId: place.id(), taskId: props.record.id, instruction: props.text.trim() });
    done(t("toast.directed"));
  });
  const running = (): number => props.record.attempts.filter((attempt) => attempt.state === "running" && attempt.kind === "work").length;
  /** What a direction does here, in the words the steer box uses. */
  const happens = (): string => (props.record.steer.paused ? t("steer.paused") : props.record.subtasks.length > 0 ? t("steer.plan") : running() > 0 ? tn("steer.running", running()) : t("steer.next"));
  return (
    <section class="rounded-card border border-(--needs-line) bg-sheet p-4" aria-label={say("propose.title")} data-testid="proposal" data-state={sent() ? "sent" : set() ? "set-aside" : ended() ? "ended" : props.old ? "old" : props.asker !== undefined ? "theirs" : "open"}>
      <p class="mb-2 inline-flex items-center gap-2 t-text font-semibold text-needs-text"><Icon name="lucide-navigation" class="size-4" />{say("propose.title")}</p>
      <blockquote class="rounded-control border-s-2 border-rule-2 bg-paper px-3 py-2 t-text text-ink whitespace-pre-wrap break-words" dir="auto" data-testid="proposal-text">{props.text}</blockquote>
      <Show when={sent()} fallback={
        <Show when={!set()} fallback={<p class="mt-3 t-meta text-ink-3">{say("propose.dismissed")}</p>}>
          <Show when={!ended()} fallback={<p class="mt-3 t-meta text-ink-3">{say("propose.ended")}</p>}>
            <Show when={may()} fallback={<p class="mt-3 t-meta text-ink-2">{say(place.can("member") ? "propose.admin" : "propose.viewer")}</p>}>
              <Show when={props.asker === undefined} fallback={<p class="mt-3 t-meta text-ink-2" data-testid="proposal-theirs">{say("propose.theirs", { name: isolate(props.asker ?? "") })}</p>}>
                <Show when={!props.old} fallback={<p class="mt-3 t-meta text-ink-3" data-testid="proposal-old">{say("propose.old")}</p>}>
                  <p class="mt-3 t-meta text-ink-3">{say("propose.note")} {happens()}</p>
                  <Failure error={send.error()} class="mt-3" />
                  <div class="mt-3 flex flex-wrap items-center gap-2">
                    <Button variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline()} onClick={() => void send.run()}>{say("propose.send")}</Button>
                    <Button variant="ghost" size="md" disabled={send.busy()} onClick={() => setSet(true)}>{say("propose.dismiss")}</Button>
                  </div>
                </Show>
              </Show>
            </Show>
          </Show>
        </Show>
      }>
        <p class="mt-3 inline-flex items-center gap-1.5 t-text font-medium text-ink-2" data-testid="proposal-sent"><Icon name="lucide-check" class="size-4 text-ok" />{say("propose.sent")}</p>
      </Show>
    </section>
  );
}

/** The label of a presentation button. */
function label(part: ToolPart): string {
  const input = (part.input ?? {}) as { document?: string };
  switch (part.name) {
    case CLIENT_TOOLS.evidence: return say("show.evidence");
    case CLIENT_TOOLS.plan: return say("show.plan");
    case CLIENT_TOOLS.step: return say("show.step");
    case CLIENT_TOOLS.document: return say("show.document", { name: input.document ?? "" });
    default: return say("show.work");
  }
}
const ICON: Record<string, string> = { [CLIENT_TOOLS.evidence]: "lucide-badge-check", [CLIENT_TOOLS.plan]: "lucide-milestone", [CLIENT_TOOLS.step]: "lucide-panel-right-open", [CLIENT_TOOLS.document]: "lucide-file-text", [CLIENT_TOOLS.work]: "lucide-list" };

/** What the person is shown when they press a presentation button: the page opens the view or the sheet. It changes nothing of the work. */
export interface Presentation { readonly tool: string; readonly input: { readonly [name: string]: unknown } }

/** A presentation tool of the answer: a button, never an action taken for the person. Pressing it answers the library's tool call. */
export function ShowButton(props: { part: ToolPart; onShow: (presentation: Presentation) => void; onAnswer: (part: ToolPart) => void }): JSX.Element {
  return (
    <Button type="button" variant="outline" size="md" class="self-start" iconLeft={ICON[props.part.name] ?? "lucide-eye"} data-testid="show-button" data-tool={props.part.name}
      onClick={() => { props.onShow({ tool: props.part.name, input: (props.part.input ?? {}) as { readonly [name: string]: unknown } }); if (props.part.state !== "complete") props.onAnswer(props.part); }}>
      {label(props.part)}
    </Button>
  );
}
