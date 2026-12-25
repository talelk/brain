import { createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor, type JSX } from "solid-js";
import { Keyed } from "../../lib/keyed";

/**
 * A long list that draws only what is on screen and a few rows either side, in the page's own scroll box, so that a thousand goals stay at a few
 * hundred elements (docs/architecture.md section 10, "Long lists"). Every item has a height the list knows, so the rows above and below stand as
 * space and nothing moves while it is scrolled. It holds no data of its own: `at` says where the list is, `reveal` brings an item into view.
 */
export interface WindowedList { /** Scrolls so that the item at this index is in view, below what sticks at the top, and draws it now. */ reveal: (index: number) => void; /** The scroll box's position, for a page that comes back to it. */ top: () => number; /** Moves the scroll box back to a position it had. */ to: (top: number) => void }

const OVERSCAN = 6;
/** The size a height was drawn for (16 px to the rem): a person who sets a larger text size gets rows that grow with it, so no text is clipped or overlaps. */
let rem: number | undefined;
export const scaled = (px: number): number => {
  rem ??= typeof document === "undefined" ? 1 : Math.max(1, (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16);
  return Math.round(px * rem);
};
/** A row that has focus stays drawn while it is no further than this many rows from the window, so that scrolling does not drop the keyboard's place. */
const KEEP_FOCUS = 24;

export function Windowed<T>(props: {
  items: readonly T[]; key: (item: T) => string; height: (item: T) => number; label: string;
  children: (item: Accessor<T>, index: Accessor<number>) => JSX.Element;
  /** The last index drawn, whenever the window moves: the page reads more when it nears the end. */
  onNear?: (last: number) => void; ref?: (list: WindowedList) => void; class?: string;
  /** The heights are estimates: each row drawn is measured, and its height is kept for as long as the list holds it (a card that opens, a row that wraps, a bar that holds lanes). */
  measure?: boolean;
  /** Which items are the list's entries for a screen reader (a heading or a "show more" line is not): all by default. */
  counted?: (item: T) => boolean;
}): JSX.Element {
  let list: HTMLUListElement | undefined;
  /** What is scrolled, how much of it shows, and where the list begins in it. */
  const [view, setView] = createSignal({ top: 0, size: 0, start: 0 });
  let box: HTMLElement | null = null;
  let waiting = 0;
  /** The offsets of every item: where it starts, and the whole height at the end. */
  const [seen, setSeen] = createSignal(new Map<string, number>());
  const heightOf = (item: T): number => (props.measure ? seen().get(props.key(item)) : undefined) ?? props.height(item);
  const offsets = createMemo(() => { let sum = 0; const found = props.items.map((item) => { const at = sum; sum += heightOf(item); return at; }); return { found, total: sum }; });
  /** The item that has focus, so that it stays drawn. */
  const [pinned, setPinned] = createSignal<number>();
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
    const pin = pinned();
    if (pin !== undefined && pin >= 0 && pin < found.length) {
      if (pin < first && first - pin <= KEEP_FOCUS) return { first: pin, last };
      if (pin > last && pin - last <= KEEP_FOCUS) return { first, last: pin };
    }
    return { first, last };
  });
  const pin = (event: FocusEvent): void => {
    const row = (event.target as HTMLElement).closest("ul > li");
    if (!list || !row || row.parentElement !== list) return;
    setPinned(range().first + Array.prototype.indexOf.call(list.children, row));
  };
  const unpin = (event: FocusEvent): void => { if (!list?.contains(event.relatedTarget as Node | null)) setPinned(undefined); };
  const measure = (): void => {
    if (!box || !list) return;
    const start = list.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    setView({ top: box.scrollTop, size: box.clientHeight, start });
  };
  /** The drawn rows' own heights, read as they change; a row that is no longer drawn keeps the height it had. */
  let watch: ResizeObserver | undefined;
  onCleanup(() => watch?.disconnect());
  const soon = (): void => { if (waiting === 0) waiting = requestAnimationFrame(() => { waiting = 0; measure(); }); };
  onMount(() => {
    box = list?.closest<HTMLElement>("[data-windowed-box],[data-slot=app-shell-content]") ?? null;
    if (!box) return;
    // Rows of a known height never move, so there is nothing for the browser to hold in place: its scroll anchoring would undo each `reveal`.
    if (!props.measure) { const held = box; held.style.setProperty("overflow-anchor", "none"); onCleanup(() => held.style.removeProperty("overflow-anchor")); }
    box.addEventListener("scroll", soon, { passive: true });
    window.addEventListener("resize", soon);
    measure();
    onCleanup(() => { box?.removeEventListener("scroll", soon); window.removeEventListener("resize", soon); cancelAnimationFrame(waiting); });
  });
  // The list's own place in the scroll box moves when what is above it grows or shrinks.
  createEffect(() => { offsets(); queueMicrotask(measure); });
  createEffect(() => { offsets(); if (pinned() !== undefined && !list?.contains(document.activeElement)) setPinned(undefined); });
  createEffect(() => { const { last } = range(); props.onNear?.(last); });
  const slice = createMemo(() => props.items.slice(range().first, range().last + 1));
  createEffect(() => {
    const drawn = slice();
    if (!props.measure || typeof ResizeObserver === "undefined") return;
    queueMicrotask(() => {
      watch ??= new ResizeObserver((changes) => {
        const next = new Map(seen());
        let moved = false;
        for (const change of changes) {
          const id = (change.target as HTMLElement).dataset["windowKey"] ?? "";
          const size = Math.round((change.target as HTMLElement).getBoundingClientRect().height);
          if (size > 0 && next.get(id) !== size) { next.set(id, size); moved = true; }
        }
        if (moved) setSeen(next);
      });
      drawn.forEach((item, at) => { const row = list?.children[at] as HTMLElement | undefined; if (row) { row.dataset["windowKey"] = props.key(item); watch?.observe(row); } });
    });
  });
  // A screen reader is told where a drawn row stands in the whole list, not in the few drawn; a row that says so itself keeps its words.
  const ranks = createMemo(() => { let n = 0; return { each: props.items.map((item) => (props.counted && !props.counted(item) ? 0 : ++n)), total: n }; });
  createEffect(() => {
    const first = range().first;
    const { each, total } = ranks();
    slice();
    queueMicrotask(() => {
      Array.from(list?.children ?? []).forEach((row, at) => {
        const place = each[first + at] ?? 0;
        if (place === 0 || (row.hasAttribute("aria-setsize") && !row.hasAttribute("data-ranked"))) return;
        row.setAttribute("data-ranked", "");
        row.setAttribute("aria-setsize", String(total));
        row.setAttribute("aria-posinset", String(place));
      });
    });
  });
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
    <ul ref={list} class={props.class} aria-label={props.label} onFocusIn={pin} onFocusOut={unpin} style={{ "padding-block-start": `${offsets().found[range().first] ?? 0}px`, "padding-block-end": `${offsets().total - (offsets().found[range().last + 1] ?? offsets().total)}px` }}>
      <Keyed each={slice()} by={props.key}>{(item) => props.children(item, () => places().get(props.key(item())) ?? 0)}</Keyed>
    </ul>
  );
}
