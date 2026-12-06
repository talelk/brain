import { createEffect, createSignal, For, lazy, Show, Suspense, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Task } from "@brain/contracts";
import { ApiFailure, useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { hasEnded, needsOf } from "../lib/progress";
import { mayDecide } from "../lib/model";
import { drafts } from "../interaction/drafts";
import { Icon } from "./ui/Icon";
import { Failure, Loading } from "./ui/states";

/**
 * The foot of a goal's thread (docs/model.md, "The conversation of a goal"): the questions put to the goal and Brain's answers, with the composer
 * that asks them, which stays at the foot of the thread ("Context: this goal"). The page of a goal asks for no chat code: a goal nobody asked
 * about shows this light composer, which is Brain's own, and the conversation (the chat library's chunk) comes when the goal has questions or a
 * person asks the first one, and takes the words typed here. When the chunk cannot be had the composer comes back with its words.
 */
const Conversation = lazy(() => import("../interaction/entry").then(
  (chunk) => ({ default: (props: Shown) => <chunk.Conversation goal={props.goal} record={props.record} start={props.start} focus={props.focus} /> }),
  () => ({ default: (props: Shown) => <Failure error={new ApiFailure("NETWORK", "")} retry={props.onBack} /> }),
));
interface Shown { readonly goal: string; readonly record: Task; readonly start: string | undefined; readonly focus: boolean; readonly onBack: () => void }

/** The composer before the conversation is there. */
function Light(props: { record: Task; onAsk: (words: string | undefined) => void }): JSX.Element {
  const place = usePlace();
  const [text, setText] = createSignal(drafts.get(props.record.id) ?? "");
  createEffect(() => { drafts.set(props.record.id, text()); });
  const starters = (): readonly string[] => (hasEnded(props.record) ? (["ask.ended.1", "ask.ended.2", "ask.ended.3"] as const) : (["ask.open.1", "ask.open.2", "ask.open.3"] as const)).map((key) => t(key));
  let box: HTMLTextAreaElement | undefined;
  const send = (): void => { const words = text().trim(); if (words !== "") props.onAsk(words); };
  return (
    <Show when={place.can("member")} fallback={<p class="t-meta text-ink-3" data-testid="ask-viewer">{t("ask.viewer")}</p>}>
      <div class="flex flex-col gap-3">
        <div class="flex flex-col gap-1 rounded-card border border-dashed border-rule-2 px-4 py-3">
          <p class="t-text font-semibold text-ink">{t("ask.empty")}</p>
          <p class="t-text text-ink-2">{t("ask.hint")}</p>
        </div>
        <div class="flex flex-wrap gap-2" role="group" aria-label={t("ask.starters")}>
          <For each={starters()}>{(words) => <Button type="button" variant="outline" size="sm" onClick={() => { setText(words); queueMicrotask(() => box?.focus()); }}>{words}</Button>}</For>
        </div>
      </div>
      <div class="composer-dock">
        <form class="composer" data-testid="ask-form" onSubmit={(event) => { event.preventDefault(); send(); }}>
          <textarea ref={(element) => { box = element; }} aria-label={t("ask.label")} placeholder={t("ask.placeholder")} rows={1} maxlength={2000} value={text()} data-testid="ask-input" dir="auto" class="t-read"
            onInput={(event) => setText(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); } }} />
          <div class="composer-foot">
            <span class="context-chip"><Icon name="lucide-target" class="size-3" />{t("ask.context")}</span>
            <Button type="button" variant="ghost" size="sm" iconLeft="lucide-paperclip" onClick={() => props.onAsk(undefined)}><span class="max-sm:sr-only">{t("ask.attach")}</span></Button>
            <p class="min-w-0 flex-1 t-meta text-ink-3 max-sm:hidden">{t("ask.keys")}</p>
            <Button type="submit" variant="solid" theme="blue" size="md" class="ms-auto" iconLeft="lucide-arrow-up" disabled={text().trim() === ""}>{t("ask.send")}</Button>
          </div>
        </form>
      </div>
    </Show>
  );
}

export function GoalAsk(props: { record: Task }): JSX.Element {
  const place = usePlace();
  /** Whether anyone asked this goal anything: one row is enough to know. */
  const asked = useQuery("tasks.list", () => ({ workspaceId: place.id(), about: props.record.id, limit: 1 }));
  /** What the person did in the light composer: asked (with the words) or opened the full composer (without). */
  const [engaged, setEngaged] = createSignal<{ readonly start: string | undefined } | undefined>();
  /** A goal that waits for this person has its conversation drawn at once: the pause that leads to the decision is the conversation's. */
  const waits = (): boolean => needsOf(props.record).some((task) => task.needs !== null && mayDecide(place.summary().role, task.needs, props.record));
  const open = (): boolean => engaged() !== undefined || waits() || (asked.data()?.tasks.length ?? 0) > 0;
  const ask = (words: string | undefined): void => { if (words !== undefined) drafts.delete(props.record.id); setEngaged({ start: words }); };
  return (
    // Its parts stand in the column of the thread itself (`contents`), so that the composer stays at the foot of the whole thread, not of this part.
    <div class="contents">
      <Show when={open()} fallback={<Show when={!asked.error()} fallback={<Failure error={asked.error()} retry={asked.refetch} />}><Light record={props.record} onAsk={ask} /></Show>}>
        <Suspense fallback={<Loading shape="lines" />}>
          <Conversation goal={props.record.id} record={props.record} start={engaged()?.start} focus={engaged() !== undefined && engaged()?.start === undefined} onBack={() => setEngaged(undefined)} />
        </Suspense>
      </Show>
    </div>
  );
}
