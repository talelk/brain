import { createEffect, Index, type JSX } from "solid-js";
import { Keyed } from "../lib/keyed";
import { Feed, Pauses } from "./pauses";
import { useChat, type UIMessage } from "./library";
import { DrawContext, PlainContext, UI } from "./kit";
import { turnClass, type TurnsProps } from "./turns";

/**
 * A conversation surface drawn by the chat library (docs/architecture.md, "The interaction layer"): the messages the page projected, in the
 * library's message list with its part widgets, and the pauses that wait for a person as the library's interrupts, which it draws and never
 * resolves. What a part is and what a press does are the page's (`draw`); the library holds the message state and decides which widget draws
 * what. Nothing it holds is the authority: the page hands it the messages again whenever its own record changes.
 */
export default function Surface(props: TurnsProps): JSX.Element {
  /** The pauses and the messages are two conversations of the library, so that a page that sets its messages again never makes the library forget a pause (it resets its interrupts whenever its messages are set by hand, and a decision's form would be remade under the person). */
  const feed = new Feed();
  const pausing = new Pauses(feed, props.id);
  const waiting = useChat({
    threadId: `${props.id}:pauses`,
    connection: { subscribe: (signal) => feed.drain(signal), send: async () => undefined },
    initialMessages: [],
    live: true,
  });
  const said = useChat({
    threadId: `${props.id}:turns`,
    connection: { subscribe: (signal) => (async function* () { await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }); }); })(), send: async () => undefined },
    initialMessages: [],
  });
  createEffect(() => { said.setMessages(props.messages as UIMessage[]); });
  createEffect(() => { pausing.tell(props.pauses); });
  const pauses = (): JSX.Element => <UI.Provider chat={waiting as never}><UI.Interrupts /></UI.Provider>;
  return (
    <DrawContext.Provider value={props.draw}>
      {props.pausesFirst ? pauses() : null}
      <UI.Provider chat={said as never}>
        <ol class="flex flex-col gap-3 empty:hidden">
          <UI.Messages>
            {(list) => (
              <Keyed each={list() as readonly UIMessage[]} by={(message) => message.id}>
                {(message) => (
                  <UI.Message message={message() as never}>
                    {(parts) => <li class={turnClass(message().role)} data-testid="surface-turn" data-role={message().role}><PlainContext.Provider value><Index each={parts}>{(part) => <UI.Part part={part() as never} />}</Index></PlainContext.Provider></li>}
                  </UI.Message>
                )}
              </Keyed>
            )}
          </UI.Messages>
        </ol>
      </UI.Provider>
      {props.pausesFirst ? null : pauses()}
    </DrawContext.Provider>
  );
}
