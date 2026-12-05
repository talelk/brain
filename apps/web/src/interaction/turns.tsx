import { createSignal, Index, Match, onCleanup, onMount, Show, Switch, untrack, type Accessor, type JSX } from "solid-js";
import { Keyed } from "../lib/keyed";
import type { MessagePart, UIMessage } from "./library";
import type { Pause } from "./pauses";
import { fetchLibrary, library, whenIdle } from "./chunk";

/**
 * A conversation surface (docs/architecture.md, "The interaction layer"): turns made of Brain's own parts, and the pauses that wait for a
 * person. The page owns what it draws and what a press does; this draws it as the chat library draws a conversation (its messages, its parts,
 * its interrupts) once the library's chunk is there, and draws the same parts with the same components until then, and for good if the
 * chunk cannot be had. So a surface works at once, from its own light page, and nothing is lost when the library takes over.
 *
 * The library takes over only where nothing is being typed or held: a text box, a button with the keyboard on it, or a form with words in
 * it stays the element it is, so that the arrival of a chunk never costs a person what they wrote. A surface that was not calm when the
 * chunk came stays as it is until it is drawn again (the next decision, the next opening).
 */

/** How a page draws what the library hands its widgets: a structured part (its data), and a pause (a decision that waits). */
export interface Draw {
  readonly part: (data: unknown) => JSX.Element;
  readonly pause: (pause: Pause) => JSX.Element;
}

export interface TurnsProps {
  /** Names the thread, for the library. */
  readonly id: string;
  readonly messages: readonly UIMessage[];
  readonly pauses: readonly Pause[];
  readonly draw: Draw;
  /** The pauses stand above the messages (a decision, with what was asked about it below), not below them. */
  readonly pausesFirst?: boolean | undefined;
  readonly class?: string | undefined;
  readonly testid?: string | undefined;
}

/** How a turn sits in the list: a person's own words are a bubble of their own, the assistant's turns stand as they are. */
export const turnClass = (role: string): string => (role === "user" ? "min-w-0 max-w-[min(40rem,100%)] self-start rounded-card bg-wash px-4 py-3" : "flex min-w-0 flex-col gap-2");

/** What a message of a surface says, drawn without the library: a person's words as the text they are (never as markup), a structured part by the page. */
function LightPart(props: { part: Accessor<MessagePart>; draw: Draw }): JSX.Element {
  return (
    <Switch>
      <Match when={props.part().type === "text"}><p class="whitespace-pre-wrap [overflow-wrap:anywhere] t-text text-ink" dir="auto">{(props.part() as { content: string }).content}</p></Match>
      {/* Drawn once per turn: the page's card reads its own live values, so the element (its focus, its live region) is never remade by a change. */}
      <Match when={props.part().type === "structured-output"}>{untrack(() => props.draw.part((props.part() as { data?: unknown }).data))}</Match>
    </Switch>
  );
}

function Light(props: TurnsProps): JSX.Element {
  /** Keyed by what they are, so that a record read again never rebuilds a form somebody is typing in. */
  const pauses = (): JSX.Element => <Keyed each={props.pauses} by={(pause) => pause.id}>{(pause) => untrack(() => props.draw.pause(pause()))}</Keyed>;
  return (
    <>
      <Show when={props.pausesFirst}>{pauses()}</Show>
      <Show when={props.messages.length > 0}>
        <ol class="flex flex-col gap-3">
          <Keyed each={props.messages} by={(message) => message.id}>{(message) => <li class={turnClass(message().role)} data-testid="surface-turn" data-role={message().role}><Index each={message().parts}>{(part) => <LightPart part={part} draw={props.draw} />}</Index></li>}</Keyed>
        </ol>
      </Show>
      <Show when={!props.pausesFirst}>{pauses()}</Show>
    </>
  );
}

/** Whether nothing of the region is held: no focus inside it and no field with words in it. */
function calm(region: HTMLElement): boolean {
  if (region.contains(document.activeElement) && document.activeElement !== document.body) return false;
  // Something opened or in flight is held too, though no field has words in it (Safari and touch screens do not focus a pressed button).
  if (region.querySelector("[aria-expanded=true], [aria-busy=true], details[open]")) return false;
  return ![...region.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input:not([type=checkbox]):not([type=radio]):not([type=hidden])")].some((field) => field.value !== "");
}

/** The surface: light until the library is there and the region is calm, the library's own components after. */
export function Turns(props: TurnsProps): JSX.Element {
  const [drawn, setDrawn] = createSignal(library()?.Surface);
  let region: HTMLDivElement | undefined;
  let touched = false;
  onMount(() => {
    if (drawn()) return;
    const touch = (): void => { touched = true; };
    for (const name of ["input", "change", "keydown", "pointerdown"]) region?.addEventListener(name, touch, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    const arrive = (tries: number): void => {
      const entry = library();
      if (gone || !entry) return;
      // A region in use is looked at again a few times, never taken from under the person.
      // A region the person has touched (a choice, a toggle, a press, a key) stays as it was drawn for good: the library never costs what a field, a select or a busy button holds.
      if (touched) return;
      if (region && !calm(region) && tries < 40) { timer = setTimeout(() => arrive(tries + 1), 500); return; }
      if (region && calm(region)) setDrawn(() => entry.Surface);
    };
    const stop = whenIdle(() => { void fetchLibrary().then(() => arrive(0)); });
    onCleanup(() => { gone = true; stop(); clearTimeout(timer); });
  });
  return (
    <div ref={region} class={`${props.class ?? "flex flex-col gap-3"} empty:hidden`} data-surface={drawn() ? "library" : "light"} data-testid={props.testid}>
      <Show when={drawn()} keyed fallback={<Light {...props} />}>{(Surface) => <Surface {...props} />}</Show>
    </div>
  );
}

/** A turn of the assistant that is one structured part: what a page tells a person in a card of its own (a reading, a proposal, a preview). */
export const card = (id: string, data: unknown): UIMessage => ({ id, role: "assistant", parts: [{ type: "structured-output", status: "complete", raw: JSON.stringify(data), data }] }) as UIMessage;
/** A turn of a person: what they said, as text. */
export const said = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", content: text }] }) as UIMessage;
