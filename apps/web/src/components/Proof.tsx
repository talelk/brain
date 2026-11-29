import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { ProofSummary, Task, TaskProof, Uncertainty } from "@brain/contracts";
import { artifactText, artifactUrl, command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn, type PluralBase } from "../i18n";
import { dateTime, day, titleOf } from "../lib/format";
import { plainText } from "../lib/markdown-parse";
import { said } from "../lib/said";
import { Markdown } from "./Markdown";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { StateWord } from "./ui/StateWord";
import { done } from "./ui/toast";

/**
 * The proof of a goal that ended (docs/model.md, "The proof of a goal"), first on its page: what happened, why it can be trusted and what is
 * still open, with the whole document to read, print or download, and how long it is kept.
 */

const Column = (props: { title: string; children: JSX.Element }): JSX.Element => (
  <div class="min-w-0">
    <h3 class="mb-2 t-text font-semibold text-ink-2">{props.title}</h3>
    {props.children}
  </div>
);

/** How many of a kind of thing there are, as a line; nothing for none. */
const counted = (base: PluralBase, n: number): string[] => (n > 0 ? [tn(base, n)] : []);

function trustLines(summary: ProofSummary): string[] {
  const { criteria, verifications, checks, approvals, receipts } = summary;
  const checked = [...counted("proof.checks.brain", checks.brain), ...counted("proof.checks.agent", checks.agent), ...counted("proof.checks.person", checks.person)];
  return [
    ...(criteria.total > 0 ? [t("proof.criteria", { met: criteria.met, total: criteria.total })] : []),
    ...(verifications.total > 0 ? [t("proof.verifications", { passing: verifications.passing, total: verifications.total })] : []),
    ...(checked.length > 0 ? checked : [t("proof.checks.none")]),
    ...counted("proof.approvals.person", approvals.person), ...counted("proof.approvals.standing", approvals.standing),
    ...(receipts.runs > 0 ? [t("proof.receipts", { signed: receipts.signed, runs: receipts.runs })] : []),
  ];
}
const left = (summary: ProofSummary): string[] => [...counted("proof.files", summary.files), ...counted("proof.changes", summary.changes), ...counted("proof.pulls", summary.pullRequests)];

const happened = (summary: ProofSummary): string => t(summary.state !== "done" ? `proof.state.${summary.state}` : summary.waived ? "proof.state.waived" : summary.verified ? "proof.state.verified" : "proof.state.done");

/** An open point as the card says it: the record names a step by its title, and one nobody wrote (the step's id) reads as words. */
function openText(item: Uncertainty, task: Task): string {
  const step = task.subtasks.find((sub) => sub.title === sub.stepId && (item.text === sub.title || item.text.startsWith(`${sub.title}: `)));
  return step ? `${titleOf(step)}${item.text.slice(step.title.length)}` : item.text;
}

function Open(props: { item: Uncertainty; task: Task }): JSX.Element {
  return (
    <li class="flex gap-2 t-text text-ink">
      <Icon name="lucide-circle-dashed" class="mt-0.5 size-4 shrink-0 text-ink-3" />
      <span class="min-w-0 break-words">{t(`proof.item.${props.item.kind}`)}<Show when={props.item.text}>: <bdi>{openText(props.item, props.task)}</bdi></Show></span>
    </li>
  );
}

/** Until when the proof is kept, and the rest of what the goal produced, in one sentence. */
function keptWords(proof: TaskProof): string {
  const { bytesUntil, proofUntil, keep } = proof;
  if (proof.archived) return t("proof.until.archived");
  if (bytesUntil === null) return t("proof.until.all");
  const rest = t(bytesUntil < Date.now() ? "proof.until.rest.gone" : "proof.until.rest", { when: day(bytesUntil) });
  return `${keep ? t("proof.until.kept") : proofUntil === null ? t("proof.until.forever") : t("proof.until", { when: day(proofUntil) })} ${rest}`;
}

