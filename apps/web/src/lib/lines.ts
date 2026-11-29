/** A list typed one entry on a line: what the lines hold, without the blank ones. */
export const linesOf = (lines: readonly string[]): string[] => lines.map((line) => line.trim()).filter((line) => line !== "");
/** The text of a text area as lines, kept as typed so that a new line can be started. */
export const typedLines = (text: string): string[] => (text === "" ? [] : text.split("\n"));
