import { createEffect, createMemo, createSignal, Match, onCleanup, onMount, Switch, type Accessor, type JSX } from "solid-js";
import { tn } from "../../i18n";
import { Icon } from "../ui/Icon";
import { Count } from "../ui/StateWord";
import { Windowed, scaled, type WindowedList } from "./Windowed";

/**
 * A list of rows in named groups, for the lists that are read whole and may be long (the queue, the schedules): each group is a heading with the
 * count of its rows that opens and closes, shows its first rows and asks for more, and the rows drawn are a window of what is open
 * (docs/architecture.md section 10, "Long lists"). A list that is short is open all through, so a few rows read as they always did.
 */
export interface Group<T> {
  readonly key: string;
  readonly label: JSX.Element | string;
  readonly entries: readonly T[];
  /** The count is orange: what waits for the person. */
  readonly needs?: boolean;
}

/** A list of this many rows or fewer opens every group; a longer one opens only the first. */
const OPEN_ALL = 30;
/** The rows a group shows first, and each time it is asked for more. */
const FIRST = 10;
const MORE = 40;
const HEADING_PX = 40;
const MORE_PX = 44;

type Item<T> = { readonly kind: "heading"; readonly key: string; readonly group: Group<T>; readonly open: boolean } | { readonly kind: "row"; readonly key: string; readonly entry: T } | { readonly kind: "more"; readonly key: string; readonly group: Group<T>; readonly left: number };

