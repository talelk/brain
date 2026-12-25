/**
 * Whether typed words are a question about work that exists (docs/model.md, "The composer" and "Asking about work"): fixed rules over the
 * words, in English, French and Arabic, with no model. The composer and the chat read a question the same way. Pure and browser-safe.
 */

/** Words as the rules read them: lower case, without accents, vowel marks or the variants of the Arabic letters; split where a letter or digit ends. */
export const fold = (text: string): string => text.normalize("NFKD").toLowerCase().replace(/[\p{M}\u0640]/gu, "").replace(/[أإآٱ]/gu, "ا").replace(/ى/gu, "ي").replace(/ة/gu, "ه").replace(/ئ/gu, "ي").replace(/ؤ/gu, "و");
export const tokens = (text: string): string[] => fold(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "").map((word) => (word.length > 3 && word.startsWith("ال") ? word.slice(2) : word));
export const wordSet = (words: string): ReadonlySet<string> => new Set(tokens(words));

/** Openings left out before the words are read: a request made politely is read as the request. */
const POLITE = ["please", "can you", "could you", "would you", "will you", "i want to", "i want", "i need to", "i need", "i would like to", "i d like to", "we need to", "we want to", "let s",
  "s il te plait", "s il vous plait", "peux tu", "pouvez vous", "pourrais tu", "pourriez vous", "je veux", "je voudrais", "j aimerais", "j ai besoin de", "il faut",
  "من فضلك", "لو سمحت", "هل يمكنك", "هل تستطيع", "هل يمكن", "اريد ان", "اريد", "ارغب في", "اود ان", "نريد ان", "نريد"].map((phrase) => tokens(phrase));

const INTERROGATIVE = wordSet("what which who whom whose when where why how quel quelle quels quelles qui quand ou pourquoi comment combien qu lequel laquelle lesquels que quoi ما ماذا من متى اين لماذا كيف كم هل اي");
/** Auxiliaries that open a question only when a question mark ends it. */
const AUXILIARY = wordSet("did does do is are was were has have had can could would will should est sont etait ont a avait peut doit");
const SHOW = wordSet("show list tell montre montrer affiche liste lister dis اعرض اظهر اذكر");
/** Words that speak of work that exists: goals, runs, results, checks, failures and costs. */
const WORK = wordSet(`goal goals task tasks run runs result results check checks failed failures failure fail done finished stopped cost costs spent evidence
  objectif objectifs tache taches execution executions resultat resultats verification verifications echec echecs echoue echoues termine termines cout couts depense depenses
  هدف اهداف مهمه مهام تشغيل نتيجه نتائج فحص فحوص فشل فاشل فاشله فاشلا فاشلات انتهي تكلفه تكاليف`);
const MARKED = /[?؟]$/u;

/** The words with a leading polite opening taken off, and whether one was. */
export function stripped(words: readonly string[]): { readonly rest: readonly string[]; readonly polite: boolean } {
  const opening = POLITE.filter((phrase) => phrase.every((word, at) => words[at] === word)).sort((a, b) => b.length - a.length)[0];
  return opening ? { rest: words.slice(opening.length), polite: true } : { rest: words, polite: false };
}

export const isQuestion = (rest: readonly string[], polite: boolean, text: string): boolean => {
  const [first = "", second = ""] = rest;
  // Ask reads the record of work only: a sentence is a question to it when it speaks of work that exists. Any other question is a goal for an agent.
  if (!rest.some((word) => WORK.has(word))) return false;
  const marked = !polite && MARKED.test(text.trim());
  if (first === "est" && second === "ce") return true;
  if (INTERROGATIVE.has(first)) return !polite && (first !== "ou" || marked);
  if (AUXILIARY.has(first) || (first === "y" && second === "a")) return marked;
  return SHOW.has(first) && rest.some((word) => WORK.has(word));
};

/** Whether words said by themselves are a question for the Play `ask`. */
export function asksOfWork(text: string): boolean {
  const { rest, polite } = stripped(tokens(text));
  return isQuestion(rest, polite, text);
}

/** Whether words said to a goal ask something of it, rather than direct it: they end in a question mark, and are no polite request ("can you … ?"). */
export const asksOfGoal = (text: string): boolean => !stripped(tokens(text)).polite && MARKED.test(text.trim());
