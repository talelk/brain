import { createEffect, createMemo, onCleanup, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Icon } from "./Icon";

/** The widths of content: text to read, lists to scan, and drawings that take the whole screen. */
const WIDTH = { reading: "max-w-[47.5rem]", list: "max-w-[70rem]", full: "max-w-none" } as const;
export type PageWidth = keyof typeof WIDTH;

export interface PageHeaderProps {
  /** The page's one heading. */
  readonly title: JSX.Element;
  /** The words of the browser tab; the title when it is text. */
  readonly text?: string | undefined;
  /** One sentence on what the page is. */
  readonly description?: JSX.Element;
  readonly actions?: JSX.Element;
  /** A way back, where the switcher and the navigation do not already say it. */
  readonly back?: { readonly href: string; readonly label: string } | undefined;
}

/** Title, one sentence, actions: the head of every page. */
export function PageHeader(props: PageHeaderProps): JSX.Element {
  const title = createMemo(() => props.title);
  const description = createMemo(() => props.description);
  createEffect(() => { const text = props.text ?? (typeof title() === "string" ? (title() as string) : undefined); document.title = text ? `${text} · Brain` : "Brain"; });
  onCleanup(() => { document.title = "Brain"; });
  return (
    <header class="mb-5 flex flex-col gap-1 max-sm:mb-1" data-slot="page-header">
      <Show when={props.back}>
        {(back) => <A href={back().href} class="-ms-1 flex w-fit items-center gap-1 rounded-control px-1 py-0.5 t-meta font-medium text-ink-2 hover:text-ink"><Icon name="lucide-arrow-left" class="size-4 rtl:rotate-180" />{back().label}</A>}
      </Show>
      <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 max-sm:items-center max-sm:gap-x-2">
        <div class="min-w-0 flex-1 basis-64 max-sm:basis-16">
          <h1 class="t-title text-ink [overflow-wrap:break-word]">{title()}</h1>
          <Show when={description()}><p class="mt-0.5 max-w-[42rem] t-text text-ink-2 max-sm:line-clamp-1">{description()}</p></Show>
        </div>
        <Show when={props.actions}><div class="flex items-center gap-2 max-sm:gap-1 sm:flex-wrap">{props.actions}</div></Show>
      </div>
    </header>
  );
}

/** A page: its header and its content, as wide as its kind of content reads best. */
export function Page(props: PageHeaderProps & { width?: PageWidth; class?: string; children: JSX.Element }): JSX.Element {
  return (
    <div class={`mx-auto w-full ${WIDTH[props.width ?? "list"]} ${props.class ?? ""}`}>
      <PageHeader title={props.title} text={props.text} description={props.description} actions={props.actions} back={props.back} />
      {props.children}
    </div>
  );
}
