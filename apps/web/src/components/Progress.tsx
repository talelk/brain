import { For, Show, type JSX } from "solid-js";
import type { GoalProgress, Task } from "@brain/contracts";
import { t, tn } from "../i18n";
import { amount } from "../lib/amounts";
import { count } from "../lib/format";

/** Where an open goal stands, counted from what its runs left (docs/model.md, "Progress"), never from what an agent says. */
function lines(progress: GoalProgress): string[] {
  const { criteria, verifications, evidence, fresh, tokensSinceEvidence, storage } = progress;
  return [
    ...(criteria.total > 0 ? [t("proof.criteria", { met: criteria.met, total: criteria.total })] : []),
    ...(verifications.total > 0 ? [t("proof.verifications", { passing: verifications.passing, total: verifications.total })] : []),
    tn("progress.evidence", evidence),
    fresh > 0 ? tn("progress.fresh", fresh) : t("progress.fresh.none"),
    ...(tokensSinceEvidence > 0 ? [t("progress.tokens", { tokens: count(tokensSinceEvidence) })] : []),
    // Said once it matters: a tenth of the room taken.
    ...(storage.limitBytes !== null && storage.bytes >= storage.limitBytes / 10 ? [t("progress.storage", { used: amount("storage", storage.bytes), limit: amount("storage", storage.limitBytes) })] : []),
  ];
}

/** Shown once a run of the goal has ended: before that there is nothing to count. */
export function ProgressNote(props: { task: Task }): JSX.Element {
  const ran = (): boolean => props.task.attempts.some((attempt) => attempt.finishedAt !== null);
  return (
    <Show when={ran() && props.task.progress}>
      {(progress) => (
        <section class="mb-4 rounded-card border border-rule bg-sheet px-4 py-3" aria-label={t("progress.title")} data-testid="progress">
          <p class="mb-1 t-text font-semibold text-ink-2" title={t("progress.help")}>{t("progress.title")}</p>
          <ul class="flex flex-wrap gap-x-5 gap-y-1"><For each={lines(progress())}>{(line) => <li class="t-text text-ink tabular-nums">{line}</li>}</For></ul>
        </section>
      )}
    </Show>
  );
}
