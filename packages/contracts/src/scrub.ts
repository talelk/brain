import type { JsonValue } from "./protocol";

/**
 * Takes secret values out of a text before it goes to an event, a file, a model or an agent: as they are, and as they read inside a JSON
 * string (newlines, quotes and backslashes escaped), the longest first so that a value holding another leaves nothing of itself. A value
 * shorter than four characters is left alone on purpose: removing "ab" would mangle every other word, and such a value is no secret worth
 * the damage. A text is scrubbed before it is cut: a secret across the cut would otherwise show its start.
 */
export function scrubText(text: string, values: readonly string[], mark: string): string {
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length < 4) continue;
    out = out.split(value).join(mark);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) out = out.split(escaped).join(mark);
  }
  return out;
}

/** The same removal on a decoded JSON value, keys and strings alike: an escape the text form did not show (`A`) is plain here. */
export function scrubValue(value: JsonValue, secrets: readonly string[], mark: string): JsonValue {
  if (typeof value === "string") return scrubText(value, secrets, mark);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secrets, mark));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubText(key, secrets, mark), scrubValue(item, secrets, mark)]));
  return value;
}
