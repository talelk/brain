import type { WorkspaceSummary } from "@brain/contracts";

/** What every tab of Work shows: one workspace or all of them, and the words searched for. */
export interface WorkScope {
  /** The one workspace, or all of those the person sees. */
  readonly workspace: () => WorkspaceSummary | undefined;
  /** The words in the search field. */
  readonly search: () => string;
  /** Empties the search field. */
  readonly clear: () => void;
}

/** Whether any of the texts holds every word searched for. */
export function matches(search: string, ...texts: ReadonlyArray<string | null | undefined>): boolean {
  const words = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const all = texts.filter(Boolean).join(" ").toLocaleLowerCase();
  return words.every((word) => all.includes(word));
}
