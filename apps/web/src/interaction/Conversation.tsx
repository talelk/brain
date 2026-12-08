import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, type Component, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Task } from "@brain/contracts";
import { ASK_PLAY } from "@brain/contracts/setup";
import { command, useAction, type ApiFailure } from "../data/api";
import { link, offline } from "../data/live";
import { usePlace, useSession } from "../data/session";
import { isolate, money } from "../lib/format";
import { Markdown } from "../components/Markdown";
import { needText } from "../components/bits";
import { mayDecide } from "../lib/model";
import { needsOf } from "../lib/progress";
import { createAttachments, AttachButton, AttachList, wire } from "../components/Attach";
import { Empty, Failure, Loading } from "../components/ui/states";
import { Icon } from "../components/ui/Icon";
import { Bubble, Turn as ThreadTurn } from "../components/ui/Thread";
import { isPresentation, isProposal, proposedText, type Presentation, type ToolPart } from "./cards";
import { AskContext, TurnScope, UI } from "./kit";
import { ABOUT_INPUT, webSource } from "./source";
import { answerId, CLIENT_TOOLS } from "./projection";
import { say } from "./strings";
import { drafts } from "./drafts";
import { t } from "../i18n";
import { Keyed } from "../lib/keyed";
import { Thread, type AskRecord, type Status } from "./thread";
import { toolDefinition, useChat, type AnyClientTool, type UIMessage } from "./library";

/**
 * The conversation of a goal (docs/model.md, "The conversation of a goal"): the questions put to it, and Brain's answers, drawn from the
 * chat library's messages. The record stays Brain's: each question is a goal of the Play `ask`, an answer is its result, and what it read is
 * its calls. Closing this stops reading and nothing else.
 */

const present = (name: string, description: string, properties: Record<string, unknown>) => toolDefinition({ name, description, inputSchema: { type: "object", properties } as never }).client() as AnyClientTool;
/** The presentations an answer may offer: each opens something of the goal for a person who presses its button, and none changes anything. */
export const TOOLS: readonly AnyClientTool[] = [
  present(CLIENT_TOOLS.evidence, "Offer to open the evidence of the goal", { step: { type: "string" } }),
  present(CLIENT_TOOLS.plan, "Offer to open the plan of the goal", {}),
  present(CLIENT_TOOLS.step, "Offer to open one step of the goal", { step: { type: "string" } }),
  present(CLIENT_TOOLS.document, "Offer to open one document of the goal", { document: { type: "string" } }),
  present(CLIENT_TOOLS.work, "Offer to open the list of work", { search: { type: "string" } }),
];


const textOf = (message: UIMessage | undefined, type: "text" | "tool-call"): string[] =>
  (message?.parts ?? []).flatMap((part) => (type === "text" && part.type === "text" ? [part.content] : []));
const callsOf = (message: UIMessage | undefined): ToolPart[] => (message?.parts ?? []).filter((part): part is ToolPart => part.type === "tool-call");

export interface TurnData { readonly user: UIMessage; readonly goal: string | undefined; readonly answer: UIMessage | undefined }

/** The questions of a thread with their answers, in the order they were asked. */
export function turnsOf(list: readonly UIMessage[], thread: Thread): TurnData[] {
  const answers = new Map(list.map((message) => [message.id, message] as const));
  return list.filter((message) => message.role === "user").map((user) => {
    const goal = thread.goalOf(user.id);
    return { user, goal, answer: goal ? answers.get(answerId(goal)) : undefined };
  });
}

