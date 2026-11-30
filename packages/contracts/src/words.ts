/**
 * Goals compared by their words, with no model: what finds repeated work (`platform.repeats`, the suggestions of Home) and what offers a Play
 * while a goal is typed. Browser-safe.
 */
export const SIMILAR = 0.6;
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "are", "was", "has", "have", "you", "your", "all", "any", "into", "its", "not", "but", "les", "des", "pour", "avec", "dans", "une", "que", "qui", "est", "sur", "par", "aux", "ces", "ses", "son", "vos", "nos"]);

/** A text as its set of words: lower case, no URL, no word with a digit, only letters, three or more of them, no stop word. */
export function wordsOf(text: string): ReadonlySet<string> {
  const plain = text.toLowerCase().replace(/https?:\/\/\S+/gu, " ");
  return new Set((plain.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /^\p{L}{3,}$/u.test(word) && !STOP.has(word)));
}

/** Whether two sets of words are about the same thing: the words they share are at least `SIMILAR` of those either has. */
export function similar(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const shared = [...a].filter((word) => b.has(word)).length;
  const all = a.size + b.size - shared;
  return all === 0 ? true : shared / all >= SIMILAR;
}
