import { fold, isQuestion, stripped, tokens, wordSet as set } from "@brain/contracts/question";
import { playFor } from "./home";

/**
 * What the composer takes the typed words for (docs/model.md, "The composer"). Fixed rules over the words, the workspace's Plays and the
 * person's role: no model, the same words give the same answer in English, French and Arabic whatever the language of the page. Pure.
 */
export type Mode = "goal" | "play" | "schedule" | "change" | "ask";
export type Reason = "plain" | "play" | "question" | "change" | "habit" | "habitChange" | "habitOnce";
export interface Known {
  /** The Plays of the workspace, each as its title and description in the words that may be typed (several languages: one entry for each). */
  readonly plays: ReadonlyArray<{ readonly name: string; readonly title: string; readonly description: string }>;
  /** The person administers the workspace: only an admin schedules a Play. */
  readonly admin: boolean;
  /** An admin may change how the workspace works (it has the set-up Play and agent). */
  readonly change: boolean;
  /** The workspace has the Play `ask`. */
  readonly ask: boolean;
}
export interface Understood {
  readonly mode: Mode;
  readonly reason: Reason;
  /** The Play the words match, whatever the reading (so that choosing `play` or `schedule` over another reading has its Play). */
  readonly play?: string;
  /** The schedule the words say, whatever the reading. */
  readonly cron?: string;
  /** Every mode the words could be taken for, the reading among them. */
  readonly options: readonly Mode[];
}

/** Verbs that open a request to change how the workspace works, and the parts of the workspace they are about. */
const CHANGE_VERBS = set(`create add set configure change update remove delete rename connect enable disable install edit modify define allow require schedule
  cree creer ajoute ajouter configure configurer change changer modifie modifier mets mettre supprime supprimer retire retirer renomme connecte connecter active activer desactive definis definir installe installer autorise
  انشي اضف اضبط غير عدل احذف ازل اربط فعل عطل اجعل ثبت اسمح حدد`);
const CHANGE_PARTS = set(`agent agents tool tools play plays schedule schedules skill skills pack packs workspace workflow workflows limit limits approval approvals trigger triggers webhook webhooks reviewer
  outil outils planification planifications competence competences espace limite limites approbation approbations declencheur declencheurs relecteur
  وكيل وكيلا وكلاء اداه ادوات جدوله مهاره مهارات حزمه حزم مساحه حد حدود موافقه`);

const DAYS: ReadonlyArray<readonly [number, string]> = [
  [1, "monday mondays lundi lundis اثنين"], [2, "tuesday tuesdays mardi mardis ثلاثاء"], [3, "wednesday wednesdays mercredi mercredis اربعاء"], [4, "thursday thursdays jeudi jeudis خميس"],
  [5, "friday fridays vendredi vendredis جمعه"], [6, "saturday saturdays samedi samedis سبت"], [0, "sunday sundays dimanche dimanches احد"],
];
const DAY_OF = new Map(DAYS.flatMap(([day, words]) => [...set(words)].map((word) => [word, day] as const)));
const UNITS = set("day days morning mornings evening evenings night nights week weeks weekday weekdays month months hour hours jour jours matin matins soir soirs nuit nuits semaine semaines mois heure heures يوم ايام صباح مساء ليله اسبوع شهر ساعه");
const REPEATS = set("every each chaque tous toutes كل");
const ADVERBS = new Map<string, "hourly" | "daily" | "weekly" | "monthly" | "weekdays">(Object.entries({
  hourly: "hourly", daily: "daily", nightly: "daily", weekly: "weekly", monthly: "monthly", weekdays: "weekdays",
  quotidien: "daily", quotidienne: "daily", quotidiennement: "daily", hebdomadaire: "weekly", mensuel: "monthly", mensuelle: "monthly",
  يوميا: "daily", اسبوعيا: "weekly", شهريا: "monthly", ساعيا: "hourly",
}));
const WEEKDAYS = set("weekday weekdays");

const isChange = (rest: readonly string[]): boolean => CHANGE_VERBS.has(rest[0] ?? "") && rest.slice(1).some((word) => CHANGE_PARTS.has(word));