/** One question and its answer. */
export function Turn(props: { turn: TurnData; /** The goal asked about, when the page holds it: its proposals and presentations are drawn only then. */ record: Task | undefined; status: Status; /** The newest question of the thread. */ newest: boolean; onShow: (presentation: Presentation) => void; onAnswer: (part: ToolPart) => void; onAgain: (question: string) => void; onStopped: (goal: string) => void; may: boolean }): JSX.Element {
  const place = usePlace();
  const me = useSession().user;
  const goal = (): string | undefined => props.turn.goal;
  /** What the thread last read of the question: the page makes no read of its own for it. */
  const ask = (): AskRecord | undefined => (goal() === undefined ? undefined : props.status.records.get(goal() as string));
  const question = (): string => textOf(props.turn.user, "text").join("\n");
  const calls = (): ToolPart[] => callsOf(props.turn.answer);
  const reads = (): ToolPart[] => calls().filter((part) => !isProposal(part) && !isPresentation(part));
  const proposals = (): ToolPart[] => calls().filter((part) => isProposal(part) && proposedText(part) !== undefined);
  const shows = (): ToolPart[] => calls().filter(isPresentation);
  const state = (): string => ask()?.state ?? "running";
  /** The goal's own result is the answer once it is done; until then, what has been written so far. */
  const words = (): string => {
    const written = textOf(props.turn.answer, "text").join("");
    const data = ask();
    // What was typed out stays as it was when the goal ends (the projection adds the goal's result when nothing was written): the answer does not change under the reader.
    return written !== "" ? written : data?.state === "done" && data.result !== null && data.result.trim() !== "" ? data.result : "";
  };
  /** Who asked, when it was not the person looking. */
  const other = (): string | undefined => { const data = ask(); return data === undefined || data.by === me().id ? undefined : (data.byName ?? say("someone")); };
  const busy = (): boolean => (goal() === undefined ? true : props.status.running.has(goal() as string) || state() === "running" || state() === "ready" || state() === "waiting");
  const failure = (): string | undefined => ask()?.failure;
  const stop = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: goal() as string }); props.onStopped(goal() as string); });
  return (
    <li class="flex flex-col gap-4" data-testid="turn" data-goal={goal()} data-state={state()}>
      <ThreadTurn as="div" role="you" label={other() === undefined ? say("you") : say("asked.by", { name: isolate(other() as string) })} roleTestid="turn-asker">
        <Bubble testid="turn-question">
          <p class="whitespace-pre-wrap [overflow-wrap:anywhere] t-text text-ink" dir="auto">{question()}</p>
          <Show when={(ask()?.documents.length ?? 0) > 0}>
            <ul class="mt-2 flex flex-wrap gap-x-3 gap-y-1 t-meta text-ink-2" aria-label={say("docs")} data-testid="turn-documents">
              <For each={ask()?.documents ?? []}>{(document) => <li class="inline-flex items-center gap-1"><Icon name="lucide-paperclip" class="size-3" /><bdi>{document.name}</bdi></li>}</For>
            </ul>
          </Show>
        </Bubble>
      </ThreadTurn>
      <ThreadTurn as="div" role="brain" label={say("brain")}>
      <div class="flex min-w-0 flex-col gap-3 rounded-card border border-rule bg-sheet px-4 py-3 [overflow-wrap:anywhere]" data-testid="turn-answer" aria-busy={busy() ? "true" : undefined}>
        <Show when={words() === "" && proposals().length === 0 && busy()}><p class="t-text text-ink-3" role="status" data-testid="turn-reading">{say("reading")}</p></Show>
        <Show when={reads().length > 0}>
          <details class="rounded-card border border-rule bg-paper px-3 py-1.5" data-testid="turn-reads">
            <summary class="flex cursor-pointer list-none items-center gap-1.5 rounded-control py-1 t-text font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon name="lucide-chevron-right" class="details-mark size-4" />
              {say("read.title", { n: reads().length })}
            </summary>
            <div class="mt-1 flex flex-col gap-2"><For each={reads()}>{(part) => <UI.Part part={part as never} />}</For></div>
          </details>
        </Show>
        <Show when={words() !== ""}>
          <div class={busy() && ask()?.state !== "done" ? "draft-typing-md" : ""} data-testid="turn-text"><Markdown text={words()} class="t-text text-ink" plainLinks /></div>
        </Show>
        {/* What a person decides on and what a person opens are the kit's widgets for those tools; the turn tells them what they need. */}
        <Show when={props.record}>
          {(record) => (
            <TurnScope value={{ get record() { return record(); }, get since() { return ask()?.at ?? 0; }, get asker() { return other(); }, get old() { return !props.newest; }, onShow: props.onShow, onAnswer: props.onAnswer }}>
              <For each={proposals()}>{(part) => <UI.Part part={part as never} />}</For>
              <Show when={shows().length > 0}><div class="flex flex-wrap gap-2"><For each={shows()}>{(part) => <UI.Part part={part as never} />}</For></div></Show>
            </TurnScope>
          )}
        </Show>
        <Show when={busy() && words() !== ""}><p class="t-meta text-ink-3">{say("answering")}</p></Show>
        <Show when={state() === "failed"}>
          <div class="flex flex-wrap items-center gap-2" role="alert">
            <p class="t-text text-bad">{failure() ? say("failed", { why: failure() as string }) : say("failed.plain")}</p>
            <Show when={props.may}><Button variant="outline" size="sm" iconLeft="lucide-rotate-cw" disabled={offline()} onClick={() => props.onAgain(question())}>{say("again")}</Button></Show>
          </div>
        </Show>
        <Show when={(busy() || state() === "needs_you") && failure() !== undefined}>
          <div class="flex flex-wrap items-center gap-2" role="status" data-testid="turn-retrying">
            <p class="min-w-0 t-text text-ink-2">{say(busy() ? "retrying" : "failed", { why: failure() as string })}</p>
            <Show when={props.may}><Button variant="outline" size="sm" iconLeft="lucide-square" loading={stop.busy()} disabled={offline()} onClick={() => void stop.run()}>{say("stop")}</Button></Show>
          </div>
          <Failure error={stop.error()} />
        </Show>
        <Show when={goal() !== undefined && props.status.cut.has(goal() as string)}><p class="t-meta text-ink-3" data-testid="turn-cut">{say("cut")}</p></Show>
        <Show when={state() === "stopped"}><p class="t-meta text-ink-3">{say("stopped")}</p></Show>
        <Show when={state() === "needs_you"}><p class="t-meta text-needs-text">{say("needs")}</p></Show>
        <Show when={goal() && !busy()}>
          <p class="flex flex-wrap items-center gap-x-3 gap-y-1 t-meta text-ink-3">
            <Show when={(ask()?.microUsd ?? 0) > 0}><span data-testid="turn-cost">{say("cost", { cost: money(ask()?.microUsd ?? 0) })}</span></Show>
            <A class="link" href={place.to(`/tasks/${goal()}`)}>{say("goal")}</A>
          </p>
        </Show>
      </div>
      </ThreadTurn>
    </li>
  );
}

