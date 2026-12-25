import type { JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { DailyDigest } from "@brain/contracts";
import { t, tn } from "../i18n";
import { money } from "../lib/format";
import { Icon } from "./ui/Icon";

/**
 * The person's daily digest at the head of the Inbox (docs/model.md, "The daily digest"): what came of the day before, in the workspaces where
 * they decide, and what waits for them now. It is turned off in the profile.
 */
export function Digest(props: { digest: DailyDigest }): JSX.Element {
  const facts = (): string[] => [
    tn("digest.finished", props.digest.finished), tn("digest.failed", props.digest.failed),
    ...(props.digest.learned > 0 ? [tn("digest.learned", props.digest.learned)] : []),
    // Nothing priced says nothing of what the day cost.
    ...(props.digest.microUsd > 0 ? [t("digest.cost", { cost: money(props.digest.microUsd) })] : []),
  ];
  return (
    <section class="mb-4 flex items-start gap-3 rounded-card border border-rule bg-sheet px-4 py-3" aria-labelledby="digest-title" data-testid="digest">
      <Icon name="lucide-sunrise" class="mt-0.5 size-5 shrink-0 text-ink-3" />
      <div class="min-w-0 flex-1">
        <h2 id="digest-title" class="t-text font-semibold text-ink">{t("digest.title")}</h2>
        <p class="t-text text-ink-2">{facts().join(" · ")}</p>
        <p class="t-meta text-ink-3">
          {/* When nothing waits, the Inbox's own empty state says so below. */}
          {props.digest.waiting === 0 ? "" : `${tn("digest.waiting", props.digest.waiting)} `}<A class="link" href="/profile#digest">{t("digest.off")}</A>
        </p>
      </div>
    </section>
  );
}
