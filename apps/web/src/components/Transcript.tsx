import { For, createEffect, createMemo, createSignal, lazy, on, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, AttemptEvent, Task } from "@brain/contracts";
import { useTranscript } from "../data/transcript";
import { t } from "../i18n";
import { count, isolate, money, show } from "../lib/format";
import { costOf, entriesOf } from "../lib/transcript";
import { Keyed } from "./bits";
import { Icon } from "./ui/Icon";
import { Failure, Loading } from "./ui/states";

/**
 * What the attempts under way say and do, read from the record as it grows (docs/model.md, "The page of a goal"): messages as text, a tool's
 * call as a card, a save point as a mark. It reads and never writes: closing the page changes nothing about the work, and an opened page
 * rebuilds the same view from the record.
 */

/**
 * The entries of a run are drawn by the chat library's components, which come in a chunk of their own the first time a run is shown
 * (docs/architecture.md, "The interaction layer"). Until the chunk is there, and for good if it cannot be had, the words and the calls are
 * listed as plain lines: nothing waits for the library to be read.
 */
export function LightEntries(props: { events: readonly AttemptEvent[]; draft?: string | undefined }): JSX.Element {
  return (
    <ol class="flex flex-col gap-2.5" data-testid="said-light">
      <For each={entriesOf(props.events)}>
        {(event) => (
          <li class="min-w-0">
            <Show when={event.kind === "text"}><p class="whitespace-pre-wrap break-words t-text text-ink" dir="auto">{event.kind === "text" ? event.text : ""}</p></Show>
            <Show when={event.kind === "tool.call" || event.kind === "native.call"}>
              <p class="flex min-w-0 gap-2 t-meta text-ink-3"><code class="t-code code-ltr shrink-0 font-medium text-ink">{event.kind === "tool.call" ? event.tool : event.kind === "native.call" ? event.name : ""}</code><span class="min-w-0 truncate">{show(event.kind === "tool.call" || event.kind === "native.call" ? event.input : null).replace(/\s+/gu, " ").slice(0, 80)}</span></p>
            </Show>
          </li>
        )}
      </For>
      <Show when={props.draft}>{(words) => <li class="min-w-0" aria-hidden="true"><p class="whitespace-pre-wrap break-words t-text text-ink-2" dir="auto">{words()}</p></li>}</Show>
    </ol>
  );
}

export const Entries = lazy(() => import("../interaction/entry").then((chunk) => ({ default: chunk.Run }), () => ({ default: LightEntries as never })));

/** How many entries are listed before a person asks for earlier ones; a long run is not drawn whole. */
const SHOWN = 60;
/** At most one announcement for a screen reader in this many milliseconds: new words are said once in a while, never as a flood. */
const ANNOUNCE_MS = 8000;
/** How many runs that ended stay listed besides those under way, collapsed to their result and read when opened. */
const KEPT_ENDED = 5;

