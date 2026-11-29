/**
 * The five destinations of the app (docs/model.md, "Where things are in the app"). The sidebar and the phone's bottom bar are drawn from
 * this list and nothing else, and `pnpm complexity` counts it. Live and Insights are views inside Work, not destinations.
 */
export const DESTINATIONS = [
  { id: "home", icon: "lucide-house", label: "nav.home", global: "/", inside: "" },
  { id: "work", icon: "lucide-list-checks", label: "nav.work", global: "/work", inside: "/work" },
  { id: "inbox", icon: "lucide-inbox", label: "nav.inbox", global: "/inbox", inside: "/inbox" },
  { id: "knowledge", icon: "lucide-book-open", label: "nav.knowledge", global: "/knowledge", inside: "/knowledge" },
  { id: "settings", icon: "lucide-settings", label: "nav.settings", global: "/settings", inside: "/settings" },
] as const;
export type Destination = (typeof DESTINATIONS)[number];
export type DestinationId = Destination["id"];

/** The address of a destination: for every workspace the person sees, or for one. */
export function hrefOf(id: DestinationId, slug?: string): string {
  const found = DESTINATIONS.find((destination) => destination.id === id) as Destination;
  return slug === undefined ? found.global : `/w/${slug}${found.inside}`;
}

export interface Whereabouts {
  /** The one workspace the page is about; undefined when it is about all of them. */
  readonly slug: string | undefined;
  /** The destination the page belongs to; none for the person's own profile. */
  readonly destination: DestinationId | undefined;
  /** The address after the workspace. */
  readonly rest: string;
}

/** Which workspace and which destination an address is in. */
export function whereabouts(pathname: string): Whereabouts {
  const inWorkspace = /^\/w\/([^/]+)(.*)$/u.exec(pathname);
  const slug = inWorkspace?.[1];
  const rest = (inWorkspace ? inWorkspace[2] ?? "" : pathname).replace(/\/+$/u, "");
  const first = rest.split("/")[1] ?? "";
  const destination: DestinationId | undefined =
    first === "" ? "home" :
    first === "work" || first === "tasks" || first === "live" || first === "insights" ? "work" :
    first === "inbox" ? "inbox" :
    first === "knowledge" ? "knowledge" :
    first === "settings" || first === "users" || first === "new" ? "settings" : undefined;
  return { slug, destination, rest };
}

/** Choosing another workspace (or all of them) stays on the same page when that page exists there, else goes to its destination or Home. */
export function inScope(pathname: string, slug: string | undefined): string {
  const { rest, destination } = whereabouts(pathname);
  const [, first = "", second = ""] = rest.split("/");
  const base = slug === undefined ? "" : `/w/${slug}`;
  if (first === "work") return `${base}${rest}`;
  if (first === "live" || first === "insights") return `${base}/${first}`;
  if (first === "inbox") return hrefOf("inbox", slug);
  // A section of one workspace is the same section of another; its items have names of their own. All workspaces first ask which one.
  if (first === "knowledge" || first === "settings") return slug === undefined || second === "" ? hrefOf(first, slug) : `${base}/${first}/${second}`;
  // The pages of this Brain's people and new workspaces are Settings; a goal belongs to one workspace, so another opens at Home.
  return hrefOf(destination === "settings" ? "settings" : "home", slug);
}
