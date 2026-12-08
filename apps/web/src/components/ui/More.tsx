import { Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import { t } from "../../i18n";
import type { Paged, PagedQuery } from "../../data/paged";

/** The line under a list read a page at a time: how many are shown of how many, and the button for the next page. */
export function More<T extends PagedQuery>(props: { feed: Paged<T>; shown: number; total: number }): JSX.Element {
  return (
    <Show when={props.feed.hasMore() || props.shown < props.total}>
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p class="t-meta text-ink-3" role="status">{t("memory.found", { n: props.shown, total: props.total })}</p>
        <Show when={props.feed.hasMore()}><Button variant="outline" size="md" loading={props.feed.busy()} data-more onClick={() => props.feed.loadMore()}>{t("files.more")}</Button></Show>
      </div>
    </Show>
  );
}
