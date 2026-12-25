import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import { t } from "../i18n";

/**
 * Something long to read: its opening, and the whole of it when asked for. Words only: what a person can press is never folded, since a fold
 * hides it, and unfolding would move it from under the pointer.
 */
export function Opening(props: { children: JSX.Element }): JSX.Element {
  const [whole, setWhole] = createSignal(false);
  const [cut, setCut] = createSignal(false);
  let words: HTMLDivElement | undefined;
  let toggle: HTMLButtonElement | undefined;
  onMount(() => {
    // Only what is cut by more than a line is folded: a fold that hides a line hides more than it saves.
    const measure = new ResizeObserver(() => { if (!whole() && words) setCut(words.offsetHeight > 184); });
    if (words) measure.observe(words);
    onCleanup(() => measure.disconnect());
  });
  return (
    // The keyboard may reach a link in the words that are folded: they are unfolded, so that what has the focus is seen. A press of the pointer changes nothing.
    <div onFocusIn={(event) => { if (event.target !== toggle && event.target.matches(":focus-visible")) setWhole(true); }}>
      <div class={cut() && !whole() ? "max-h-40 overflow-hidden" : ""} style={cut() && !whole() ? { "mask-image": "linear-gradient(#000 70%, transparent)" } : undefined}><div ref={words}>{props.children}</div></div>
      <Show when={cut()}><button ref={toggle} type="button" class="link mt-1 t-text font-medium" aria-expanded={whole()} onClick={() => setWhole(!whole())}>{t(whole() ? "cards.less" : "cards.all")}</button></Show>
    </div>
  );
}
