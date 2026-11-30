import { For, Show, type JSX } from "solid-js";
import type { ChainLink } from "@brain/contracts";
import { tn } from "../../i18n";
import { DENSE_FROM, progressOf } from "../../lib/progress";

/** The progress of a goal as its chain: one link per step, filled green only when the step is verified. The words say the same. */
export function ChainProgress(props: { links: readonly ChainLink[]; /** Writes the count beside the chain. */ count?: boolean; /** What waits is not the reader's to decide. */ others?: boolean; class?: string }): JSX.Element {
  const progress = (): ReturnType<typeof progressOf> => progressOf(props.links);
  const words = (): string => tn("chain.label", progress().total, { done: progress().done, verified: progress().verified });
  return (
    <Show when={props.links.length > 0}>
      <span class={`flex min-w-0 items-center gap-2 ${props.class ?? ""}`}>
        <span class="links" role="img" aria-label={words()} title={words()} data-dense={props.links.length >= DENSE_FROM ? "" : undefined} data-single={props.links.length === 1 ? "" : undefined} data-others={props.others ? "" : undefined}>
          <For each={props.links}>{(link) => <i data-link={link} class={link === "running" ? "working" : undefined} />}</For>
        </span>
        <Show when={props.count}><span class="t-meta whitespace-nowrap text-ink-3 tabular-nums" aria-hidden="true" dir="ltr">{progress().done}/{progress().total}</span></Show>
      </span>
    </Show>
  );
}