/** One attempt: while it runs, what it says as it says it; once it ended, one line with its result, the words one click away. `single`: the only run listed, so its part needs no fold of its own while it runs. */
function Run(props: { attempt: Attempt; single: boolean; onSaid: (agent: string) => void }): JSX.Element {
  const running = (): boolean => props.attempt.state === "running";
  // Whether its words are on screen: a run under way is open; one that ended is read only once a person opens it.
  // What a person chose, if they did: a run under way is open and one that ended is shut until they open it.
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const opened = (): boolean => chosen() ?? running();
  const flat = (): boolean => props.single && running();
  const transcript = useTranscript(() => props.attempt, () => flat() || opened());
  const entries = createMemo(() => entriesOf(transcript.held().events));
  const cost = createMemo(() => costOf(transcript.held().events));
  const [limit, setLimit] = createSignal(SHOWN);
  /** The events of the entries listed: from the first of the newest `limit` entries on, the answers to their calls with them. */
  const shown = createMemo(() => { const from = entries().at(-limit())?.seq; return from === undefined ? transcript.held().events : transcript.held().events.filter((event) => event.seq >= from); });
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  let box: HTMLDivElement | undefined;
  let inner: HTMLDivElement | undefined;
  let pinned = true;
  /** Whether the person is reading the newest: only then does a new entry carry the view along. */
  const nearEnd = (): boolean => !box || box.scrollHeight - box.scrollTop - box.clientHeight < 32;
  // What is drawn grows (a new entry, the message being written typed out): the view follows it while the person reads the newest.
  onMount(() => { if (typeof ResizeObserver === "undefined" || !inner) return; const watch = new ResizeObserver(() => { if (pinned && box) box.scrollTop = box.scrollHeight; }); watch.observe(inner); onCleanup(() => watch.disconnect()); });
  createEffect(on(() => entries().findLast((entry) => entry.kind === "text")?.seq, (key, before) => { if (key !== undefined && before !== undefined) props.onSaid(props.attempt.agent); }));
  const earlier = async (): Promise<void> => {
    pinned = false;
    const height = box?.scrollHeight ?? 0;
    if (entries().length <= limit()) { setLoadingOlder(true); try { await transcript.earlier(); } finally { setLoadingOlder(false); } }
    setLimit(limit() + SHOWN);
    // What came in above leaves the entry being read where it was.
    queueMicrotask(() => { if (box) box.scrollTop += box.scrollHeight - height; });
  };
  const more = (): boolean => entries().length > limit() || transcript.held().older;
  const costWords = (): string | undefined => {
    const used = cost();
    if (!used) return undefined;
    const total = running() ? "" : ".total";
    return used.microUsd > 0 ? t(`said.cost${total}` as "said.cost", { cost: money(used.microUsd) }) : used.tokens > 0 ? t(`said.tokens${total}` as "said.tokens", { tokens: count(used.tokens) }) : undefined;
  };
  const summary = (): JSX.Element => (
    <>
      <span class="font-medium text-ink">{t(running() ? "said.working" : props.attempt.failure ? "said.failed" : "said.ended", { agent: isolate(props.attempt.agent) })}</span>
      <Show when={costWords()}>{(words) => <span class="font-normal text-ink-3 tabular-nums" data-testid="said-cost">{words()}</span>}</Show>
    </>
  );
  let details: HTMLDetailsElement | undefined;
  // A run that ends folds to its result; a person who opens it again keeps it open.
  createEffect(on(running, (now, was) => { if (was && !now) { setChosen(undefined); if (details) details.open = false; } }, { defer: true }));
  const firstLine = (text: string | undefined): string | undefined => text?.split("\n").find((line) => line.trim() !== "")?.trim().slice(0, 160);
  /** What the run ended with: its result, or for one that did not finish, why. */
  const result = (): string | undefined => firstLine(props.attempt.result ?? undefined) ?? firstLine(props.attempt.failure?.detail);
  const body = (): JSX.Element => (
    <div class="mt-1.5 flex flex-col gap-2">
      <Show when={transcript.reconnecting()}><p class="t-meta text-ink-3" role="status">{t("said.reconnecting")}</p></Show>
      <Show when={transcript.failed() && !transcript.loading() && entries().length === 0}><Failure error={transcript.failed()} retry={transcript.retry} /></Show>
      {/* A later read failed while words are held: they are still shown, and the line says they may be behind. */}
      <Show when={transcript.failed() && entries().length > 0}>
        <p class="flex items-center gap-2 t-meta text-ink-3" role="status" data-testid="said-stale">{t("said.stale")} <Button variant="ghost" size="sm" onClick={transcript.retry}>{t("action.retry")}</Button></p>
      </Show>
      <Show when={!transcript.loading()} fallback={<Show when={!transcript.failed()}><Loading shape="lines" /></Show>}>
        <Show when={more()}><Button variant="ghost" size="sm" class="self-start" disabled={loadingOlder()} onClick={() => void earlier()}>{t("said.earlier")}</Button></Show>
        <Show when={entries().length > 0 || transcript.writing() !== undefined} fallback={<Show when={!transcript.failed()}><p class="t-meta text-ink-3" data-testid="said-empty">{t("said.empty")}</p></Show>}>
          {/* aria-busy while a message is being written: a reader gets the whole of it once it is recorded, not each word as it comes. */}
          <div ref={box} tabindex="0" role="region" aria-busy={transcript.writing() !== undefined ? "true" : undefined} aria-label={t("said.label", { agent: isolate(props.attempt.agent) })} class="max-h-[min(26rem,60vh)] overflow-y-auto overscroll-contain rounded-card border border-rule bg-sheet px-3.5 py-2.5 [overflow-anchor:none]"
            onScroll={() => { pinned = nearEnd(); }}>
            <div ref={inner}>
              <Suspense fallback={<LightEntries events={shown()} draft={transcript.writing()} />}>
                <Entries attempt={props.attempt.id} events={shown()} draft={transcript.writing()} />
              </Suspense>
            </div>
          </div>
        </Show>
      </Show>
    </div>
  );
  return (
    <Show when={!flat()} fallback={
      <div class="py-1.5" data-testid="said-run" data-running="">
        <p class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1 t-text">{summary()}</p>
        {body()}
      </div>
    }>
      <details ref={details} open={opened()} onToggle={(event) => setChosen(event.currentTarget.open)} class="border-b border-rule py-1.5 last:border-b-0" data-testid="said-run" data-running={running() ? "" : undefined}>
        <summary class="flex cursor-pointer list-none flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-control py-1 t-text [&::-webkit-details-marker]:hidden">
          <Icon name="lucide-chevron-right" class="details-mark size-3.5 self-center text-ink-2" />
          {summary()}
          <Show when={!running() && result()}>{(line) => <bdi class="min-w-0 truncate font-normal text-ink-3">{line()}</bdi>}</Show>
        </summary>
        {body()}
      </details>
    </Show>
  );
}

/** The attempts of a goal that work or plan: those under way first, then the latest that ended, collapsed to their result. */
export function Transcript(props: { record: Task }): JSX.Element {
  const listed = createMemo(() => props.record.attempts
    .filter((attempt) => attempt.kind === "work" || attempt.kind === "plan")
    .sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
    .filter((attempt, at) => attempt.state === "running" || at < KEPT_ENDED + props.record.attempts.filter((one) => one.state === "running").length));
  const [said, setSaid] = createSignal("");
  let last = 0;
  // Two timers: the pending announcement and the clearing of the words once said; the next announcement never cancels the clearing of the last.
  let pending: ReturnType<typeof setTimeout> | undefined;
  let clearing: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { clearTimeout(pending); clearTimeout(clearing); });
  const announce = (agent: string): void => {
    const wait = last + ANNOUNCE_MS - Date.now();
    clearTimeout(pending);
    pending = setTimeout(() => {
      last = Date.now();
      clearTimeout(clearing);
      // Cleared first and set on the next turn, so the same words said again are a change a reader hears.
      setSaid("");
      queueMicrotask(() => setSaid(t("said.announce", { agent: isolate(agent) })));
      clearing = setTimeout(() => setSaid(""), 1500);
    }, Math.max(0, wait));
  };
  return (
    <div class="flex flex-col" data-testid="said">
      <p class="sr-only" role="status" aria-live="polite">{said()}</p>
      <Keyed each={listed()} by={(attempt) => attempt.id}>{(attempt) => <Run attempt={attempt()} single={listed().length === 1} onSaid={announce} />}</Keyed>
    </div>
  );
}
