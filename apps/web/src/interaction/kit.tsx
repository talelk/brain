import { useSearchParams } from "@solidjs/router";
import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext, type Accessor, type Component, type JSX } from "solid-js";
import { Match, Show, Switch } from "solid-js";
import type { AttemptDraft, AttemptEvent, Effect, Task } from "@brain/contracts";
import { t } from "../i18n";
import { dateTime, show } from "../lib/format";
import { Call } from "../components/Evidence";
import { Markdown } from "../components/Markdown";
import { Keyed } from "../components/bits";
import { Icon } from "../components/ui/Icon";
import { NeedsMark } from "../components/ui/StateWord";
import { Button } from "@talelk/newui-atoms";
import { say } from "./strings";
import { StreamProcessor, useChat, type MessagePart, type SubscribeConnectionAdapter, type UIMessage } from "./library";
import { createChatUI } from "./library-ui";
import { runChunks, type CallMeta } from "./projection";
import { answered, isPresentation, Proposal, proposedText, ShowButton, type Presentation, type ToolPart } from "./cards";

/**
 * The one kit of the interaction layer (docs/architecture.md, "The interaction layer"): the chat library's own components (`createChatUI`:
 * the layout, the message, and a widget for each kind of part, each tool and each interrupt) filled with Brain's renderers. The library
 * decides which widget draws a part; Brain's components draw it, from the record Brain projected, and never what a model wrote as markup. The
 * page "As it works" and the conversation of a goal are drawn with this kit, so there is one renderer of a run, of a tool call and of a
 * proposal. Nothing in it reads or writes anything: a press on a card is passed to the page that has the means to act on it.
 */

/** The tone of the word that says how a call came out. */
const OUTCOME_TONE: Record<string, string> = { succeeded: "text-ink-2", failed: "text-bad", rejected: "text-bad", held: "text-needs-text", pending: "text-ink-3" };

type ActivityPart = Extract<MessagePart, { type: "activity" }>;

const metaOf = (part: ToolPart): CallMeta => ((part as { metadata?: CallMeta }).metadata ?? {});

/** What a person's press on a card hands to the page: the page holds the means to open a view. */
interface Turn {
  readonly record: Task;
  /** When the question that proposed a direction was put: a direction given before it is not this one. */
  readonly since: number;
  /** Who asked, when it was not the person looking: only the asker sends what a question proposed. */
  readonly asker: string | undefined;
  /** A later question came after the one that proposed it. */
  readonly old: boolean;
  readonly onShow: (presentation: Presentation) => void;
  readonly onAnswer: (part: ToolPart) => void;
}
/** The turn of the conversation a part is drawn in; none for a run. */
const TurnContext = createContext<Turn>();
export const TurnScope = TurnContext.Provider;

/** Whether the message a part belongs to is the one being written (it is plain text, never kept, and typed out). */
const WritingContext = createContext(false);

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

/** The words of a message: Markdown through Brain's own sanitising component (links in agent text are shown as label and address, never clickable), or, while being written, plain text. */
const TextWidget: Component<{ part: Extract<MessagePart, { type: "text" }> }> = (props) => {
  const writing = useContext(WritingContext);
  const words = typed(() => (writing ? props.part.content : undefined));
  return (
    <Show when={writing} fallback={<Markdown text={props.part.content} class="t-text text-ink" plainLinks />}>
      {/* The message being written: only on screen, never kept, plain text (what kind of message it is, and so how it reads, is known when it is recorded); the record's own message takes its place when it ends. */}
      <p class="whitespace-pre-wrap break-words t-text text-ink draft-typing" dir="auto">{words() ?? ""}</p>
    </Show>
  );
};

/** The card of a tool call: the call's name, its words, and how it came out, its input and output a click away. A direction and a presentation are the cards a person acts on. */
const ToolWidget: Component<{ part: ToolPart }> = (props) => {
  const turn = useContext(TurnContext);
  const meta = (): CallMeta => metaOf(props.part);
  const result = (): ReturnType<typeof answered> => answered(props.part);
  const outcome = (): string => result()?.outcome ?? "pending";
  const input = (): never => (props.part.input ?? {}) as never;
  return (
    <Switch fallback={
      <Call name={props.part.name} tool={meta().native ? undefined : props.part.name} meta={meta().effect ? t(`effect.${meta().effect as Effect}`) : show(input()).replace(/\s+/gu, " ").slice(0, 80)} outcome={t(`outcome.${outcome() as "succeeded"}`)} tone={OUTCOME_TONE[outcome()] ?? "text-needs-text"}
        input={show(input())} output={result() === undefined ? null : show(result()?.output as never)} />
    }>
      <Match when={turn !== undefined && isPresentation(props.part)}><ShowButton part={props.part} onShow={(turn as Turn).onShow} onAnswer={(turn as Turn).onAnswer} /></Match>
      <Match when={turn !== undefined && props.part.name === "goal.propose"}>
        <Show when={proposedText(props.part)}>{(words) => <Proposal text={words()} record={(turn as Turn).record} since={(turn as Turn).since} asker={(turn as Turn).asker} old={(turn as Turn).old} />}</Show>
      </Match>
    </Switch>
  );
};

/** A tool call has a card whatever its name: every tool of the workspace and every tool of an engine is one widget. */
const everyTool = new Proxy({}, { get: () => ToolWidget }) as Record<string, Component<{ part: ToolPart }>>;

