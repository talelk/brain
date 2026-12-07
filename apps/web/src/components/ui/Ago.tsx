import { createSignal, onCleanup, type JSX } from "solid-js";
import { ago, dateTime } from "../../lib/format";

/** One clock for every relative time on the page: a minute, started with the first one shown and stopped with the last. */
const [minute, tick] = createSignal(Date.now());
let shown = 0;
let timer: ReturnType<typeof setInterval> | undefined;
function watch(): void {
  shown += 1;
  if (shown === 1) { tick(Date.now()); timer = setInterval(() => tick(Date.now()), 60_000); }
  onCleanup(() => { shown -= 1; if (shown === 0) clearInterval(timer); });
}

/** "3 minutes ago", with the date and the time for whoever points at it; it keeps up with the clock. */
export function Ago(props: { at: number; class?: string; /** The short form ("2 min. ago"), for a column. */ narrow?: boolean }): JSX.Element {
  watch();
  return <time class={props.class} datetime={new Date(props.at).toISOString()} title={dateTime(props.at)}>{ago(props.at, Math.max(minute(), Date.now()), props.narrow)}</time>;
}
