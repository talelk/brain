import { createEffect, createMemo, createSignal, on, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, Task } from "@brain/contracts";
import { useTranscript } from "../data/transcript";
import { t } from "../i18n";
import { count, dateTime, isolate, money, show } from "../lib/format";
import { costOf, said, type Said } from "../lib/transcript";
import { Call } from "./Evidence";
import { Markdown } from "./Markdown";
import { Keyed } from "./bits";
import { Icon } from "./ui/Icon";
import { Failure, Loading } from "./ui/states";

/**
 * What the attempts under way say and do, read from the record as it grows (docs/model.md, "The page of a goal"): messages as text, a tool's
 * call as a card, a save point as a mark. It reads and never writes: closing the page changes nothing about the work, and an opened page
 * rebuilds the same view from the record.
 */

/** How many entries are listed before a person asks for earlier ones; a long run is not drawn whole. */
const SHOWN = 60;
/** At most one announcement for a screen reader in this many milliseconds: new words are said once in a while, never as a flood. */
const ANNOUNCE_MS = 8000;
/** How many runs that ended stay listed besides those under way, collapsed to their result and read when opened. */
const KEPT_ENDED = 5;

/** The draft reaches the screen at the pace words are read: what has come is caught up with in a few frames, not all at once (and at once for a person who asked for less motion). */
function typed(target: Accessor<string | undefined>): Accessor<string | undefined> {
  const [count, setCount] = createSignal(0);
  const calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  let frame = 0;
  const step = (): void => {
    frame = 0;
    const whole = target()?.length ?? 0;
    const gap = whole - count();
    if (gap <= 0) return;
    setCount(count() + Math.max(1, Math.ceil(gap / 12)));
    frame = requestAnimationFrame(step);
  };
  createEffect(() => {
    const whole = target();
    // A text that is not the continuation of the one shown (a new message) starts over.
    if (whole === undefined || whole.length < count()) setCount(0);
    if (whole === undefined) return;
    if (calm) setCount(whole.length);
    else if (!frame) frame = requestAnimationFrame(step);
  });
  onCleanup(() => cancelAnimationFrame(frame));
  return () => {
    const whole = target();
    if (whole === undefined) return undefined;
    const at = Math.min(count(), whole.length);
    // Never between the halves of a character made of two.
    const cut = at > 0 && at < whole.length && whole.charCodeAt(at - 1) >= 0xd800 && whole.charCodeAt(at - 1) < 0xdc00 ? at - 1 : at;
    return whole.slice(0, cut);
  };
}

const toneOf = (entry: Extract<Said, { kind: "call" }>): { readonly label: string; readonly tone: string } => {
  const answer = entry.answer;
  if (!answer) return { label: t("outcome.pending"), tone: "text-ink-3" };
  if (answer.outcome) return { label: t(`outcome.${answer.outcome}`), tone: answer.outcome === "succeeded" ? "text-ink-2" : answer.outcome === "failed" || answer.outcome === "rejected" ? "text-bad" : "text-needs-text" };
  return answer.ok ? { label: t("outcome.succeeded"), tone: "text-ink-2" } : { label: t("outcome.failed"), tone: "text-bad" };
};

function Entry(props: { entry: Said }): JSX.Element {
  const entry = (): Said => props.entry;
  const call = (): Extract<Said, { kind: "call" }> | undefined => (entry().kind === "call" ? (entry() as Extract<Said, { kind: "call" }>) : undefined);
  const text = (): Extract<Said, { kind: "said" }> | undefined => (entry().kind === "said" ? (entry() as Extract<Said, { kind: "said" }>) : undefined);
  return (
    <li class="min-w-0" data-testid="said-entry" data-kind={entry().kind}>
      <Show when={text()}>
        {(said) => (
          <Show when={said().channel === "assistant"} fallback={<p class="whitespace-pre-wrap break-words t-meta text-ink-3" dir="auto">{said().text}</p>}>
            <Markdown text={said().text} class="t-text text-ink" plainLinks />
          </Show>
        )}
      </Show>
      <Show when={call()}>
        {(one) => (
          <Call name={one().name} tool={one().effect ? one().name : undefined} meta={one().effect ? t(`effect.${one().effect as "read"}`) : show(one().input).replace(/\s+/gu, " ").slice(0, 80)} outcome={toneOf(one()).label} tone={toneOf(one()).tone}
            input={show(one().input)} output={one().answer ? show(one().answer?.output) : null} />
        )}
      </Show>
      <Show when={entry().kind === "saved"}>
        <p class="flex items-center gap-1.5 t-meta text-ink-3"><Icon name="lucide-check" class="size-3.5" />{t("said.saved")} <span class="tabular-nums">{dateTime(entry().at)}</span></p>
      </Show>
    </li>
  );
}

/** One attempt: while it runs, what it says as it says it; once it ended, one line with its result, the words one click away. `single`: the only run listed, so its part needs no fold of its own while it runs. */
function Run(props: { attempt: Attempt; single: boolean; onSaid: (agent: string) => void }): JSX.Element {
  const running = (): boolean => props.attempt.state === "running";
  // Whether its words are on screen: a run under way is open; one that ended is read only once a person opens it.
  // What a person chose, if they did: a run under way is open and one that ended is shut until they open it.
  const [chosen, setChosen] = createSignal<boolean | undefined>(undefined);
  const opened = (): boolean => chosen() ?? running();
  const flat = (): boolean => props.single && running();
  const transcript = useTranscript(() => props.attempt, () => flat() || opened());
  const entries = createMemo(() => said(transcript.held().events));
  const cost = createMemo(() => costOf(transcript.held().events));
  const drafted = typed(transcript.writing);
  const [limit, setLimit] = createSignal(SHOWN);
  const shown = createMemo(() => entries().slice(-limit()));
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  let box: HTMLDivElement | undefined;
  let pinned = true;
  /** Whether the person is reading the newest: only then does a new entry carry the view along. */
  const nearEnd = (): boolean => !box || box.scrollHeight - box.scrollTop - box.clientHeight < 32;
  createEffect(on(() => [shown().at(-1)?.key, drafted()?.length], () => { if (pinned && box) box.scrollTop = box.scrollHeight; }));
  createEffect(on(() => entries().findLast((entry) => entry.kind === "said")?.key, (key, before) => { if (key !== undefined && before !== undefined) props.onSaid(props.attempt.agent); }));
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
          <div ref={box} tabindex="0" role="region" aria-busy={drafted() !== undefined ? "true" : undefined} aria-label={t("said.label", { agent: isolate(props.attempt.agent) })} class="max-h-[min(26rem,60vh)] overflow-y-auto overscroll-contain rounded-card border border-rule bg-sheet px-3.5 py-2.5 [overflow-anchor:none]"
            onScroll={() => { pinned = nearEnd(); }}>
            <ol class="flex flex-col gap-2.5">
              <Keyed each={shown()} by={(entry) => entry.key}>{(entry) => <Entry entry={entry()} />}</Keyed>
              {/* The message being written: only on screen, never kept, plain text (what kind of message it is, and so how it reads, is known when it is recorded); the record's own message takes its place when it ends. */}
              <Show when={drafted()}>{(words) => <li class="min-w-0" data-testid="said-draft" aria-hidden="true"><p class="whitespace-pre-wrap break-words t-text text-ink draft-typing" dir="auto">{words()}</p></li>}</Show>
            </ol>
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
