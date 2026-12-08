import { createSignal } from "solid-js";

/** How much a list holds of the screen: rows of 56 px with their second line, or of 40 px (docs/architecture.md section 10). Remembered in this browser, like the theme. */
export type Density = "comfortable" | "compact";
const KEY = "brain.density";
const stored = (): Density => { try { return localStorage.getItem(KEY) === "compact" ? "compact" : "comfortable"; } catch { return "comfortable"; } };
const [shown, show] = createSignal<Density>(stored());
const stamp = (): void => { document.documentElement.dataset.density = shown(); };
stamp();
export const density = shown;
export function setDensity(next: Density): void {
  show(next);
  stamp();
  try { localStorage.setItem(KEY, next); } catch { /* the choice holds until the page is closed */ }
}
