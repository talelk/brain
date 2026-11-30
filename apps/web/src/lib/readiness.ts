import type { ReadinessFix, ReadinessItem } from "@brain/contracts";

/** What the app does with a workspace's readiness (docs/model.md, "Readiness"). Pure, so it is tested by itself. */

/** Where an item is put right: a page of this workspace, or of the one the item names by its address. */
export function fixHref(fix: ReadinessFix, slug: string): string {
  const base = `/w/${fix.workspace ?? slug}`;
  const anchor = fix.anchor === undefined ? "" : encodeURIComponent(fix.anchor);
  switch (fix.screen) {
    case "general": return `${base}/settings/general${anchor ? `?open=${anchor}` : ""}`;
    case "health": return `${base}/settings/health${anchor ? `?open=${anchor}` : ""}`;
    case "agents": case "tools": return `${base}/settings/${fix.screen}${anchor ? `/${anchor}` : ""}`;
    case "files": return `${base}/settings/files${anchor ? `?path=${anchor}` : ""}`;
    case "people": case "projects": return `${base}/settings/${fix.screen}`;
    case "scheduled": case "queue": return `${base}/work/${fix.screen}`;
  }
}

/**
 * What Home says above the goal box: whatever stops work, a record that does not verify and a model that does not answer. A workspace with
 * no model is not told twice: the card that connects one stands in the box's place.
 */
export const homeItems = (items: readonly ReadinessItem[]): ReadinessItem[] => items.filter((item) => (item.level === "blocker" && item.id !== "no-model") || item.id === "record" || item.id === "model-silent");
