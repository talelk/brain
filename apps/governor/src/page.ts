import { BrainError } from "@brain/contracts";

/**
 * The cursor of a list read a page at a time (docs/architecture.md, "Long lists"): the sort key of the last row sent, as text. A list that sorts
 * by a name and a row puts both in it, so rows that share a name are neither lost nor read twice while rows arrive.
 */
export const cursorOf = (...key: ReadonlyArray<string | number>): string => Buffer.from(JSON.stringify(key)).toString("base64url");

/** The key a cursor holds, one string or number for each of `shape`; a cursor of another list or one made up is refused. */
export function keyOf<const S extends ReadonlyArray<"string" | "number">>(cursor: string | undefined, shape: S): { [K in keyof S]: S[K] extends "number" ? number : string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const key: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(key) && key.length === shape.length && key.every((part, at) => typeof part === shape[at])) return key as never;
  } catch { /* refused below */ }
  throw new BrainError("INVALID_INPUT", "That cursor is not one this list gave");
}

/** A pattern for `LIKE ... ESCAPE '\\'` that holds the words anywhere, in lower case. */
export const likeOf = (words: string): string => `%${words.toLowerCase().replace(/[\\%_]/gu, "\\$&")}%`;