/** A save point is a mark; a line the engine wrote for itself is a quiet line (the library's frontend-only activity messages). */
const SavedMark: Component<{ part: ActivityPart }> = (props) => (
  <p class="flex items-center gap-1.5 t-meta text-ink-3"><Icon name="lucide-check" class="size-3.5" />{t("said.saved")} <span class="tabular-nums">{dateTime((props.part.content as { at: number }).at)}</span></p>
);
const Diagnostic: Component<{ part: ActivityPart }> = (props) => <p class="whitespace-pre-wrap break-words t-meta text-ink-3" dir="auto">{(props.part.content as { text: string }).text}</p>;

/**
 * The pause of a goal that waits for a person, as the library shows an interrupt that is not its own (`unbound`: it cannot resolve it, and
 * says so). The decision is made on the goal's own page, with the forms and commands of Brain; this says that it waits and leads to it.
 */
const Pause: Component<{ interrupt: { readonly message?: string | undefined } }> = (props) => {
  const [, setSearch] = useSearchParams<{ view?: string; link?: string }>();
  /** The decision stands on the summary of the goal: the page is taken there, and the first thing to answer is given the cursor. */
  const go = (): void => {
    setSearch({ view: undefined, link: undefined });
    let tries = 0;
    const find = (): void => {
      const decision = document.querySelector<HTMLElement>('[data-testid="decision"]');
      if (!decision && (tries += 1) < 20) { requestAnimationFrame(find); return; }
      decision?.scrollIntoView({ block: "center" });
      (decision?.querySelector<HTMLElement>("textarea, input, select") ?? decision?.querySelector<HTMLElement>("button"))?.focus();
    };
    requestAnimationFrame(find);
  };
  return (
    <section class="flex flex-col items-start gap-2 rounded-card border border-(--needs-line) bg-sheet p-4" role="status" aria-label={say("pause.title")} data-testid="goal-pause">
      <p class="inline-flex items-center gap-2 t-text font-semibold text-needs-text"><NeedsMark />{say("pause.title")}</p>
      <Show when={props.interrupt.message}><p class="t-text text-ink-2" dir="auto">{props.interrupt.message}</p></Show>
      <Button type="button" variant="outline" size="md" onClick={go}>{say("pause.go")}</Button>
    </section>
  );
};

/** What kind of entry a message of a run is, for the page's tests and its screen reader. */
const kindOf = (message: UIMessage): "said" | "call" | "saved" => {
  const first = message.parts[0];
  if (first?.type === "tool-call") return "call";
  if (first?.type === "activity" && first.activityType === "saved") return "saved";
  return "said";
};

/** One entry of the page "As it works": a message, a call, a save point. The message being written has its own place. */
const RunEntry: Component<{ message: UIMessage; Parts: Component }> = (props) => {
  const writing = (): boolean => props.message.id.startsWith("d:");
  return (
    <li class="min-w-0" data-testid={writing() ? "said-draft" : "said-entry"} data-kind={writing() ? undefined : kindOf(props.message)} aria-hidden={writing() ? "true" : undefined}>
      <WritingContext.Provider value={writing()}><props.Parts /></WritingContext.Provider>
    </li>
  );
};

/** What the conversation hands the library's input slot: the box where a person asks, drawn by the page that holds the means to send (documents, the drafts kept, the keys). */
export const AskContext = createContext<() => JSX.Element>(() => null);
const AskSlot: Component = () => useContext(AskContext)();

export const UI = createChatUI({}, {
  components: {
    input: AskSlot,
    layout: (props) => (
      <ol class="flex flex-col gap-2.5">
        <props.Messages />
      </ol>
    ),
    message: RunEntry as never,
  },
  partsComponents: { text: TextWidget as never, fallback: (() => null) as never },
  toolsComponents: everyTool as never,
  activitiesComponents: { saved: SavedMark, diagnostic: Diagnostic } as never,
  interruptsComponents: { generic: { fallback: Pause as never } },
});

/** A connection that never says anything: a run on this page is drawn from what Brain's record holds, handed over with `setMessages`. */
const QUIET: SubscribeConnectionAdapter = {
  subscribe: (signal) => (async function* () { await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }); }); })(),
  send: async () => undefined,
};

/** The record of a run as the library's messages: Brain's projection of it, built by the library's own stream processor. */
function messagesOf(attempt: string, events: readonly AttemptEvent[], draft: AttemptDraft | undefined): UIMessage[] {
  const processor = new StreamProcessor();
  for (const chunk of runChunks(attempt, events, draft)) processor.processChunk(chunk);
  return processor.getMessages();
}

/**
 * The page "As it works" of one attempt: its messages, calls and save points as the library draws them. The messages are made again from
 * the events held whenever they change (the window is bounded) and keep their identity by the record's sequence number, so what a person
 * opened or selected stays as it is.
 */
export function Run(props: { attempt: string; events: readonly AttemptEvent[]; draft: string | undefined }): JSX.Element {
  const chat = useChat({ threadId: `run:${props.attempt}`, connection: QUIET, initialMessages: [] });
  const messages = createMemo(() => messagesOf(props.attempt, props.events, props.draft === undefined ? undefined : { text: props.draft, after: Number.MAX_SAFE_INTEGER }));
  createEffect(() => { chat.setMessages(messages()); });
  return (
    <UI.Provider chat={chat as never}>
      <ol class="flex flex-col gap-2.5">
        <UI.Messages>{(list) => <Keyed each={list() as readonly UIMessage[]} by={(message) => message.id}>{(message) => <UI.Message message={message() as never} />}</Keyed>}</UI.Messages>
      </ol>
    </UI.Provider>
  );
}
