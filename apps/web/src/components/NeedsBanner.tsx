import { For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { TaskSummary } from "@brain/contracts";
import { t, tn } from "../i18n";
import { Icon } from "./ui/Icon";
import { NeedsMark } from "./ui/StateWord";

/** On Home, that decisions wait: how many, the first goals, and the way to the Inbox where they are taken. Nothing when none wait. */
export function NeedsBanner(props: { total: number; tasks: readonly TaskSummary[]; href: string }): JSX.Element {
  const titles = (): string[] => [...new Set(props.tasks.map((task) => task.goalTitle))].slice(0, 3);
  return (
    <Show when={props.total > 0}>
      <A href={props.href} class="enter flex min-h-14 items-center gap-3 rounded-card border border-(--needs-line) bg-sheet px-4 py-3 transition-colors hover:bg-needs-soft" data-testid="needs-banner">
        <NeedsMark />
        <span class="min-w-0 flex-1">
          <span class="block t-text font-semibold text-needs-text">{tn("today.needs.count", props.total)}</span>
          <span class="flex min-w-0 flex-wrap gap-x-3 t-text text-ink-2"><For each={titles()}>{(title) => <bdi class="max-w-64 truncate">{title}</bdi>}</For></span>
        </span>
        <span class="inline-flex shrink-0 items-center gap-1 t-text font-medium text-ink"><span class="max-sm:sr-only">{t("inbox.open")}</span><Icon name="lucide-arrow-right" class="size-4 rtl:rotate-180" /></span>
      </A>
    </Show>
  );
}
