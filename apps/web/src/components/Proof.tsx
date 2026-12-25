import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { ProofSummary, Task, TaskProof, Uncertainty } from "@brain/contracts";
import { reviewsOf } from "@brain/contracts/came";
import { artifactText, artifactUrl, command, useAction } from "../data/api";
import { DataBadge } from "./DataLevel";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn, type PluralBase } from "../i18n";
import { dateTime, day, titleOf } from "../lib/format";
import { plainAnswer } from "../lib/answer";
import { plainText } from "../lib/markdown-parse";
import { said } from "../lib/said";
import { Markdown } from "./Markdown";
import { CheckLine } from "./Records";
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

/** The calls somebody or something allowed, never said as if they happened when some did not. */
function allowed(base: PluralBase, n: number, failed = 0, unknown = 0): string[] {
  if (n === 0) return [];
  const rest = [...counted("proof.approvals.failed", failed), ...counted("proof.approvals.unknown", unknown)];
  return [rest.length > 0 ? t("proof.approvals.but", { line: tn(base, n), rest: rest.join(" · ") }) : tn(base, n)];
}

function trustLines(summary: ProofSummary): string[] {
  const { criteria, verifications, checks, approvals, receipts } = summary;
  // What code verified is one of the two lines: said as verifications, it is not said again as checks.
  const checked = [...(verifications.total > 0 ? [] : counted("proof.checks.brain", checks.brain)), ...counted("proof.checks.agent", checks.agent), ...counted("proof.checks.person", checks.person)];
  return [
    ...(criteria.total > 0 ? [tn("proof.criteria", criteria.total, { met: criteria.met })] : []),
    ...(verifications.total > 0 ? [tn("proof.verifications", verifications.total, { passing: verifications.passing })] : []),
    ...(checked.length > 0 || verifications.passing > 0 ? checked : [t("proof.checks.none")]),
    ...allowed("proof.approvals.person", approvals.person, approvals.personFailed, approvals.personUnknown),
    ...allowed("proof.approvals.standing", approvals.standing, approvals.standingFailed, approvals.standingUnknown),
    ...counted("proof.approvals.rule", approvals.rule ?? 0),
    ...(receipts.runs > 0 ? [tn("proof.receipts", receipts.runs, { signed: receipts.signed })] : []),
  ];
}
const left = (summary: ProofSummary): string[] => [...counted("proof.files", summary.files), ...counted("proof.changes", summary.changes), ...counted("proof.pulls", summary.pullRequests)];

/** The headline: how it ended and how well that was checked, and then what with an effect did not happen. */
const happened = (summary: ProofSummary): string => [
  t(summary.state !== "done" ? `proof.state.${summary.state}` : summary.waived ? "proof.state.waived" : summary.verified ? "proof.state.verified" : "proof.state.done"),
  ...counted("proof.calls.failed", summary.calls?.failed ?? 0), ...counted("proof.calls.unknown", summary.calls?.unknown ?? 0),
].join(" ");

/**
 * An open point as the card says it: the record names a step by its title, and one nobody wrote (the step's id) reads as words. The goal's own
 * title, which heads the page, is not said again before the tool of one of its calls.
 */
function openText(item: Uncertainty, task: Task): string {
  const own = `${task.title}: `;
  if ((item.kind === "failed-call" || item.kind === "unknown-call") && item.text.startsWith(own)) return item.text.slice(own.length);
  const step = task.subtasks.find((sub) => sub.title === sub.stepId && (item.text === sub.title || item.text.startsWith(`${sub.title}: `)));
  return step ? `${titleOf(step)}${item.text.slice(step.title.length)}` : item.text;
}

/** What is open of the work: that a model has no price says nothing of the result, and the goal's Details say it once. */
const open_ = (summary: ProofSummary): Uncertainty[] => summary.open.filter((item) => item.kind !== "unpriced");
const openCount = (summary: ProofSummary): number => summary.openCount - (summary.open.length - open_(summary).length);

const CALLS: readonly Uncertainty["kind"][] = ["failed-call", "unknown-call"];

