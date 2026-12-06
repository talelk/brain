import { createSignal, Show, type JSX } from "solid-js";
import type { Effect } from "@brain/contracts";
import { t } from "../i18n";
import { dateTime, show } from "../lib/format";
import { preload, Shown } from "./Shown";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";

/**
 * The lines of a run that Brain draws itself, whatever draws the rest of the page (docs/architecture.md, "The interaction layer"): a call as one
 * card, a save point, a line the engine wrote for itself. The chat library's kit and the plain list shown until its chunk comes (or for good
 * if it cannot) draw them with these, so the two read alike and nothing is lost when the library is not there.
 */

/** The tone of the word that says how a call came out; an outcome that is not known is quiet, never the colour of what needs a person. */
export const OUTCOME_TONE = { succeeded: "text-ink-2", failed: "text-bad", rejected: "text-bad", held: "text-needs-text", pending: "text-ink-3" } as const;

/** A call as one line, its input and output under it once opened: a long record builds the cards of the calls a person looks at, not all. */
export function Call(props: { name: string; /** The tool, when the call is of one of the workspace's own: its declared outputs say what its result holds. */ tool?: string | undefined; meta: string; outcome: string; tone: string; note?: string | undefined; input: string; output: string | null }): JSX.Element {
  const [seen, setSeen] = createSignal(false);
  preload(props.input, props.output);
  return (
    <Disclosure class="tool-panel rounded-card border border-rule bg-paper px-3 py-0.5" onOpen={() => setSeen(true)}
      summary={<><code class="t-code code-ltr shrink-0 font-medium text-ink">{props.name}</code><span class="min-w-0 truncate font-normal text-ink-3 max-sm:hidden">{props.meta}</span><span class={`ms-auto whitespace-nowrap ps-2 ${props.tone}`}>{props.outcome}</span></>}>
      <Show when={seen()}>
        <div class="flex flex-col gap-2 pb-1">
          <Show when={props.note}><p class="t-text font-medium text-ink-2" data-testid="call-settled">{props.note}</p></Show>
          <div><p class="mb-1 t-meta text-ink-3">{t("evidence.input")}</p><Shown text={props.input} /></div>
          <Show when={props.output !== null}><div><p class="mb-1 t-meta text-ink-3">{t("evidence.output")}</p><Shown text={props.output ?? ""} {...(props.tool ? { tool: props.tool } : {})} /></div></Show>
        </div>
      </Show>
    </Disclosure>
  );
}

/** A call of a run, from what the record holds of it (`answer` is missing while it has none): the card of the page "As it works" and of what Brain read. */
export function RunCall(props: { name: string; native: boolean; effect?: Effect | undefined; input: unknown; answer?: { readonly outcome: string; readonly output: unknown } | undefined }): JSX.Element {
  const outcome = (): string => props.answer?.outcome ?? "pending";
  const input = (): string => show((props.input ?? {}) as never);
  return (
    <Call name={props.name} tool={props.native ? undefined : props.name} meta={props.effect ? t(`effect.${props.effect}`) : input().replace(/\s+/gu, " ").slice(0, 80)} outcome={t(`outcome.${outcome() as "succeeded"}`)} tone={OUTCOME_TONE[outcome() as keyof typeof OUTCOME_TONE] ?? "text-ink-3"}
      input={input()} output={props.answer === undefined ? null : show(props.answer.output as never)} />
  );
}

/** A save point is a mark. */
export const SavedMark = (props: { at: number }): JSX.Element => (
  <p class="flex items-center gap-1.5 t-meta text-ink-3"><Icon name="lucide-check" class="size-3.5" />{t("said.saved")} <span class="tabular-nums">{dateTime(props.at)}</span></p>
);
/** A line the engine wrote for itself, not to the person. */
export const DiagnosticLine = (props: { text: string }): JSX.Element => <p class="whitespace-pre-wrap break-words t-meta text-ink-3" dir="auto">{props.text}</p>;
