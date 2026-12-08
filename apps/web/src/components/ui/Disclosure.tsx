import { createSignal, Show, untrack, type JSX } from "solid-js";
import { t } from "../../i18n";
import { Icon } from "./Icon";

const KEY = "brain.details.";
const recall = (id: string): boolean | undefined => { try { const saved = localStorage.getItem(KEY + id); return saved === null ? undefined : saved === "1"; } catch { return undefined; } };
const keep = (id: string, open: boolean): void => { try { localStorage.setItem(KEY + id, open ? "1" : "0"); } catch { /* a per-browser convenience only */ } };

/** What was opened in a row of a windowed list, by the row's key, so that a row that scrolls out of the window and comes back is still open. For this page only. */
const opened = new Set<string>();

/**
 * The second level of a screen (progressive disclosure): "Details", closed until a person asks. With an `id`, whether it is open is
 * remembered in this browser for the next time that kind of detail is shown.
 */
export function Disclosure(props: { summary?: JSX.Element; id?: string; /** Open whatever was remembered, as for a link to what is inside. */ open?: boolean; /** Open until a person closes it: what was remembered wins. */ initial?: boolean; /** The row this stands in, in a list that draws only the rows near the view: what a person opened stays open when the row is drawn again. */ row?: string; class?: string; onOpen?: () => void; /** What is inside is made when it is first opened, and kept: a list of a hundred of them costs nothing while they are shut. */ lazy?: boolean; children: JSX.Element }): JSX.Element {
  const start = untrack(() => props.open === true || (props.row !== undefined && opened.has(props.row)) || (props.id !== undefined ? (recall(props.id) ?? props.initial === true) : props.initial === true));
  const [made, setMade] = createSignal(start);
  return (
    <details class={props.class} open={start} onToggle={(event) => { const open = event.currentTarget.open; if (props.id) keep(props.id, open); if (props.row !== undefined) { if (open) opened.add(props.row); else opened.delete(props.row); } if (open) { setMade(true); props.onOpen?.(); } }}>
      <summary class="flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded-control py-1 t-text font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
        <Icon name="lucide-chevron-right" class="details-mark size-4" />
        {props.summary ?? t("common.details")}
      </summary>
      <div class="mt-2 flex flex-col gap-4"><Show when={!props.lazy || made()}>{props.children}</Show></div>
    </details>
  );
}