export function ProofCard(props: { task: Task; proof: TaskProof }): JSX.Element {
  const place = usePlace();
  const proof = (): TaskProof => props.proof;
  const [document_, setDocument] = createSignal<{ of: string; text: string }>();
  const shown = (): string | undefined => (document_()?.of === proof().files.markdown ? document_()?.text : undefined);
  const read = useAction(async () => { const of = proof().files.markdown; setDocument({ of, text: await artifactText(of) }); });
  /** What is printed is the whole proof, so it is read first. */
  const print = async (): Promise<void> => {
    if (shown() === undefined) await read.run();
    if (shown() !== undefined) requestAnimationFrame(() => window.print());
  };
  /** Paper is white: a page shown dark is printed light, however the print was asked for. */
  let shownAs: string | null = null;
  const toPaper = (): void => { shownAs = document.documentElement.getAttribute("data-theme"); document.documentElement.setAttribute("data-theme", "light"); };
  const toScreen = (): void => { if (shownAs === null) document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", shownAs); };
  window.addEventListener("beforeprint", toPaper);
  window.addEventListener("afterprint", toScreen);
  onCleanup(() => { window.removeEventListener("beforeprint", toPaper); window.removeEventListener("afterprint", toScreen); });
  const keep = useAction(async (value: boolean) => { await command("task.steer", { workspaceId: place.id(), taskId: props.task.id, keep: value }); done(t(value ? "toast.kept" : "toast.unkept")); });
  const file = (name: string): string => `${name}-${props.task.id}`;
  return (
    <section class="proof rounded-card border border-rule bg-sheet p-4 sm:p-6" aria-labelledby="proof-title" data-testid="proof" data-proof>
      <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div class="min-w-0">
          <h2 id="proof-title" class="t-head text-ink">{t("proof.title")}</h2>
          <p class="t-meta text-ink-3">{t("proof.written", { when: dateTime(proof().at) })}</p>
          <p class="proof-print hidden t-text font-semibold text-ink"><bdi>{props.task.title}</bdi></p>
        </div>
        <Show when={!proof().forgotten}>
          <div class="proof-actions flex flex-wrap items-center gap-x-3 gap-y-1">
            <Show when={shown() === undefined}><Button variant="outline" size="md" iconLeft="lucide-file-text" loading={read.busy()} onClick={() => void read.run()}>{t("proof.read")}</Button></Show>
            <a class="link inline-flex min-h-9 items-center gap-1.5 t-text font-medium" href={artifactUrl(proof().files.markdown)} download={`${file("proof")}.md`}><Icon name="lucide-download" class="size-4" />{t("proof.download")}</a>
            <a class="link inline-flex min-h-9 items-center t-text" href={artifactUrl(proof().files.json)} download={`${file("proof")}.json`}>{t("proof.download.json")}</a>
            <Button variant="ghost" size="md" iconLeft="lucide-printer" loading={read.busy()} onClick={() => void print()}>{t("proof.print")}</Button>
          </div>
        </Show>
      </div>
      <Show when={proof().summary} fallback={<p class="mt-3 flex items-start gap-2 t-text text-ink-2" role="note"><Icon name="lucide-archive-x" class="mt-0.5 size-4 shrink-0" />{t("proof.forgotten")}</p>}>
        {(summary) => (
          <div class="mt-4 grid gap-x-8 gap-y-5 border-t border-rule pt-4 md:grid-cols-3">
            <Column title={t("proof.happened")}>
              <p class="mb-1"><StateWord state={summary().state} verified={summary().verified} /></p>
              <p class="t-text text-ink">{happened(summary())}</p>
              <Show when={summary().baseline}>
                {(baseline) => (
                  <div class="mt-2" data-testid="proof-baseline">
                    <p class="t-meta font-medium text-ink-3">{t("proof.baseline")}</p>
                    <p class="line-clamp-3 break-words t-text text-ink-2" dir="auto">{plainText(baseline().measured, true)}</p>
                    <p class="mt-2 t-meta font-medium text-ink-3">{t("proof.after")}</p>
                  </div>
                )}
              </Show>
              <Show when={plainText(said(summary().result))} fallback={<p class="mt-1 t-text text-ink-3">{t("proof.result.none")}</p>}>{(excerpt) => <p class={`line-clamp-5 break-words t-text text-ink-2 ${summary().baseline ? "" : "mt-1"}`} dir="auto" data-testid="proof-excerpt">{excerpt()}</p>}</Show>
              <Show when={left(summary()).length > 0}><p class="mt-2 t-meta text-ink-3">{left(summary()).join(" · ")}</p></Show>
            </Column>
            <Column title={t("proof.trust")}>
              <ul class="flex flex-col gap-1">
                <For each={trustLines(summary())}>{(line) => <li class="flex gap-2 t-text text-ink"><Icon name="lucide-dot" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span class="min-w-0">{line}</span></li>}</For>
              </ul>
              <p class="mt-2 t-meta text-ink-3">{t("proof.receipt.note")}</p>
            </Column>
            <Column title={t("proof.open")}>
              <Show when={summary().openCount > 0} fallback={<p class="t-text text-ink-2">{t("proof.open.none")}</p>}>
                <ul class="flex flex-col gap-1.5" data-testid="proof-open"><For each={summary().open.slice(0, 6)}>{(item) => <Open item={item} task={props.task} />}</For></ul>
                <Show when={summary().openCount > 6}><p class="mt-2 t-meta text-ink-3">{tn("proof.open.more", summary().openCount - 6)}</p></Show>
              </Show>
            </Column>
          </div>
        )}
      </Show>
      <Failure error={read.error() ?? keep.error()} class="mt-3" />
      <Show when={!proof().forgotten}>
        {/* The document is the record, in English, whatever the language of the page. */}
        <Show when={shown()}>{(text) => <div class="mt-4 rounded-card bg-paper px-4 py-3" dir="ltr" lang="en" data-testid="proof-document"><Markdown text={text()} /></div>}</Show>
        <div class="proof-actions mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
          <p class="min-w-0 flex-1 basis-56 t-meta text-ink-2" data-testid="proof-kept">{keptWords(proof())}</p>
          <Show when={place.can("member") && !proof().archived}>
            <Button variant="outline" size="sm" iconLeft={proof().keep ? "lucide-pin-off" : "lucide-pin"} loading={keep.busy()} disabled={offline()} onClick={() => void keep.run(!proof().keep)}>{t(proof().keep ? "proof.keep.stop" : "proof.keep")}</Button>
          </Show>
        </div>
      </Show>
    </section>
  );
}