/** How many questions of the thread are drawn at first and each time earlier ones are asked for, and the most that are drawn at once: past it the window slides, and says that later ones are not shown. */
const SHOWN = 20;
const MOST_DRAWN = 60;

/** The thread, once it was read: the library draws its messages. */
function Chat(props: { thread: Thread; initial: UIMessage[]; record: Task; /** A first question to ask once the thread is read. */ start?: string | undefined; /** Put the cursor in the composer once there. */ focus?: boolean | undefined; /** Open the file picker once there. */ attach?: boolean | undefined }): JSX.Element {
  const place = usePlace();
  const navigate = useNavigate();
  const [, setSearch] = useSearchParams<{ link?: string; view?: string }>();
  /** What an answer's button opens: a view of this goal, one of its steps, a document in Files, or the list of work. It changes nothing of the work. */
  const present = (shown: Presentation): void => {
    const input = shown.input as { step?: string; document?: string; search?: string };
    const step = props.record.subtasks.some((sub) => sub.id === input.step) ? input.step : undefined;
    if (shown.tool === CLIENT_TOOLS.evidence) setSearch({ view: "evidence", link: step });
    else if (shown.tool === CLIENT_TOOLS.plan) setSearch({ view: "plan", link: undefined });
    else if (shown.tool === CLIENT_TOOLS.step) setSearch({ view: "plan", link: step });
    else if (shown.tool === CLIENT_TOOLS.document) { const found = props.record.documents.find((one) => one.name === input.document); if (found) navigate(`${place.to("/settings/files")}?path=${encodeURIComponent(found.path)}`); }
    else navigate(`${place.to("/work")}${input.search ? `?q=${encodeURIComponent(input.search)}` : ""}`);
  };
  const [status, setStatus] = createSignal<Status>(props.thread.status);
  onCleanup(props.thread.onStatus(setStatus));
  const chat = useChat({ threadId: `goal:${props.record.id}`, connection: props.thread.connection(), initialMessages: props.initial, tools: TOOLS, live: true });
  const turns = createMemo((): TurnData[] => { status(); return turnsOf(chat.messages(), props.thread); });
  /**
   * The questions drawn are a window on those held, so that a long thread stays a few hundred elements: the newest `size` of them, `tail` turns
   * before the newest. Counted from the end, the window does not move when earlier questions are read in front of it.
   */
  const [size, setSize] = createSignal(SHOWN);
  const [tail, setTail] = createSignal(0);
  const start = (): number => turns().length - tail() - size();
  const drawn = createMemo((): TurnData[] => turns().slice(Math.max(0, start()), turns().length - tail()));
  const hiddenBefore = (): number => Math.max(0, start());
  /** The thread is read again: with earlier questions, or with those that someone else asked. Not while a question of this page is being answered. */
  const [reading, setReading] = createSignal(false);
  const again = async (earlier: boolean): Promise<void> => {
    if (reading() || props.thread.status.running.size > 0) return;
    setReading(true);
    try { const messages = await (earlier ? props.thread.loadEarlier() : props.thread.load()); chat.setMessages(messages); props.thread.tellAgain(); props.thread.resume(); } catch { /* the next look tries again */ } finally { setReading(false); }
  };
  props.thread.watch(() => void again(false));
  // A goal that waits for a person is told to the thread as a pause the library does not own; the page's own decision answers it.
  // Only for a person who may decide it: for another it would lead to a form they cannot use.
  createEffect(() => {
    props.thread.waitsFor(needsOf(props.record).flatMap((task) => (task.needs && mayDecide(place.summary().role, task.needs, props.record) ? [{ id: `${task.id}:${JSON.stringify(task.needs)}`, reason: task.needs.kind, message: needText(task.needs) }] : [])));
  });
  const [text, setText] = createSignal(drafts.get(props.record.id) ?? "");
  createEffect(() => { drafts.set(props.record.id, text()); });
  const attach = createAttachments();
  const [form, setForm] = createSignal<HTMLElement>();
  createEffect(() => { const element = form(); if (element) onCleanup(wire(element, attach, () => may())); });
  const may = (): boolean => place.can("member");
  const working = (): boolean => status().running.size > 0 || chat.isLoading();
  let last = "";
  const ask = async (words: string, withDocuments: boolean): Promise<void> => {
    last = words;
    // A question asked from a slid window must be seen: the window comes back to the newest.
    if (tail() > 0) showNewest();
    props.thread.attach(withDocuments ? await attach.request() : undefined);
    if (withDocuments) attach.clear();
    void chat.sendMessage(words).catch(() => undefined);
  };
  const [problem, setProblem] = createSignal<string>();
  const send = async (): Promise<void> => {
    const words = text().trim();
    if (words === "" || working() || !may()) return;
    setProblem(undefined);
    try { await ask(words, true); setText(""); } catch (reason) { setProblem(reason instanceof Error ? reason.message : String(reason)); }
  };
  // A question Brain refused to take is given back to the box.
  createEffect(on(() => status().refused, (refused) => { if (refused !== undefined && text() === "") setText(last); }, { defer: true }));
  // An answer that ends is announced once, never word by word, in the words of how it ended.
  const [said, setSaid] = createSignal("");
  let before = new Set(status().running);
  createEffect(on(status, (now) => {
    const over = [...before].filter((id) => !now.running.has(id));
    before = new Set(now.running);
    const ended = over.map((id) => now.records.get(id)?.state);
    if (ended.length === 0) return;
    const state = ended.at(-1);
    setSaid("");
    queueMicrotask(() => setSaid(say(state === "failed" ? "failed.plain" : state === "stopped" ? "stopped" : state === "needs_you" ? "needs" : "announce")));
    const timer = setTimeout(() => setSaid(""), 2000);
    onCleanup(() => clearTimeout(timer));
  }, { defer: true }));
  let end: HTMLDivElement | undefined;
  createEffect(on(() => turns().length, (now, before) => { if (before !== undefined && now > before && tail() === 0) end?.scrollIntoView({ block: "nearest" }); }, { defer: true }));
  // A decision that is asked of the person while the window is slid back is not left outside it.
  createEffect(on(() => needsOf(props.record).length, (now, was) => { if (was !== undefined && now > was && tail() > 0) showNewest(); }, { defer: true }));
  /** Earlier questions: the held ones first, then those not read yet; the window slides on when it would hold more than it should. */
  const earlier = async (): Promise<void> => {
    if (start() <= 0) await again(true);
    const next = size() + SHOWN;
    setSize(Math.min(next, MOST_DRAWN));
    setTail(tail() + Math.max(0, next - MOST_DRAWN));
  };
  const showNewest = (): void => { setTail(0); setSize(SHOWN); queueMicrotask(() => end?.scrollIntoView({ block: "nearest" })); };
  /** A presentation button pressed: the page shows it, and the library's tool call is answered. */
  const answer = (part: ToolPart): void => { void chat.addToolResult({ toolCallId: part.id, tool: part.name, output: { shown: true } }); };
  let box: HTMLTextAreaElement | undefined;
  // A question the person put in the light composer before this was here is asked as soon as the thread is: the words are given, never typed again.
  // The light composer keeps its words as the draft until now: they are taken (the box is emptied), never typed again.
  onMount(() => {
    const first = props.start;
    if (first !== undefined && first.trim() !== "" && may()) { void ask(first.trim(), false); setText(""); }
    else if (props.attach) form()?.querySelector<HTMLInputElement>("[data-testid=attach-input]")?.click();
    else if (props.focus) box?.focus();
  });
  return (
    <UI.Provider chat={chat as never}>
    <section class="contents" aria-label={say("label")}>
      <UI.Interrupts />
      <p class="sr-only" role="status" aria-live="polite" data-testid="conversation-announce">{said()}</p>
      <Show when={status().reconnecting || link() !== "live"}><p class="t-meta text-ink-3" role="status" data-testid="conversation-reconnecting">{say("reconnecting")}</p></Show>
      <Show when={hiddenBefore() > 0 || status().more}>
        <div class="flex flex-wrap items-center gap-3" data-testid="older">
          <p class="t-meta text-ink-3">{hiddenBefore() > 0 ? say("older.n", { n: hiddenBefore() }) : say("older")}</p>
          <Button type="button" variant="outline" size="sm" loading={reading()} disabled={offline() || (start() <= 0 && working())} onClick={() => void earlier()}>{say("older.more")}</Button>
        </div>
      </Show>
      <Show when={turns().length === 0} fallback={
        <div role="log" aria-label={say("label")} aria-live="off" data-testid="turns">
          <ol class="thread">
            <Keyed each={drawn()} by={(turn) => turn.user.id}>{(turn) => <Turn newest={turn().user.id === turns().at(-1)?.user.id} turn={turn()} record={props.record} status={status()} onShow={present} onAnswer={answer} may={may()} onAgain={(question) => void ask(question, false)} onStopped={(id) => props.thread.refresh(id)} />}</Keyed>
          </ol>
          <Show when={tail() > 0}>
            <div class="mt-4 flex flex-wrap items-center gap-3" data-testid="later">
              <p class="t-meta text-ink-3">{say("later", { n: tail() })}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => setTail(Math.max(0, tail() - SHOWN))}>{say("later.more")}</Button>
              <Button type="button" variant="ghost" size="sm" onClick={showNewest}>{say("later.newest")}</Button>
            </div>
          </Show>
        </div>
      }>
        <Empty icon="lucide-message-circle" title={t("ask.empty")} description={t("ask.hint")} bordered />
      </Show>
      <div ref={end} />
      <AskContext.Provider value={() => (
      <Show when={may()} fallback={<p class="t-meta text-ink-3" data-testid="ask-viewer">{t("ask.viewer")}</p>}>
        <div class="composer-dock">
        <form ref={setForm} class="composer" classList={{ "drop-active": attach.dragging() }} data-testid="ask-form" onSubmit={(event) => { event.preventDefault(); void send(); }}>
          <textarea ref={(element) => { box = element; }} aria-label={t("ask.label")} placeholder={t("ask.placeholder")} rows={1} maxlength={2000} value={text()} data-testid="ask-input" dir="auto" class="t-read"
            onInput={(event) => setText(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
          <AttachList attach={attach} busy={working()} />
          <Show when={problem()}>{(why) => <p class="t-text text-bad" role="alert" data-testid="ask-problem">{why()}</p>}</Show>
          <Show when={status().refused}>{(why) => <p class="t-text text-bad" role="alert" data-testid="ask-refused">{say("ask.refused", { why: isolate(why()) })}</p>}</Show>
          <div class="composer-foot">
            <span class="context-chip"><Icon name="lucide-target" class="size-3" />{t("ask.context")}</span>
            <AttachButton attach={attach} disabled={working()} quiet />
            <p id="ask-keys" class="min-w-0 flex-1 t-meta text-ink-3 max-sm:[&:not([data-wait])]:hidden" data-wait={working() ? "" : undefined}>{working() ? say("ask.wait") : t("ask.keys")}</p>
            <Button type="submit" variant="solid" theme="blue" size="md" class="ms-auto" iconLeft="lucide-arrow-up" aria-describedby="ask-keys" loading={working()} disabled={offline() || working() || text().trim() === "" || attach.stops() !== undefined}>{t("ask.send")}</Button>
          </div>
        </form>
        </div>
      </Show>
      )}>
        <AskInput />
      </AskContext.Provider>
    </section>
    </UI.Provider>
  );
}

/** The library's input slot (typed as absent by the library when it cannot infer it from the kit's configuration). */
const AskInput = (UI as unknown as { Input: Component }).Input;
/** Opens the conversation: reads the thread from the record, then draws it; closes the reading when it is left. */
export default function Conversation(props: { /** The goal asked about; the view is made again for another. */ goal: string; record: Task; start?: string | undefined; focus?: boolean | undefined; attach?: boolean | undefined }): JSX.Element {
  const place = usePlace();
  const thread = new Thread(props.goal, webSource(() => place.id(), props.goal));
  onCleanup(() => thread.dispose());
  const [initial, setInitial] = createSignal<UIMessage[]>();
  const [error, setError] = createSignal<ApiFailure>();
  const read = (): void => { setError(undefined); thread.load().then(setInitial, (reason: ApiFailure) => setError(reason)); };
  onMount(read);
  const playOf = (): { readonly inputs: Readonly<Record<string, unknown>> } | undefined => place.brief.data()?.snapshot.plays[ASK_PLAY];
  return (
    <Show when={place.brief.data()} fallback={<Loading shape="lines" />}>
      <Show when={playOf()} fallback={<Empty icon="lucide-message-circle" title={say("ask.none")} bordered />}>
        <Show when={ABOUT_INPUT in (playOf()?.inputs ?? {})} fallback={<Empty icon="lucide-message-circle" title={say("ask.unavailable")} bordered />}>
          <Show when={initial()} fallback={<Show when={error()} fallback={<Loading shape="lines" />}><Failure error={error()} retry={read} /></Show>}>
            {(messages) => <Chat thread={thread} initial={messages()} record={props.record} start={props.start} focus={props.focus} attach={props.attach} />}
          </Show>
        </Show>
      </Show>
    </Show>
  );
}
