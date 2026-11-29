/** One thing Cmd-K offers: an action, a page, a workspace or a goal. */
export interface CommandEntry {
  readonly id: string;
  readonly group: string;
  readonly icon: string;
  readonly label: string;
  /** Words that match without being shown. */
  readonly keywords?: string;
  /** A quiet word beside it, such as the workspace of a goal. */
  readonly hint?: string;
  readonly href: string;
}

/** Letters without their accents, lower case: "Mémoire" is found by "memoire". */
const fold = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();

/** The entries whose label or keywords hold every word typed; those whose label starts with the words come first. */
export function searchCommands(entries: readonly CommandEntry[], typed: string): CommandEntry[] {
  const words = fold(typed).split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [...entries];
  const start = words.join(" ");
  return entries
    .flatMap((entry, at) => {
      const text = fold(`${entry.label} ${entry.keywords ?? ""} ${entry.group}`);
      return words.every((word) => text.includes(word)) ? [{ entry, rank: fold(entry.label).startsWith(start) ? 0 : 1, at }] : [];
    })
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((match) => match.entry);
}
