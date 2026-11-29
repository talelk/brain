import { For, Show, type JSX } from "solid-js";
import type { VerificationRow } from "@brain/contracts";
import { t } from "../i18n";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";

/** What a check Brain made by code looked up or ran, one row each: passed or failed, and the end of what was printed. */
export function Verifications(props: { rows: readonly VerificationRow[] }): JSX.Element {
  return (
    <ul class="mt-2 flex flex-col gap-1.5" aria-label={t("verification.title")}>
      <For each={props.rows}>
        {(row) => (
          <li class="rounded-card border border-rule px-3 py-2" data-testid="verification">
            <p class="flex items-center gap-2 t-text">
              <Icon name={row.pass ? "lucide-circle-check" : "lucide-circle-x"} class={`size-4 ${row.pass ? "text-ok" : "text-bad"}`} />
              <span class="sr-only">{t(row.pass ? "verification.passed" : "verification.failed")}</span>
              <span class="text-ink-2">{t(`verification.${row.kind}`)}</span>
              <Show when={row.exit !== undefined && !row.pass}><span class="ms-auto whitespace-nowrap t-meta font-semibold text-bad">{t("verification.exit", { code: row.exit ?? 0 })}</span></Show>
            </p>
            {/* A command may be long: it has the row's whole width, and wraps where it must. */}
            <code class="t-code code-ltr mt-1 block min-w-0 whitespace-pre-wrap break-words text-ink" dir="ltr">{row.name}</code>
            <Show when={row.tail}>
              <Disclosure class="mt-0.5" open={!row.pass} summary={<span class="t-meta font-medium">{t("verification.output")}</span>}>
                <pre class="t-code code-ltr max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-control bg-wash px-2.5 py-2 text-ink" dir="ltr" tabindex="0">{row.tail}</pre>
              </Disclosure>
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}