/** A time of day said in the words, as hour and minute: "at 9", "9am", "9:30", "8h30", "à 18h", "الساعة 9", or morning, evening, night. */
function timeOf(text: string, words: readonly string[]): { hour: number; minute: number } {
  const plain = fold(text);
  const clock = /\b(\d{1,2})\s*(?:[:h]\s*(\d{2})|h\b)/u.exec(plain) ?? /\b(\d{1,2})\s*(am|pm)\b/u.exec(plain);
  const at = /(?:^|\s)(?:at|الساعه)\s*(\d{1,2})(?!\d)/u.exec(plain);
  const found = clock ?? at;
  if (found) {
    let hour = Number(found[1]);
    const minute = found[2] !== undefined && /^\d+$/u.test(found[2]) ? Number(found[2]) : 0;
    if (/\bpm\b/u.test(found[0]) && hour < 12) hour += 12;
    if (/\bam\b/u.test(found[0]) && hour === 12) hour = 0;
    if (hour <= 23 && minute <= 59) return { hour, minute };
  }
  if (words.some((word) => ["evening", "evenings", "soir", "soirs", "مساء"].includes(word))) return { hour: 18, minute: 0 };
  if (words.some((word) => ["night", "nights", "nightly", "nuit", "nuits", "ليله"].includes(word))) return { hour: 2, minute: 0 };
  return { hour: 8, minute: 0 };
}

/** The schedule the words name, if they name a repeat: a cron expression, with 8:00 for a time that is not said and Monday for a week with no day. */
export function habitOf(text: string): string | undefined {
  const words = tokens(text);
  const day = words.flatMap((word) => DAY_OF.get(word) ?? []).at(0);
  let kind: "hourly" | "daily" | "weekly" | "monthly" | "weekdays" | undefined = words.flatMap((word) => ADVERBS.get(word) ?? [])[0];
  const at = words.findIndex((word) => REPEATS.has(word));
  if (kind === undefined && at >= 0) {
    // "every" and a unit or a day within the next two words: "every Monday", "tous les jours" has no such word, so "les" is allowed between.
    const near = words.slice(at + 1, at + 4);
    const unit = near.find((word) => DAY_OF.has(word)) ?? near.find((word) => UNITS.has(word));
    if (unit !== undefined) {
      if (DAY_OF.has(unit)) kind = "weekly";
      else if (["hour", "hours", "heure", "heures", "ساعه"].includes(unit)) kind = "hourly";
      else if (["week", "weeks", "semaine", "semaines", "اسبوع"].includes(unit)) kind = "weekly";
      else if (["month", "months", "mois", "شهر"].includes(unit)) kind = "monthly";
      else if (WEEKDAYS.has(unit) && !["week", "semaine"].includes(unit)) kind = "weekdays";
      else kind = "daily";
    }
  }
  // "du lundi au vendredi", "Monday to Friday": a run of days that ends the week.
  if (kind === undefined && day !== undefined && words.filter((word) => DAY_OF.has(word)).length === 2 && ["au", "to", "الي"].some((link) => DAY_OF.get(words[words.indexOf(link) + 1] ?? "") === 5)) kind = "weekdays";
  if (kind === undefined) return undefined;
  const { hour, minute } = timeOf(text, words);
  switch (kind) {
    case "hourly": return `${minute} * * * *`;
    case "daily": return `${minute} ${hour} * * *`;
    case "weekdays": return `${minute} ${hour} * * 1-5`;
    case "weekly": return `${minute} ${hour} * * ${day ?? 1}`;
    case "monthly": return `${minute} ${hour} 1 * *`;
  }
}

/** What the words are, for the workspace and person given. */
export function understand(text: string, known: Known): Understood {
  const all = tokens(text);
  const { rest, polite } = stripped(all);
  const matched = playFor(text, known.plays);
  const cron = habitOf(text);
  const result = (mode: Mode, reason: Reason, options: readonly Mode[]): Understood =>
    ({ mode, reason, ...(matched === undefined ? {} : { play: matched }), ...(cron === undefined ? {} : { cron }), options: [...new Set<Mode>(["goal", ...options, mode])] });
  const changing = known.change && isChange(rest);
  const question = isQuestion(rest, polite, text);
  const asking = known.ask && question;
  const options: Mode[] = [...(matched ? ["play" as const] : []), ...(known.change ? ["change" as const] : []), ...(known.ask ? ["ask" as const] : []), ...(matched && cron && known.admin ? ["schedule" as const] : [])];
  if (changing) return result("change", "change", options);
  if (asking) return result("ask", "question", options);
  if (cron !== undefined && !question) {
    if (matched && known.admin) return result("schedule", "habit", options);
    if (known.change && !matched) return result("change", "habitChange", options);
    return matched ? result("play", "habitOnce", options) : result("goal", "habitOnce", options);
  }
  return matched ? result("play", "play", options) : result("goal", "plain", options);
}
