import { createMemo, Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import { t } from "../i18n";
import { useNow } from "../lib/clock";
import { ago, dateTime } from "../lib/format";
import { savedAt } from "../lib/progress";
import { Icon } from "./ui/Icon";

/** For work that is under way: when its progress was last saved, so a person knows a lost runner costs only what came after. */
export function SavedProgress(props: { task: Task; class?: string }): JSX.Element {
  // The words "2 minutes ago" move on while the record does not change.
  const now = useNow(30_000);
  const saved = createMemo(() => savedAt(props.task));
  return (
    <Show when={saved()}>
      {(at) => (
        <p class={`flex items-start gap-2 t-text text-ink-2 ${props.class ?? ""}`} data-testid="saved-progress">
          <Icon name="lucide-bookmark-check" class="mt-0.5 size-4 shrink-0 text-ink-3" />
          <span><time datetime={new Date(at()).toISOString()} title={dateTime(at())}>{t("saved.progress", { when: ago(at(), Math.max(now(), at())) })}</time> {t("saved.help")}</span>
        </p>
      )}
    </Show>
  );
}
