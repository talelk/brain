import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { intlLocale } from "../../i18n";
import { Keyed } from "../../lib/keyed";
import { Icon } from "./Icon";

export interface Column<T> {
  readonly id: string;
  readonly header: string;
  readonly cell: (row: T) => JSX.Element;
  /** What the column is sorted by; a column without it is not sortable. */
  readonly sort?: (row: T) => string | number;
  readonly align?: "end";
  /** On a phone a row is a block: `title` heads it, `actions` ends it, `wide` takes a line to itself; the others stand under their heading. */
  readonly phone?: "title" | "actions" | "wide" | "hidden";
}

/**
 * Rows of records: a table from 640 px, and on a phone one block for each row, so nothing is cut and nothing scrolls sideways. The roles
 * are said, since the phone draws the cells as blocks.
 */
export function Table<T>(props: { label: string; rows: readonly T[]; by: (row: T) => string; columns: readonly Column<T>[]; /** The line under the table. */ count?: string; /** Rows of one group that stand together are drawn as one. */ group?: (row: T) => string }): JSX.Element {
  const [order, setOrder] = createSignal<{ id: string; down: boolean }>();
  const sorted = (): readonly T[] => {
    const chosen = order();
    const key = props.columns.find((column) => column.id === chosen?.id)?.sort;
    if (!chosen || !key) return props.rows;
    const collator = new Intl.Collator(intlLocale(), { numeric: true });
    return [...props.rows].sort((a, b) => { const x = key(a); const y = key(b); return (typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y))) * (chosen.down ? -1 : 1); });
  };
  /** The rows the next one belongs with. */
  const joined = createMemo((): ReadonlySet<string> => {
    const group = props.group;
    if (!group) return new Set();
    return new Set(sorted().filter((row, at, all) => at + 1 < all.length && group(all[at + 1]!) === group(row)).map(props.by));
  });
  const direction = (id: string): "ascending" | "descending" | undefined => (order()?.id === id ? (order()?.down ? "descending" : "ascending") : undefined);
  return (
    <div class="max-w-full">
      <table class="records" role="table" aria-label={props.label}>
        <thead role="rowgroup">
          <tr role="row">
            <For each={props.columns}>
              {(column) => (
                <th role="columnheader" scope="col" data-align={column.align} aria-sort={direction(column.id)}>
                  <Show when={column.sort} fallback={<span class={column.phone === "actions" ? "sr-only" : ""}>{column.header}</span>}>
                    {/* A phone sorts nothing: the heading is still said there. */}
                    <span class="records-said">{column.header}</span>
                    <button type="button" onClick={() => setOrder({ id: column.id, down: order()?.id === column.id ? !order()?.down : false })}>{column.header}<Show when={order()?.id === column.id}><Icon name={order()?.down ? "lucide-arrow-down" : "lucide-arrow-up"} class="size-3" /></Show></button>
                  </Show>
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <Keyed each={sorted()} by={props.by}>
            {(row) => (
              <tr role="row" data-joined={joined().has(props.by(row())) ? "" : undefined}>
                <For each={props.columns}>
                  {(column) => (
                    <td role="cell" data-align={column.align} data-phone={column.phone}>
                      <Show when={column.phone === undefined}><span class="records-label" aria-hidden="true">{column.header}</span></Show>
                      <div class="min-w-0">{column.cell(row())}</div>
                    </td>
                  )}
                </For>
              </tr>
            )}
          </Keyed>
        </tbody>
      </table>
      <Show when={props.count && props.rows.length > 0}><p class="px-1 pt-2 t-meta text-ink-3" role="status">{props.count}</p></Show>
    </div>
  );
}
