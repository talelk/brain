import { createSignal, Show, type JSX } from "solid-js";
import { t } from "../i18n";
import { Markdown } from "./Markdown";

/** More of a goal's own words than this are folded. */
const LONG = 420;
const LINES = 6;

/** The words a goal or a step was given, as they read; a long one is folded until the person asks for all of it. */
export function GoalText(props: { text: string; /** A goal as a person or a Play gave it, whose line ends are kept. */ breaks?: boolean; /** In a bubble: no box of its own. */ plain?: boolean }): JSX.Element {
  const [whole, setWhole] = createSignal(false);
  const long = (): boolean => props.text.length > LONG || props.text.split("\n").length > LINES;
  return (
    <div>
      <div class={`relative ${props.plain ? "" : "rounded-card bg-paper px-4 py-3"} ${long() && !whole() ? "max-h-40 overflow-hidden" : ""}`}>
        <Markdown text={props.text} breaks={props.breaks} />
        <Show when={long() && !whole()}><div class={`pointer-events-none absolute inset-x-0 bottom-0 h-12 rounded-b-card bg-gradient-to-t ${props.plain ? "from-accent-soft" : "from-paper"} to-transparent`} /></Show>
      </div>
      <Show when={long()}><button type="button" class="link mt-1 t-text" aria-expanded={whole()} onClick={() => setWhole(!whole())}>{t(whole() ? "goal.understood.less" : "goal.understood.more")}</button></Show>
    </div>
  );
}
