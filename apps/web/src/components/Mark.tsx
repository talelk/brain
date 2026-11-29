import type { JSX } from "solid-js";

/** Two links of a chain: the mark of the app, and the unit its progress is drawn in. */
export const Mark = (props: { class?: string }): JSX.Element => (
  <svg viewBox="0 0 28 28" class={props.class ?? "size-6"} fill="none" stroke="currentColor" stroke-width="3.2" aria-hidden="true">
    <rect x="3" y="3" width="11" height="17" rx="5.5" />
    <rect x="14" y="8" width="11" height="17" rx="5.5" />
  </svg>
);
