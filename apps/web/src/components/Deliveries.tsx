import { For, Show, type JSX } from "solid-js";
import { Section } from "@talelk/newui-organisms";
import type { DeliveryHealth } from "@brain/contracts";
import { t, tn } from "../i18n";
import { ago, count, dateTime } from "../lib/format";
import { said } from "../lib/said";
import { Sign } from "./bits";

/** The most waiting events the Governor counts: that many means that many or more. */
const COUNTED = 1000;

/** What the workspace's Teams channel and webhook are still to be sent, and why the last try failed. Nothing when it names neither. */
export function Deliveries(props: { deliveries: readonly DeliveryHealth[]; /** The channels whose secret is not set, as readiness says. */ unset: ReadonlySet<string> }): JSX.Element {
  return (
    <Show when={props.deliveries.length > 0}>
      <Section title={t("health.deliveries")} description={t("health.deliveries.aside")} headingLevel={2}>
        <ul class="rounded-card border border-rule bg-sheet px-4" data-testid="deliveries">
          <For each={props.deliveries}>
            {(delivery) => (
              <li class="border-b border-rule py-3 last:border-b-0">
                <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <p class="min-w-0 flex-1 basis-32 t-text font-semibold text-ink">{t(`health.delivery.${delivery.channel}`)}</p>
                  {/* A channel with no secret delivers nothing, whether or not a try has failed yet. */}
                  <Sign ok={delivery.lastError === null && !props.unset.has(delivery.channel)} yes={t("health.delivery.ok")} no={t(props.unset.has(delivery.channel) ? "health.delivery.unset" : "health.delivery.failing")} />
                  <span class="t-text text-ink-2">{delivery.waiting === 0 ? t("health.delivery.none") : tn("health.delivery.waiting", delivery.waiting, { n: delivery.waiting >= COUNTED ? `${count(COUNTED)}+` : count(delivery.waiting) })}</span>
                </div>
                <Show when={delivery.lastError}>
                  <p class="mt-1 t-text text-ink-2">{t("health.delivery.error", { error: said(delivery.lastError ?? "") })}</p>
                </Show>
                <Show when={delivery.nextTryAt}>
                  <p class="t-meta text-ink-3">{t("health.delivery.retry", { since: ago(delivery.failingSince ?? 0), next: dateTime(delivery.nextTryAt ?? 0) })}</p>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Section>
    </Show>
  );
}
