import type { JsonValue } from "@brain/contracts";

/** The kinds of card a deliverable's `manifest.json` may name in its `kind` (docs/model.md, "Results as cards"). */
const NAMED_KINDS = ["metrics", "table", "diff", "findings", "steps", "facts"] as const;
export type NamedKind = (typeof NAMED_KINDS)[number];
export const isNamedKind = (value: string | undefined): value is NamedKind => (NAMED_KINDS as readonly (string | undefined)[]).includes(value);

/** A result that is only the step's answer written out as JSON: the card shows it, the words would repeat it. */
export function writtenOut(result: string | null | undefined, output: JsonValue | null | undefined): boolean {
  if (typeof result !== "string" || output === null || output === undefined) return false;
  try { return JSON.stringify(JSON.parse(result)) === JSON.stringify(output); } catch { return false; }
}

/** A key as a person reads it: `due_date`, `dueDate` and `due-date` are "Due date". A name in another script stays as written. */
export function humanise(key: string): string {
  const words = key.replace(/([a-z\d])([A-Z])/gu, "$1 $2").replace(/[_\-.]+/gu, " ").trim().replace(/\s+/gu, " ");
  return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1).toLowerCase().replace(/\b(id|url|api|ci|pr)\b/gu, (word) => word.toUpperCase());
}

/**
 * A result that is only a small object of plain values (a step's answer, passed up), as words for a line of text: "Healthy: yes · Count: 3".
 * Null for any other text, which is shown as it is.
 */
export function plainAnswer(result: string, yes: string, no: string): string | null {
  if (!/^\s*\{/u.test(result)) return null;
  let found: unknown;
  try { found = JSON.parse(result); } catch { return null; }
  if (typeof found !== "object" || found === null || Array.isArray(found)) return null;
  const entries = Object.entries(found);
  if (entries.length === 0 || entries.length > 8 || !entries.every(([, one]) => typeof one === "boolean" || typeof one === "number" || (typeof one === "string" && one.length <= 120))) return null;
  return entries.map(([key, one]) => `${humanise(key)}: ${typeof one === "boolean" ? (one ? yes : no) : String(one)}`).join(" · ");
}
