import type { JSX } from "solid-js";
import type { OverviewHealth } from "@brain/contracts";
import { t } from "../i18n";
import { knownSentence } from "../lib/said";
import { Icon } from "./ui/Icon";

/** Runners, models and the record of this Brain as a whole; only an instance admin sees it. Only the verified record is green. */
export function HealthStrip(props: { health: OverviewHealth }): JSX.Element {
  const cell = (ok: boolean | null, label: string, value: string, hint: string, verified = false): JSX.Element => (
    <div class="flex items-start gap-2.5 bg-sheet px-4 py-3">
      <Icon name={ok === null ? "lucide-circle-dashed" : !ok ? "lucide-circle-x" : verified ? "lucide-badge-check" : "lucide-circle-check"} class={`mt-0.5 size-4 ${ok === null ? "text-ink-3" : !ok ? "text-bad" : verified ? "text-ok" : "text-ink-2"}`} />
      <div class="min-w-0"><p class="t-meta text-ink-3">{label}</p><p class="t-head tabular-nums text-ink">{value}</p><p class="t-meta text-ink-3">{hint}</p></div>
    </div>
  );
  const h = (): OverviewHealth => props.health;
  /** What the verifier found where Brain has words for it; the plain sentence otherwise, the detail standing on Health under Details. */
  const problem = (): string => { const found = h().auditProblem; return found === null ? t("instance.health.audit.hint") : (knownSentence(found) ?? t("ready.record")); };
  return (
    <div class="grid gap-px overflow-hidden rounded-card border border-rule bg-rule sm:grid-cols-3" role="group" aria-label={t("instance.health")}>
      {cell(h().runnersTotal === 0 ? false : h().runnersOnline > 0, t("instance.health.runners"), `${h().runnersOnline} / ${h().runnersTotal}`, t("instance.health.runners.hint"))}
      {cell(h().modelsTotal === 0 ? null : h().modelsReachable === h().modelsTotal, t("instance.health.models"), h().modelsTotal === 0 ? "—" : `${h().modelsReachable} / ${h().modelsTotal}`, t("instance.health.models.hint"))}
      {cell(h().auditProblem === null, t("instance.health.audit"), h().auditProblem === null ? t("health.audit.ok") : t("health.audit.problem"), problem(), true)}
    </div>
  );
}
