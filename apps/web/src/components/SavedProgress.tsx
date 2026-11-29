import { createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import { t } from "../i18n";
import { ago, dateTime } from "../lib/format";
import { Icon } from "./ui/Icon";

/** When the work of this task that is under way (queued, offered or running) was last saved, in its round; undefined when none was. */
function savedAt(task: Task): number | undefined {
  const work = task.attempts.filter((attempt) => attempt.taskId === task.id && attempt.kind === "work");
  const rounds = new Set(work.filter((attempt) => attempt.state === "queued" || attempt.state === "offered" || attempt.state === "running").map((attempt) => attempt.round));
  const times = work.flatMap((attempt) => (rounds.has(attempt.round) && attempt.savepointAt !== null ? [attempt.savepointAt] : []));
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** For work that is under way: when its progress was last saved, so a person knows a lost runner costs only what came after. */
export function SavedProgress(props: { task: Task }): JSX.Element {
  const [now, setNow] = createSignal(Date.now());
  // The words "2 minutes ago" move on while the record does not change.
  const timer = setInterval(() => setNow(Date.now()), 30_000);
  onCleanup(() => clearInterval(timer));
  const saved = createMemo(() => savedAt(props.task));
  return (
    <Show when={saved()}>
      {(at) => (
        <p class="mb-6 flex items-start gap-2 t-text text-ink-2" data-testid="saved-progress">
          <Icon name="lucide-bookmark-check" class="mt-0.5 size-4 text-ink-3" />
          <span><time datetime={new Date(at()).toISOString()} title={dateTime(at())}>{t("saved.progress", { when: ago(at(), Math.max(now(), at())) })}</time> {t("saved.help")}</span>
        </p>
      )}
    </Show>
  );
}
