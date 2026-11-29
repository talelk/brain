import { createEffect, For, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { direction } from "../../i18n";

export interface TabItem { readonly value: string; readonly label: JSX.Element; readonly href?: string }

/** On a phone the tabs scroll: the chosen one is brought into view. */
const reveal = (list: () => HTMLElement | undefined, chosen: () => string): void => {
  createEffect(() => { chosen(); requestAnimationFrame(() => list()?.querySelector<HTMLElement>('[aria-current="page"],[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" })); });
};

/** The sections of a part of the app, each at its own address. */
export function LinkTabs(props: { label: string; value: string; items: ReadonlyArray<TabItem & { href: string }>; class?: string }): JSX.Element {
  let list: HTMLDivElement | undefined;
  reveal(() => list, () => props.value);
  return (
    <nav aria-label={props.label} class={props.class}>
      <div class="tabs" ref={list}>
        <For each={props.items.map((item) => item.value)}>
          {(value) => {
            const item = (): TabItem & { href: string } => props.items.find((entry) => entry.value === value) as TabItem & { href: string };
            return <A href={item().href} class="tab" aria-current={props.value === value ? "page" : undefined} end noScroll>{item().label}</A>;
          }}
        </For>
      </div>
    </nav>
  );
}

/** The views of one page: a tab list whose chosen panel is `children`. Arrow keys move along it in the direction the page reads. */
export function Tabs(props: { id: string; label: string; value: string; items: readonly TabItem[]; onChange: (value: string) => void; class?: string; panelClass?: string; children: JSX.Element }): JSX.Element {
  let list: HTMLDivElement | undefined;
  reveal(() => list, () => props.value);
  const move = (event: KeyboardEvent): void => {
    const forward = direction() === "rtl" ? "ArrowLeft" : "ArrowRight";
    const back = direction() === "rtl" ? "ArrowRight" : "ArrowLeft";
    const at = props.items.findIndex((item) => item.value === props.value);
    const next = event.key === forward ? at + 1 : event.key === back ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? props.items.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const item = props.items[(next + props.items.length) % props.items.length] as TabItem;
    props.onChange(item.value);
    list?.querySelector<HTMLElement>(`#${props.id}-tab-${item.value}`)?.focus();
  };
  return (
    <div class={props.class}>
      <div class="tabs" role="tablist" aria-label={props.label} ref={list} onKeyDown={move}>
        <For each={props.items.map((item) => item.value)}>
          {(value) => (
            <button type="button" role="tab" id={`${props.id}-tab-${value}`} class="tab" aria-selected={props.value === value} aria-controls={`${props.id}-panel`} tabindex={props.value === value ? 0 : -1} onClick={() => props.onChange(value)}>
              {props.items.find((entry) => entry.value === value)?.label}
            </button>
          )}
        </For>
      </div>
      <div role="tabpanel" id={`${props.id}-panel`} aria-labelledby={`${props.id}-tab-${props.value}`} class={props.panelClass}>{props.children}</div>
    </div>
  );
}
