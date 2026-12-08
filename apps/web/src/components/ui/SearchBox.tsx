import { createEffect, createSignal, on, onCleanup, type Accessor, type JSX } from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { TextInput } from "@talelk/newui-atoms";
import { Icon } from "./Icon";

/** Longest a search is held back after a key. */
const TYPING_MS = 250;

/** What a search box holds, and the words the server is asked once typing has paused; `clear` empties both at once. */
export interface Search { readonly typed: Accessor<string>; readonly words: Accessor<string>; readonly type: (value: string) => void; readonly clear: () => void }

/** With `address`, the words are kept in that parameter of the page's address, so a reload or a shared link comes back to the same list. */
export function createSearch(address?: string): Search {
  const [params, setParams] = useSearchParams();
  const first = address === undefined ? "" : String(params[address] ?? "").slice(0, 200);
  const [typed, setTyped] = createSignal(first);
  const [words, setWords] = createSignal(first.trim());
  if (address !== undefined) createEffect(on(words, (now) => setParams({ [address]: now || undefined }, { replace: true, scroll: false }), { defer: true }));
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
