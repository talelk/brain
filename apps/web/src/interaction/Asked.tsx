import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { Task } from "@brain/contracts";
import type { ApiFailure } from "../data/api";
import { ASK_PLAY } from "@brain/contracts/setup";
import { query } from "../data/api";
import { usePlace } from "../data/session";
import { Failure, Loading } from "../components/ui/states";
import { UI } from "./kit";
import { Turn, TOOLS, turnsOf } from "./Conversation";
import { useChat, type UIMessage } from "./library";
import { webSource } from "./source";
import { say } from "./strings";
import { Thread } from "./thread";

/**
 * A question put to Brain where it was asked, answered in the same list (docs/model.md, "The conversation of a goal" and "The composer"): the
 * Ask goal that answers it is followed from Brain's record, exactly as the conversation of a goal follows its questions, so the answer is
 * typed out as it is written, what Brain read is a card, and a refresh draws the same answer again from the record. An Ask that was
 * started (`id`: by a press, on Home or on "Ask Brain to explain"; mounting only follows it and never starts one, so a page drawn again never asks again), and only a goal of the Play ask, whatever an address says. The library's messages are a
 * cache of the record; closing this stops reading and nothing else.
 */
function Follow(props: { thread: Thread; initial: UIMessage[]; record: Task | undefined }): JSX.Element {
  const place = usePlace();
  const [status, setStatus] = createSignal(props.thread.status);
  onCleanup(props.thread.onStatus(setStatus));
  const chat = useChat({ threadId: `asked:${props.thread.goal}:${props.initial.length}`, connection: props.thread.connection(), initialMessages: props.initial, tools: TOOLS, live: true });
  const turns = createMemo(() => { status(); return turnsOf(chat.messages(), props.thread); });
  return (
    <UI.Provider chat={chat as never}>
      {/* The answer is typed out in a log that is not read as it comes; that it is there is said once, politely, when no answer is being written. */}
      <p class="sr-only" role="status" data-testid="asked-ready">{status().running.size === 0 && turns().length > 0 ? say("answer.ready") : ""}</p>
      <div role="log" aria-live="off" data-testid="asked">
        <ol class="flex flex-col gap-4">
          <For each={turns()}>{(turn) => <Turn newest={turn.user.id === turns().at(-1)?.user.id} turn={turn} record={props.record} status={status()} onShow={() => undefined} onAnswer={() => undefined} may={place.can("member")} onAgain={(question) => void chat.sendMessage(question).catch(() => undefined)} onStopped={(id) => props.thread.refresh(id)} />}</For>
        </ol>
      </div>
      <Show when={status().refused}>{(why) => <p class="mt-2 t-text text-bad" role="alert" data-testid="ask-refused">{why()}</p>}</Show>
    </UI.Provider>
  );
}

export default function Asked(props: { about?: string | undefined; id?: string | undefined; /** Called when `id` names a goal that is not an Ask. */ onInvalid?: (() => void) | undefined; record?: Task | undefined }): JSX.Element {
  const place = usePlace();
  const goal = props.about ?? "";
  const base = webSource(() => place.id(), goal);
  const thread = new Thread(goal, { ...base, asks: async () => {
    if (!props.id) return { ids: [], more: false };
    const task = await query("task.get", { workspaceId: place.id(), taskId: props.id, view: "summary" });
    if (task.play !== ASK_PLAY) { props.onInvalid?.(); return { ids: [], more: false }; }
    return { ids: [props.id], more: false };
  } });
  onCleanup(() => thread.dispose());
  const [initial, setInitial] = createSignal<UIMessage[]>();
  const [error, setError] = createSignal<ApiFailure>();
  const read = (): void => { setError(undefined); thread.load().then(setInitial, (reason: ApiFailure) => setError(reason)); };
  onMount(read);
  return (
    <Show when={initial()} fallback={<Show when={error()} fallback={<Loading shape="lines" />}><Failure error={error()} retry={read} /></Show>}>
      {(messages) => <Follow thread={thread} initial={messages()} record={props.record} />}
    </Show>
  );
}

