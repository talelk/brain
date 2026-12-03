import type { JsonValue } from "./protocol";

/**
 * Takes out of a draft what looks private (docs/model.md, "Evaluation cases"): e-mail addresses, bearer and key-like strings, private keys,
 * passwords written in an address or after their name. The workspace's own secrets are taken out first (tools/hider.ts); this is for what
 * Brain does not know as a secret. A person reviews the draft: no pattern finds everything.
 */
const MARK = "[redacted]";
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, MARK],
  // A password written into an address.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/giu, `$1${MARK}@`],
  [/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+\.[\p{L}\p{N}.-]*\p{L}{2}/gu, "[email]"],
  [/\b(bearer|basic|token)(\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/giu, `$1$2${MARK}`],
  // The forms issuers give their keys.
  [/\b(?:sk|rk|pk)-(?:[A-Za-z0-9_-]){12,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\bbmt_[A-Za-z0-9._-]{16,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/gu, MARK],
  // A value after a name that says it is secret.
  [/\b([A-Za-z0-9_-]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential|token)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"',;&{}()[\]]{6,}/giu, `$1$2${MARK}`],
  // A long run of letters of both cases and digits, as keys and signatures are; a digest or a commit is hexadecimal and stays.
  [/(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*\d)(?![A-Za-z0-9+/_-]*\/[a-z]+\/)[A-Za-z0-9+/_-]{32,}={0,2}/gu, MARK],
];
/** Keys of an object whose text is secret whatever it looks like. */
const SECRET_KEY = /(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential|token|cookie)$/iu;

export const scrubPrivate = (text: string): string => PATTERNS.reduce((out, [pattern, mark]) => out.replace(pattern, mark), text);

/** The same on a value, keys and strings alike. */
export function scrubPrivateValue(value: JsonValue, hide: (text: string) => string, key = ""): JsonValue {
  if (typeof value === "string") return value !== "" && SECRET_KEY.test(key) ? MARK : scrubPrivate(hide(value));
  if (Array.isArray(value)) return value.map((item) => scrubPrivateValue(item, hide, key));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [scrubPrivate(hide(name)), scrubPrivateValue(item, hide, name)]));
  return value;
}

/**
 * How many lines of a text look like they hold a secret: the same patterns, apart from an e-mail address (which is private but is no secret).
 * A person is told before a document is sent (docs/model.md, "Documents on a goal"); nothing is changed.
 */
const SECRET_PATTERNS = PATTERNS.filter(([, mark]) => mark !== "[email]").map(([pattern]) => new RegExp(pattern.source, pattern.flags.replace("g", "")));
/** A line is looked at in windows of this many characters: a pattern that retries at every word boundary costs the square of the length it reads. */
const WINDOW = 500;
const OVERLAP = 150;
const looksSecret = (line: string): boolean => SECRET_PATTERNS.some((pattern) => pattern.test(line));
export function secretsIn(text: string): number {
  let found = 0;
  for (const line of text.split("\n")) {
    if (line.length <= WINDOW) { if (looksSecret(line)) found += 1; continue; }
    for (let at = 0; at < line.length; at += WINDOW - OVERLAP) if (looksSecret(line.slice(at, at + WINDOW))) { found += 1; break; }
  }
  return found;
}