export function GroupedList<T>(props: {
  /** The level of the groups' headings: one below the heading the list stands under. */ level: 2 | 3;
  /** What a heading's count counts, said to a screen reader: "12 tasks". */ unit: (n: number) => string;
  groups: readonly Group<T>[]; keyOf: (entry: T) => string; /** What a row is estimated to take; the rows drawn are measured. */ height: number; label: string;
  /** A row: an `li` that carries `data-key` as `keyOf` says and holds the link the keys go to. */ children: (entry: Accessor<T>, index: Accessor<number>) => JSX.Element;
}): JSX.Element {
  const total = (): number => props.groups.reduce((sum, group) => sum + group.entries.length, 0);
  /** What a person opened or closed, by group; every other group is as `OPEN_ALL` says. */
  const [chosen, setChosen] = createSignal<ReadonlyMap<string, boolean>>(new Map());
  const [shown, setShown] = createSignal<ReadonlyMap<string, number>>(new Map());
  // The group a long list opens by itself stays the same one while it exists, however the groups are sorted again by a refresh.
  const leading = createMemo((was: string | undefined): string | undefined => { const keys = props.groups.map((group) => group.key); return was !== undefined && keys.includes(was) ? was : keys[0]; }, undefined);
  const isOpen = (group: Group<T>): boolean => (chosen().get(group.key) ?? (total() <= OPEN_ALL || group.key === leading()));
  const items = createMemo((): Item<T>[] => {
    const list: Item<T>[] = [];
    props.groups.forEach((group) => {
      const open = isOpen(group);
      list.push({ kind: "heading", key: `group:${group.key}`, group, open });
      if (!open) return;
      const upto = shown().get(group.key) ?? FIRST;
      // A group of a few more than the first page is shown whole: "show 3 more" costs a click and saves nothing.
      const drawn = group.entries.length <= upto + 5 ? group.entries.length : upto;
      for (const entry of group.entries.slice(0, drawn)) list.push({ kind: "row", key: props.keyOf(entry), entry });
      if (drawn < group.entries.length) list.push({ kind: "more", key: `more:${group.key}`, group, left: group.entries.length - drawn });
    });
    return list;
  });
  const height = (item: Item<T>): number => scaled(item.kind === "heading" ? HEADING_PX : item.kind === "more" ? MORE_PX : props.height);
  const toggle = (group: Group<T>, open: boolean): void => { setChosen(new Map(chosen()).set(group.key, !open)); };
  const more = (group: Group<T>): void => { setShown(new Map(shown()).set(group.key, (shown().get(group.key) ?? FIRST) + MORE)); };

  // The keys: j and k move over the rows, the link of the row has the focus.
  let list: WindowedList | undefined;
  let box: HTMLDivElement | undefined;
  const [active, setActive] = createSignal<string>();
  const move = (step: 1 | -1): void => {
    const rows = items().flatMap((item, index) => (item.kind === "row" ? [{ index, key: item.key }] : []));
    if (rows.length === 0) return;
    const from = rows.findIndex((row) => row.key === active());
    const to = rows[Math.max(0, Math.min(rows.length - 1, from < 0 ? (step === 1 ? 0 : rows.length - 1) : from + step))];
    if (!to) return;
    setActive(to.key);
    list?.reveal(to.index);
    queueMicrotask(() => box?.querySelector<HTMLElement>(`[data-key="${CSS.escape(to.key)}"] a, [data-key="${CSS.escape(to.key)}"] button`)?.focus({ preventScroll: true }));
  };
  const keys = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || target.closest("input,textarea,select,[contenteditable],[role=dialog],[role=menu],[role=listbox]")) return;
    const inList = box?.contains(target) === true;
    if (!inList && target !== document.body && target.id !== "app-shell-content") return;
    if (event.key === "j") { event.preventDefault(); move(1); }
    else if (event.key === "k") { event.preventDefault(); move(-1); }
  };
  onMount(() => document.addEventListener("keydown", keys));
  onCleanup(() => document.removeEventListener("keydown", keys));
  createEffect(() => { const keysNow = new Set(items().map((item) => item.key)); const now = active(); if (now !== undefined && !keysNow.has(now)) setActive(undefined); });
  const places = createMemo(() => new Map(props.groups.flatMap((group) => group.entries).map((entry, index) => [props.keyOf(entry), index + 1])));

  return (
    <div ref={box} class="relative overflow-hidden rounded-card border border-rule bg-sheet" onFocusIn={(event) => { const row = (event.target as HTMLElement).closest<HTMLElement>("[data-key]"); if (row?.dataset["key"] && row.dataset["key"] !== active()) setActive(row.dataset["key"]); }}>
      <Windowed measure items={items()} key={(item) => item.key} height={height} counted={(item) => item.kind === "row"} label={props.label} class="divide-y divide-rule" ref={(api) => { list = api; }}>
        {(item, index) => (
          <Switch>
            <Match when={item().kind === "row" && (item() as Extract<Item<T>, { kind: "row" }>)}>{(row) => props.children(() => row().entry, () => places().get(row().key) ?? index() + 1)}</Match>
            <Match when={item().kind === "heading" && (item() as Extract<Item<T>, { kind: "heading" }>)}>
              {(heading) => (
                <li class="group-heading" style={{ "min-height": `${scaled(HEADING_PX)}px` }} data-testid="group">
                  <div role="heading" aria-level={props.level} class="m-0 flex min-w-0 flex-1 text-base font-normal">
                    <button type="button" class="flex min-w-0 flex-1 items-center gap-2 rounded-control py-1 text-start t-text font-semibold text-ink" aria-expanded={heading().open} onClick={() => toggle(heading().group, heading().open)}>
                      <Icon name="lucide-chevron-right" class={`size-4 shrink-0 text-ink-3 transition-transform ${heading().open ? "rotate-90 rtl:-rotate-90" : "rtl:rotate-180"}`} />
                      <span class="min-w-0 line-clamp-2" dir="auto" title={typeof heading().group.label === "string" ? (heading().group.label as string) : undefined}>{heading().group.label}</span>
                      <Count n={heading().group.entries.length} label={props.unit(heading().group.entries.length)} needs={heading().group.needs === true} />
                    </button>
                  </div>
                </li>
              )}
            </Match>
            <Match when={item().kind === "more" && (item() as Extract<Item<T>, { kind: "more" }>)}>
              {(more_) => (
                <li class="flex items-center px-(--pad)" style={{ height: `${scaled(MORE_PX)}px` }}>
                  <button type="button" class="link t-text" onClick={() => more(more_().group)}>{tn("work.more", Math.min(MORE, more_().left), { left: more_().left })}</button>
                </li>
              )}
            </Match>
          </Switch>
        )}
      </Windowed>
    </div>
  );
}
