/**
 * A button that shows more of a list (`data-more`) disappears when the last of it is shown, and focus with it: a keyboard or screen-reader
 * user would start again from the top of the page. Where focus is lost, it goes to the line that says how many are shown, or else to the
 * nearest part of the page that is still there.
 */
const WATCHED_MS = 10_000;

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-more]") : null;
  if (!button) return;
  const chain: Element[] = [];
  for (let up = button.parentElement; up && chain.length < 4; up = up.parentElement) chain.push(up);
  const root = chain.at(-1);
  if (!root) return;
  const watch = new MutationObserver(() => {
    if (button.isConnected) return;
    watch.disconnect();
    clearTimeout(timer);
    // Something else already has focus (a dialog, the next button): leave it.
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const home = chain.find((one) => one.isConnected);
    const target = home?.querySelector<HTMLElement>('[role="status"]') ?? (home instanceof HTMLElement ? home : null);
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  });
  watch.observe(root, { childList: true, subtree: true });
  const timer = setTimeout(() => watch.disconnect(), WATCHED_MS);
}, true);
