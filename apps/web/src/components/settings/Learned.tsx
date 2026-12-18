import { For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { LearnedChange } from "@brain/contracts";
import { command, useAction } from "../../data/api";
import { invalidate, offline } from "../../data/live";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { dateTime } from "../../lib/format";
import { Icon } from "../ui/Icon";
import { Failure } from "../ui/states";
import { done } from "../ui/toast";

/**
 * What Brain learned by itself (docs/model.md, "What Brain accepts by itself"): the changes it accepted where the workspace allows it, newest
 * first, each with Undo, which writes the files back as they were while nobody changed them since.
 */
export function Learned(props: { items: readonly LearnedChange[] }): JSX.Element {
  return (
    <Show when={props.items.length > 0}>
      <section class="mt-6 flex flex-col gap-3" aria-labelledby="learned-title" data-testid="learned">
        <div>
          <h3 id="learned-title" class="t-head text-ink">{t("learned.title")}</h3>
          <p class="max-w-[62ch] t-text text-ink-2">{t("learned.text")}</p>
        </div>
        <ul class="divide-y divide-rule rounded-card border border-rule bg-sheet">
          <For each={props.items}>{(item) => <Row item={item} />}</For>
        </ul>
      </section>
    </Show>
  );
}

function Row(props: { item: LearnedChange }): JSX.Element {
  const place = usePlace();
  const undo = useAction(async () => {
    const before = props.item.before;
    await command("file.write", {
      workspaceId: place.id(), message: `Undo: ${props.item.message}`.slice(0, 200),
      files: before.flatMap((file) => (file.content === null ? [] : [{ path: file.path, content: file.content }])),
      remove: before.flatMap((file) => (file.content === null ? [file.path] : [])),
    });
    invalidate(true, place.id());
    done(t("learned.undone"));
  });
  return (
    <li class="flex flex-col gap-1.5 px-4 py-3" data-testid="learned-item">
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <A href={place.to(`/tasks/${props.item.taskId}`)} class="min-w-0 flex-1 basis-60 break-words t-text font-medium text-ink hover:underline" dir="auto"><bdi>{props.item.message}</bdi></A>
        <span class="inline-flex items-center gap-1.5 whitespace-nowrap t-meta text-ok"><Icon name="lucide-badge-check" class="size-4" />{t(`proposal.verdict.${props.item.verdict}`)}</span>
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 t-meta text-ink-3">
        <time dateTime={new Date(props.item.at).toISOString()}>{dateTime(props.item.at)}</time>
        <span class="t-code code-ltr">{props.item.before.map((file) => file.path).join(", ")}</span>
        <Show when={place.can("admin")}>
          <Show when={props.item.undoable} fallback={<span>{t(props.item.undone ? "learned.wasUndone" : "learned.moved")}</span>}>
            <Button class="ms-auto" variant="outline" size="sm" iconLeft="lucide-undo-2" loading={undo.busy()} disabled={offline()} onClick={() => void undo.run()}>{t("learned.undo")}</Button>
          </Show>
        </Show>
      </div>
      <Failure error={undo.error()} />
    </li>
  );
}
