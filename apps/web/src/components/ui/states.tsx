import { createMemo, createSignal, For, Match, onCleanup, Show, Switch, type Accessor, type JSX } from "solid-js";
import { Button, Skeleton } from "@talelk/newui-atoms";
import type { Problem } from "@brain/contracts";
import type { ApiFailure } from "../../data/api";
import { t } from "../../i18n";
import { explain } from "../../lib/errors";
import { said } from "../../lib/said";
import { Disclosure } from "./Disclosure";
import { Icon } from "./Icon";

/** The states every page can be in besides showing its content: loading, empty, refused and offline (docs/architecture.md section 10). */

/** Each thing to fix, with the file or the field it names. */
function Problems(props: { problems: readonly Problem[] }): JSX.Element {
  return (
    <Show when={props.problems.length > 0}>
      <ul class="mt-1.5 flex flex-col gap-1 t-text text-ink">
        <For each={props.problems}>{(problem) => <li><Show when={problem.path}><code class="t-code code-ltr me-2 font-medium">{problem.path}</code></Show>{said(problem.message)}</li>}</For>
      </ul>
    </Show>
  );
}

/**
 * A refusal shown where it happened: what failed in plain words, Try again, and the code and message under Details.
 * `problems` replaces the refusal's own list when the screen shows some of them elsewhere.
 */
export function Failure(props: { error: ApiFailure | undefined; retry?: () => void; class?: string; problems?: readonly Problem[]; /** The sentence for a folder refused, where "save again" is not what to do. */ refused?: string }): JSX.Element {
  return (
    <Show when={props.error}>
      {(error) => {
        const words = (): ReturnType<typeof explain> => explain(error());
        return (
          <div class={`enter flex gap-3 rounded-card border border-bad bg-bad-soft px-4 py-3 ${props.class ?? ""}`} role="alert">
            <Icon name="lucide-circle-x" class="mt-0.5 size-4 text-bad" />
            <div class="min-w-0 flex-1">
              <p class="t-text font-medium text-ink" dir="auto">{props.refused && error().code === "INVALID_WORKSPACE" ? props.refused : words().title}</p>
              <Problems problems={props.problems ?? error().problems} />
              <Show when={words().detail}>
                {(detail) => (
                  <Disclosure class="mt-1.5" summary={t("common.details")}>
                    <p class="t-meta text-ink-2"><code class="t-code code-ltr">{detail().code}</code><Show when={detail().message}> <bdi>{detail().message}</bdi></Show></p>
                  </Disclosure>
                )}
              </Show>
              <Show when={props.retry}><Button class="mt-2" variant="outline" size="sm" iconLeft="lucide-rotate-cw" onClick={() => props.retry?.()}>{t("action.retry")}</Button></Show>
            </div>
          </div>
        );
      }}
    </Show>
  );
}

/** A page with nothing on it yet: an icon, one sentence on what appears here, and at most one action. */
export function Empty(props: { icon?: string; title: string; description?: string | undefined; action?: JSX.Element; /** A page's one empty state is framed; one inside a list is not. */ bordered?: boolean; class?: string }): JSX.Element {
  return (
    <div class={`flex flex-col items-center gap-2 px-4 py-10 text-center ${props.bordered ? "rounded-card border border-dashed border-rule-2" : ""} ${props.class ?? ""}`} data-testid="empty">
      <Show when={props.icon}>{(icon) => <span class="mb-1 grid size-10 place-items-center rounded-full bg-wash text-ink-3"><Icon name={icon()} class="size-5" /></span>}</Show>
      <p class="t-head text-ink">{props.title}</p>
      <Show when={props.description}><p class="max-w-[28rem] t-text text-ink-2">{props.description}</p></Show>
      <Show when={props.action}><div class="mt-2">{props.action}</div></Show>
    </div>
  );
}

/** A list the filters leave empty: the same sentence and one way out everywhere, naming how many filters are set. */
export function NoMatch(props: { title: string; description?: string | undefined; /** The filters set (words typed count as one). */ count?: number; /** The way out; the button says `label`, "Clear filters" unless the page names it. */ onClear?: () => void; label?: string }): JSX.Element {
  return (
    <Empty bordered icon="lucide-search-x" title={props.title} description={props.description}
      action={<Show when={props.onClear}>{(clear) => <Button variant="outline" size="md" onClick={() => clear()()}>{props.label ?? t("filters.clear")}{props.count ? ` (${props.count})` : ""}</Button>}</Show>} />
  );
}

/** What the page will look like, in grey, while its first answer is on its way: the same blocks in the same places, so nothing jumps when the answer lands. */
export type LoadingShape = "lines" | "table" | "split" | "cards" | "form";
/** A quick answer shows no skeleton at all. */
const SKELETON_AFTER_MS = 150;
const bar = (size: string): JSX.Element => <Skeleton class={size} />;
export function Loading(props: { shape?: LoadingShape }): JSX.Element {
  const [shown, setShown] = createSignal(false);
  const timer = setTimeout(() => setShown(true), SKELETON_AFTER_MS);
  onCleanup(() => clearTimeout(timer));
  const rows = (count: number, size: string): JSX.Element => <For each={Array.from({ length: count })}>{() => bar(size)}</For>;
  return (
    <div role="status" aria-label={t("common.loading")} class="flex min-h-10 flex-col gap-4 py-2">
      <Show when={shown()}>
        <Switch fallback={<Skeleton lines={3} />}>
          <Match when={props.shape === "table"}>
            <div class="flex gap-3">{bar("h-9 flex-1 max-w-80")}{bar("h-9 w-44 max-sm:hidden")}</div>
            <div class="flex flex-col gap-px overflow-hidden rounded-card">{rows(6, "h-(--row) w-full rounded-none")}</div>
          </Match>
          <Match when={props.shape === "split"}>
            <div class="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
              <div class="flex flex-col gap-3">{rows(5, "h-(--row) w-full")}</div>
              <div class="max-lg:hidden">{bar("h-80 w-full")}</div>
            </div>
          </Match>
          <Match when={props.shape === "cards"}>
            <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{rows(4, "h-24 w-full")}</div>
            <div class="grid gap-3 lg:grid-cols-2">{rows(2, "h-44 w-full")}</div>
          </Match>
          <Match when={props.shape === "form"}>
            <div class="flex max-w-2xl flex-col gap-4">{bar("h-4 w-24")}{bar("h-9 w-full")}{bar("h-4 w-32")}{bar("h-20 w-full")}{bar("h-4 w-24")}{bar("h-9 w-2/3")}</div>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

/** Shows `children` with the data once it is there; the refusal or a quiet wait until then. A newer answer updates the page in place. */
export function Ready<T>(props: { data: T | undefined; error: ApiFailure | undefined; retry?: () => void; shape?: LoadingShape; children: (data: Accessor<T>) => JSX.Element }): JSX.Element {
  const failed = createMemo(() => props.error);
  return (
    <Show when={props.data} fallback={<Show when={failed()} fallback={<Loading shape={props.shape} />}><Failure error={failed()} retry={props.retry} /></Show>}>
      {(data) => props.children(data as Accessor<T>)}
    </Show>
  );
}
