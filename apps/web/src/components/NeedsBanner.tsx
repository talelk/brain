import { For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { InboxItem } from "@brain/contracts";
import { t, tn } from "../i18n";
import { itemTitle } from "../lib/inbox";
import { askedText } from "./bits";
import { Icon } from "./ui/Icon";
import { NeedsMark } from "./ui/StateWord";

/** On Home, that decisions wait: how many, the two most urgent, and the way to the Inbox where they are taken. Nothing when none wait. */
export function NeedsBanner(props: { total: number; items: readonly InboxItem[]; href: string }): JSX.Element {
  return (
    <Show when={props.total > 0}>
      <div class="enter overflow-hidden rounded-card border border-(--needs-line) bg-sheet" data-testid="needs-banner">
        <A href={props.href} class="flex min-h-12 items-center gap-3 px-4 py-2.5 transition-colors hover:bg-needs-soft" end>
          <NeedsMark />
          <span class="min-w-0 flex-1 t-text font-semibold text-needs-text">{tn("today.needs.count", props.total)}</span>
          <span class="inline-flex shrink-0 items-center gap-1 t-text font-medium text-ink"><span class="max-sm:sr-only">{t("inbox.open")}</span><Icon name="lucide-arrow-right" class="size-4 rtl:rotate-180" /></span>
        </A>
        <ul>
          <For each={props.items.slice(0, 2)}>
            {(item) => (
              <li class="border-t border-rule">
                <A href={`${props.href}?item=${encodeURIComponent(item.key)}`} class="flex min-h-11 flex-wrap items-center gap-x-3 px-4 py-2 ps-11 t-text transition-colors hover:bg-wash">
                  <span class="font-medium text-ink">{item.kind === "memory" ? t("need.memory") : item.task ? askedText(item.task, item.approval) : ""}</span>
                  <bdi class="min-w-0 flex-1 basis-40 truncate text-ink-2">{itemTitle(item)}</bdi>
                </A>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
