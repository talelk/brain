import { createRenderEffect, createRoot, lazy } from "solid-js";
import { render } from "solid-js/web";
import { UIProvider } from "@talelk/newui-atoms";
import { App } from "./app";
import { direction, loadLocale, locale, t } from "./i18n";
import { onlyAhead } from "./lib/preload";
import "./lib/theme";
import "./lib/density";
import "./lib/clip";
import "./lib/more";
import "./index.css";

/** A page's code that is gone when it is needed (the app was deployed again while this tab was open): load the new app once. */
window.addEventListener("vite:preloadError", () => { if (onlyAhead()) return; try { if (sessionStorage.getItem("brain.reloaded") === "1") return; sessionStorage.setItem("brain.reloaded", "1"); } catch { /* reload anyway */ } location.reload(); });
/** Where menus and dialogs are drawn: a named section of the page, so a screen reader finds what opened, and a dialog's header stays its own. */
function layers(): HTMLElement {
  const element = document.body.appendChild(document.createElement("section"));
  createRoot(() => createRenderEffect(() => element.setAttribute("aria-label", t("shell.layers"))));
  return element;
}

/** Where messages of what was done appear: its code comes once the page is drawn, long before there is anything to say. */
const Toasts = lazy(() => import("./components/Toasts"));

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
document.documentElement.lang = locale();
document.documentElement.dir = direction();
// The chosen language arrives before the first paint, so the page never flashes English first.
void loadLocale(locale()).catch(() => undefined).finally(() => {
  /** Made once: a prop is read many times. */
  const mount = layers();
  render(() => <UIProvider dir={direction()} portalTarget={mount}><App /><Toasts /></UIProvider>, root);
  setTimeout(() => { try { sessionStorage.removeItem("brain.reloaded"); } catch { /* nothing to clear */ } }, 10_000);
});
