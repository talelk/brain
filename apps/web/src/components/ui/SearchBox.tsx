import { createSignal, onCleanup, type Accessor, type JSX } from "solid-js";
import { TextInput } from "@talelk/newui-atoms";
import { Icon } from "./Icon";

/** Longest a search is held back after a key. */
const TYPING_MS = 250;

/** What a search box holds, and the words the server is asked once typing has paused; `clear` empties both at once. */
export interface Search { readonly typed: Accessor<string>; readonly words: Accessor<string>; readonly type: (value: string) => void; readonly clear: () => void }

export function createSearch(): Search {
  const [typed, setTyped] = createSignal("");
  const [words, setWords] = createSignal("");
  let waiting: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(waiting));
  return {
    typed, words,
    type: (value) => { setTyped(value); clearTimeout(waiting); waiting = setTimeout(() => setWords(value.trim()), TYPING_MS); },
    clear: () => { clearTimeout(waiting); setTyped(""); setWords(""); },
  };
}

/** A search field for a list that the server narrows: the page asks with `search.words()`. */
export function SearchBox(props: { search: Search; label: string; class?: string }): JSX.Element {
  return (
    <div class={`relative ${props.class ?? ""}`} role="search">
      <Icon name="lucide-search" class="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
      <TextInput size="md" type="search" class="[&_input]:ps-8" aria-label={props.label} placeholder={props.label} value={props.search.typed()} onInput={(event) => props.search.type(event.currentTarget.value)} />
    </div>
  );
}
