import { createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor, type JSX } from "solid-js";
import { Keyed } from "../../lib/keyed";

/**
 * A long list that draws only what is on screen and a few rows either side, in the page's own scroll box, so that a thousand goals stay at a few
 * hundred elements (docs/architecture.md section 10, "Long lists"). Every item has a height the list knows, so the rows above and below stand as
 * space and nothing moves while it is scrolled. It holds no data of its own: `at` says where the list is, `reveal` brings an item into view.
 */
export interface WindowedList { /** Scrolls so that the item at this index is in view, below what sticks at the top, and draws it now. */ reveal: (index: number) => void; /** The scroll box's position, for a page that comes back to it. */ top: () => number; /** Moves the scroll box back to a position it had. */ to: (top: number) => void }

const OVERSCAN = 6;

export function Windowed<T>(props: {
  items: readonly T[]; key: (item: T) => string; height: (item: T) => number; label: string;
  children: (item: Accessor<T>, index: Accessor<number>) => JSX.Element;
  /** The last index drawn, whenever the window moves: the page reads more when it nears the end. */
  onNear?: (last: number) => void; ref?: (list: WindowedList) => void; class?: string;
}): JSX.Element {
  let list: HTMLUListElement | undefined;
  /** What is scrolled, how much of it shows, and where the list begins in it. */
  const [view, setView] = createSignal({ top: 0, size: 0, start: 0 });
  let box: HTMLElement | null = null;
  let waiting = 0;
  /** The offsets of every item: where it starts, and the whole height at the end. */
  const offsets = createMemo(() => { let sum = 0; const found = props.items.map((item) => { const at = sum; sum += props.height(item); return at; }); return { found, total: sum }; });
  const range = createMemo(() => {
    const { found, total } = offsets();
    const { top, size, start } = view();
    const from = top - start;
    let low = 0, high = found.length;
    while (low < high) { const middle = (low + high) >> 1; if ((found[middle] ?? 0) <= from) low = middle + 1; else high = middle; }
    const first = Math.max(0, low - 1 - OVERSCAN);
    let last = low - 1;
    while (last < found.length - 1 && (found[last + 1] ?? total) < from + size) last += 1;
    last = Math.min(found.length - 1, last + OVERSCAN);
    return { first, last };
  });
  const measure = (): void => {
    if (!box || !list) return;
    const start = list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    setView({ top: box.scrollTop, size: box.clientHeight, start });
  };
  const soon = (): void => { if (waiting === 0) waiting = requestAnimationFrame(() => { waiting = 0; measure(); }); };
  onMount(() => {
    box = list?.closest<HTMLElement>("[data-windowed-box],[data-slot=app-shell-content]") ?? null;
    if (!box) return;
    box.addEventListener("scroll", soon, { passive: true });
    window.addEventListener("resize", soon);
    measure();
    onCleanup(() => { box?.removeEventListener("scroll", soon); window.removeEventListener("resize", soon); cancelAnimationFrame(waiting); });
  });
  // The list's own place in the scroll box moves when what is above it grows or shrinks.
  createEffect(() => { offsets(); queueMicrotask(measure); });
  createEffect(() => { const { last } = range(); props.onNear?.(last); });
  const slice = createMemo(() => props.items.slice(range().first, range().last + 1));
  const places = createMemo(() => new Map(props.items.map((item, index) => [props.key(item), index])));
  props.ref?.({
    reveal: (index) => {
      if (!box || !list) return;
      const at = offsets().found[index] ?? 0;
      const height = props.items[index] ? props.height(props.items[index] as T) : 0;
      const start = list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      // What sticks above the list (the tabs and the search) and what covers the bottom (a phone's bar) are left clear.
      const sticky = box.querySelector<HTMLElement>(".bar.sticky");
      const covered = sticky ? sticky.getBoundingClientRect().bottom - box.getBoundingClientRect().top : 0;
      const bottom = parseFloat(getComputedStyle(box).scrollPaddingBottom) || 0;
      const above = start + at - covered, below = start + at + height - (box.clientHeight - bottom);
      if (above < box.scrollTop) box.scrollTop = above;
      else if (below > box.scrollTop) box.scrollTop = below;
      measure();
    },
    top: () => box?.scrollTop ?? 0,
    to: (top) => { if (box) { box.scrollTop = top; measure(); } },
  });
  return (
    <ul ref={list} class={props.class} aria-label={props.label} style={{ "padding-block-start": `${offsets().found[range().first] ?? 0}px`, "padding-block-end": `${offsets().total - (offsets().found[range().last + 1] ?? offsets().total)}px` }}>
      <Keyed each={slice()} by={props.key}>{(item) => props.children(item, () => places().get(props.key(item())) ?? 0)}</Keyed>
    </ul>
  );
}
