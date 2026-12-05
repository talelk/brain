import { createSignal, onMount, Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import { t } from "../i18n";
import { fetchLibrary, library } from "./chunk";

/**
 * A question's answer, drawn where the question was put (docs/model.md, "The conversation of a goal"). It is the library's chunk that follows
 * the Ask goal and types its answer out, so the chunk is asked for at once (a question is waiting on it), and until it has come the page says
 * that Brain is reading. When it cannot be had the page says so and offers what the caller gives instead (the goal's own page).
 */
export function Reply(props: { about?: string | undefined; id?: string | undefined; onInvalid?: (() => void) | undefined; record?: Task | undefined; /** Shown when the answer cannot be drawn here. */ fallback?: (() => JSX.Element) | undefined }): JSX.Element {
  const [drawn, setDrawn] = createSignal(library()?.Asked);
  const [failed, setFailed] = createSignal(false);
  onMount(() => { if (!drawn()) void fetchLibrary().then((loaded) => { if (loaded) setDrawn(() => loaded.Asked); else setFailed(true); }); });
  return (
    <Show when={drawn()} keyed fallback={
      <Show when={failed()} fallback={<p class="t-text text-ink-3" role="status" data-testid="answer-reading">{t("answer.reading")}</p>}>
        <div class="flex flex-col items-start gap-2" role="status" data-testid="answer-unavailable"><p class="t-text text-ink-2">{t("answer.unavailable")}</p>{props.fallback?.()}</div>
      </Show>
    }>
      {(Asked) => <Asked about={props.about} id={props.id} onInvalid={props.onInvalid} record={props.record} />}
    </Show>
  );
}
