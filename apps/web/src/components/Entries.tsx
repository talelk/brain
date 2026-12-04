import { createSignal, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import type { AttemptEvent, Effect } from "@brain/contracts";
import { entriesWithAnswers, type Entry } from "../lib/transcript";
import { Keyed } from "./bits";
import { DiagnosticLine, RunCall, SavedMark } from "./Call";
import { Markdown } from "./Markdown";

/**
 * The entries of a run: its words, its calls with their answers and its save points (docs/model.md, "The page of a goal"). The chat library's
 * components draw them (docs/architecture.md, "The interaction layer"), and its chunk is asked for when the browser is idle after the page is
 * drawn, never in the way of it. Until it is there, and for good if it cannot be had, the same entries are drawn here with the same Markdown,
 * the same call cards and the same marks, so the page loses nothing and keeps its shape when the library arrives.
 */

type Shape =
  | { readonly is: "words"; readonly text: string }
  | { readonly is: "quiet"; readonly text: string }
  | { readonly is: "saved"; readonly at: number }
  | { readonly is: "call"; readonly name: string; readonly native: boolean; readonly effect?: Effect | undefined; readonly input: unknown; readonly answer?: { readonly outcome: string; readonly output: unknown } | undefined };

/** What an entry is, with the answer of its call. */
function shapeOf({ event, answer }: Entry): Shape | undefined {
  if (event.kind === "text") return { is: event.channel === "assistant" ? "words" : "quiet", text: event.text };
  if (event.kind === "savepoint") return { is: "saved", at: event.at };
  if (event.kind !== "tool.call" && event.kind !== "native.call") return undefined;
  const found = answer?.kind === "tool.result" ? { outcome: answer.outcome, output: answer.output } : answer?.kind === "native.result" ? { outcome: answer.ok ? "succeeded" : "failed", output: answer.output } : undefined;
  return event.kind === "native.call" ? { is: "call", name: event.name, native: true, input: event.input, answer: found } : { is: "call", name: event.tool, native: false, effect: event.effect, input: event.input, answer: found };
}

/** One entry: the words, a call with its answer, a save point, a line the engine wrote for itself. */
function Line(props: { shape: Shape }): JSX.Element {
  return (
    <Switch>
      <Match when={props.shape.is === "words" && props.shape}>{(one) => <Markdown text={(one() as { text: string }).text} class="t-text text-ink" plainLinks />}</Match>
      <Match when={props.shape.is === "quiet" && props.shape}>{(one) => <DiagnosticLine text={(one() as { text: string }).text} />}</Match>
      <Match when={props.shape.is === "saved" && props.shape}>{(one) => <SavedMark at={(one() as { at: number }).at} />}</Match>
      <Match when={props.shape.is === "call" && props.shape}>{(one) => { const call = (): Extract<Shape, { is: "call" }> => one() as Extract<Shape, { is: "call" }>; return <RunCall name={call().name} native={call().native} effect={call().effect} input={call().input} answer={call().answer} />; }}</Match>
    </Switch>
  );
}

function LightEntries(props: { events: readonly AttemptEvent[]; draft?: string | undefined }): JSX.Element {
  /** An entry keeps its place by its record's number and whether its call has its answer, so what a person opened stays open. */
  const entries = (): Entry[] => entriesWithAnswers(props.events);
  return (
    <ol class="flex flex-col gap-2.5" data-testid="said-light">
      <Keyed each={entries()} by={(entry) => `${entry.event.seq}:${entry.answer?.seq ?? ""}`}>{(entry) => <Show when={shapeOf(entry())}>{(shape) => <li class="min-w-0"><Line shape={shape()} /></li>}</Show>}</Keyed>
      <Show when={props.draft}>{(words) => <li class="min-w-0" aria-hidden="true"><p class="whitespace-pre-wrap break-words t-text text-ink draft-typing" dir="auto">{words()}</p></li>}</Show>
    </ol>
  );
}

type Run = (typeof import("../interaction/entry"))["Run"];
/** The library's chunk, once it has come; nothing for good if it could not be had. */
let chunk: Run | undefined;
let asked: Promise<void> | undefined;
const fetched = (): Promise<void> => (asked ??= import("../interaction/entry").then((loaded) => { chunk = loaded.Run; }, () => undefined));

type Idle = { requestIdleCallback?: (run: () => void, options: { timeout: number }) => number; cancelIdleCallback?: (handle: number) => void };

/** The entries of one run, drawn by the library once its chunk is there and by `LightEntries` until then. */
export function Entries(props: { attempt: string; events: readonly AttemptEvent[]; draft: string | undefined }): JSX.Element {
  const [run, setRun] = createSignal<Run | undefined>(chunk);
  onMount(() => {
    if (run()) return;
    const arrive = (): void => { void fetched().then(() => setRun(() => chunk)); };
    const idle = window as Idle;
    const handle = idle.requestIdleCallback ? idle.requestIdleCallback(arrive, { timeout: 1500 }) : window.setTimeout(arrive, 300);
    onCleanup(() => { if (idle.requestIdleCallback) idle.cancelIdleCallback?.(handle); else clearTimeout(handle); });
  });
  return <Show when={run()} keyed fallback={<LightEntries events={props.events} draft={props.draft} />}>{(Library) => <Library attempt={props.attempt} events={props.events} draft={props.draft} />}</Show>;
}