function Open(props: { item: Uncertainty; task: Task }): JSX.Element {
  const call = (): boolean => CALLS.includes(props.item.kind);
  return (
    <li class="flex gap-2 t-text text-ink">
      <Icon name={call() ? (props.item.kind === "failed-call" ? "lucide-circle-x" : "lucide-circle-help") : "lucide-circle-dashed"} class={`mt-0.5 size-4 shrink-0 ${call() ? "text-bad" : "text-ink-3"}`} />
      <span class="min-w-0 break-words">
        {t(`proof.item.${props.item.kind}`)}<Show when={props.item.text}>: <bdi>{openText(props.item, props.task)}</bdi></Show>
        <Show when={props.item.sampled !== undefined}><span class="block t-meta text-ink-2">{t("proof.item.sampled", { percent: props.item.sampled ?? 0 })}</span></Show>
        <Show when={props.item.reason}>{(reason) => <span class="block t-meta text-ink-2" dir="auto">{said(reason())}</span>}</Show>
      </span>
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
  /** The last review, where it did not pass: the first thing to know of what was checked. */
  const failed = () => { const last = reviewsOf(props.task).at(-1); return last && !last.pass ? last : undefined; };
  const [document_, setDocument] = createSignal<{ of: string; text: string }>();
  const [open, setOpen] = createSignal(false);
  const loaded = (): string | undefined => (document_()?.of === proof().files.markdown ? document_()?.text : undefined);
  const shown = (): string | undefined => (open() ? loaded() : undefined);
  const read = useAction(async () => { const of = proof().files.markdown; if (loaded() === undefined) setDocument({ of, text: await artifactText(of) }); setOpen(true); });
  let toggle: HTMLDivElement | undefined;
  let whole: HTMLDivElement | undefined;
  /** Opening puts the keyboard at the start of the document; closing puts it back on the button that opened it. */
  const show = async (): Promise<void> => { await read.run(); queueMicrotask(() => whole?.focus({ preventScroll: true })); };
  const close = (): void => { setOpen(false); queueMicrotask(() => toggle?.querySelector("button")?.focus()); };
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
            <div ref={toggle}><Button variant="outline" size="md" iconLeft={shown() === undefined ? "lucide-file-text" : "lucide-chevron-up"} loading={read.busy()} aria-expanded={shown() !== undefined} aria-controls="proof-document" onClick={() => (shown() === undefined ? void show() : close())}>{t(shown() === undefined ? "proof.read" : "proof.close")}</Button></div>
            <a class="link inline-flex min-h-9 items-center gap-1.5 t-text font-medium" href={artifactUrl(proof().files.markdown)} download={`${file("proof")}.md`}><Icon name="lucide-download" class="size-4" />{t("proof.download")}</a>
            <a class="link inline-flex min-h-9 items-center t-text" href={artifactUrl(proof().files.json)} download={`${file("proof")}.json`}>{t("proof.download.json")}</a>
            <Button variant="ghost" size="md" iconLeft="lucide-printer" loading={read.busy()} onClick={() => void print()}>{t("proof.print")}</Button>
          </div>
        </Show>
      </div>
      <Show when={proof().summary?.replay}><p class="mt-3 flex items-start gap-2 t-text text-ink-2" role="note"><Icon name="lucide-flask-conical" class="mt-0.5 size-4 shrink-0" />{t("proof.replay")}</p></Show>
      <Show when={proof().summary} fallback={<p class="mt-3 flex items-start gap-2 t-text text-ink-2" role="note"><Icon name="lucide-archive-x" class="mt-0.5 size-4 shrink-0" />{t("proof.forgotten")}</p>}>
        {(summary) => (
          <div class="mt-4 grid gap-x-8 gap-y-5 border-t border-rule pt-4 @3xl:grid-cols-3">
            <Column title={t("proof.happened")}>
              <p class="mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-1"><StateWord state={summary().state} verified={summary().verified && summary().calls === undefined} unmade={summary().calls !== undefined} /><DataBadge level={summary().data} /></p>
              <p class="t-text text-ink">{happened(summary())}</p>
              <Show when={summary().baseline}>
                {(baseline) => (
                  <div class="mt-2" data-testid="proof-baseline">
                    <p class="t-meta font-medium text-ink-3">{t("proof.baseline")}</p>
                    <p class="line-clamp-3 break-words t-text text-ink-2" dir="auto">{plainText(baseline().measured, true)}</p>
                    <p class="mt-2 t-meta font-medium text-ink-3">{t("proof.after")}</p>
                    <p class="line-clamp-5 break-words t-text text-ink-2" dir="auto" data-testid="proof-excerpt">{plainAnswer(said(summary().result), t("cards.yes"), t("cards.no")) ?? plainText(said(summary().result))}</p>
                  </div>
                )}
              </Show>
              <Show when={left(summary()).length > 0}><p class="mt-2 t-meta text-ink-3">{left(summary()).join(" · ")}</p></Show>
            </Column>
            <Column title={t("proof.trust")}>
              <Show when={failed()}>{(check) => <div class="mb-2"><CheckLine check={check()} /></div>}</Show>
              <ul class="flex flex-col gap-1">
                <For each={trustLines(summary())}>{(line) => <li class="flex gap-2 t-text text-ink"><Icon name="lucide-dot" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span class="min-w-0">{line}</span></li>}</For>
              </ul>
              <p class="mt-2 t-meta text-ink-3">{t("proof.receipt.note")}</p>
            </Column>
            <Column title={t("proof.open")}>
              <Show when={openCount(summary()) > 0} fallback={<p class="t-text text-ink-2">{t("proof.open.none")}</p>}>
                <ul class="flex flex-col gap-1.5" data-testid="proof-open"><For each={open_(summary()).slice(0, 6)}>{(item) => <Open item={item} task={props.task} />}</For></ul>
                <Show when={openCount(summary()) > 6}><p class="mt-2 t-meta text-ink-3">{tn("proof.open.more", openCount(summary()) - 6)}</p></Show>
              </Show>
            </Column>
          </div>
        )}
      </Show>
      <Failure error={read.error() ?? keep.error()} class="mt-3" />
      <Show when={!proof().forgotten}>
        {/* The document is the record, in English, whatever the language of the page. */}
        <div id="proof-document">
          <Show when={shown()}>{(text) => (
            <>
              <div ref={whole} class="mt-4 rounded-card bg-paper px-4 py-3" tabindex="-1" role="region" aria-label={t("proof.title")} data-testid="proof-document"><div dir="ltr" lang="en"><Markdown text={text()} /></div></div>
              <div class="proof-actions mt-2"><Button variant="ghost" size="md" iconLeft="lucide-chevron-up" onClick={close}>{t("proof.close")}</Button></div>
            </>
          )}</Show>
        </div>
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
