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

/**
 * A text that is still being written, with the secrets taken out of the whole of it and the end that could be the start of one held back: a
 * value written in two pieces must not show its first piece while the second is yet to come. What is held back is shown once more is
 * written (or never, when it was a secret): the text only ever grows or loses its held-back end.
 */
export function scrubDraft(text: string, values: readonly string[], mark: string): string {
  const out = scrubText(text, values, mark);
  let held = 0;
  for (const value of values) {
    if (value.length < 4) continue;
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) {
      for (let size = Math.min(form.length - 1, out.length); size > held; size -= 1) {
        if (out.endsWith(form.slice(0, size))) { held = size; break; }
      }
    }
  }
  return held > 0 ? out.slice(0, out.length - held) : out;
}
