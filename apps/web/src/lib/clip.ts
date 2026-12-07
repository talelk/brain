/**
 * A line cut short by an ellipsis says its whole words when the pointer or the keyboard reaches it (a title, as a browser shows it): every
 * screen at once, with nothing to mark. The title is taken away again when the line fits.
 */
const cut = (from: EventTarget | null): HTMLElement | undefined => {
  for (let node = from instanceof HTMLElement ? from : null, depth = 0; node && depth < 4; node = node.parentElement, depth += 1) {
    if (getComputedStyle(node).textOverflow === "ellipsis") return node;
  }
  return undefined;
};
function check(event: Event): void {
  const node = cut(event.target);
  if (!node) return;
  if (node.scrollWidth > node.clientWidth + 1) { if (!node.title || "clip" in node.dataset) { node.title = node.textContent?.trim() ?? ""; node.dataset.clip = ""; } } else if ("clip" in node.dataset) { node.removeAttribute("title"); delete node.dataset.clip; }
}
document.addEventListener("pointerover", check, { passive: true });
document.addEventListener("focusin", check, { passive: true });
