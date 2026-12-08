import { For, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { GoalProgress, Task } from "@brain/contracts";
import { t, tn } from "../i18n";
import { amount } from "../lib/amounts";
import { count } from "../lib/format";
import { Disclosure } from "./ui/Disclosure";

/** Where an open goal stands, counted from what its runs left (docs/model.md, "Progress"), never from what an agent says. */
function lines(progress: GoalProgress): string[] {
  const { criteria, verifications, evidence, fresh, storage } = progress;
  return [
    ...(criteria.total > 0 ? [tn("proof.criteria", criteria.total, { met: criteria.met })] : []),
    ...(verifications.total > 0 ? [tn("proof.verifications", verifications.total, { passing: verifications.passing })] : []),
    tn("progress.evidence", evidence, { n: count(evidence) }),
    fresh > 0 ? tn("progress.fresh", fresh, { n: count(fresh) }) : t("progress.fresh.none"),
    // Said once it matters: a tenth of the room taken.
    ...(storage.limitBytes !== null && storage.bytes >= storage.limitBytes / 10 ? [t("progress.storage", { used: amount("storage", storage.bytes), limit: amount("storage", storage.limitBytes) })] : []),
  ];
}

/** Shown once a run of the goal has ended: before that there is nothing to count. `inside`: it stands in a decision, as no part of the page of its own. */
export function ProgressNote(props: { task: Task; inside?: boolean }): JSX.Element {
  const ran = (): boolean => props.task.attempts.some((attempt) => attempt.finishedAt !== null);
  // "No evidence, nothing new" beside steps that passed their checks says the opposite of the page: the card is left out until it has something to count.
  const silent = (): boolean => { const progress = props.task.progress; return !!progress && progress.evidence === 0 && progress.fresh === 0 && progress.criteria.total === 0 && progress.verifications.total === 0 && props.task.checks.some((check) => check.pass); };
  return (
    <Show when={ran() && !silent() && props.task.progress}>
      {(progress) => (
        <Dynamic component={props.inside ? "div" : "section"} class="rounded-card border border-rule bg-sheet px-4 py-3" aria-label={props.inside ? undefined : t("progress.title")} data-testid="progress">
          <p class="mb-1 t-text font-semibold text-ink-2" title={t("progress.help")}>{t("progress.title")}</p>
          <ul class="flex flex-wrap gap-x-5 gap-y-1"><For each={lines(progress())}>{(line) => <li class="t-text text-ink tabular">{line}</li>}</For></ul>
          <Show when={progress().tokensSinceEvidence > 0}><Disclosure class="mt-1"><p class="t-meta text-ink-3 tabular">{t("progress.tokens", { tokens: count(progress().tokensSinceEvidence) })}</p></Disclosure></Show>
        </Dynamic>
      )}
    </Show>
  );
}
