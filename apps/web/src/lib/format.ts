import { OPTIMIZER_AGENT } from "@brain/contracts/strategy";
import type { QueueAction, TaskState, Usage } from "@brain/contracts";
import { SET_UP_AGENT } from "@brain/contracts/setup";
import { human, intlLocale, locale, t, tKey, tn } from "../i18n";

/** How the app writes money, time, sizes and hashes. Money arrives in micro-USD, times in milliseconds. */

/** A name inside a right-to-left sentence, kept in one piece (Unicode first-strong isolate). */
export const isolate = (name: string): string => (locale() === "ar" ? `\u2068${name}\u2069` : name);
/** A data level in the middle of a sentence, in the page's language (docs/model.md, "What a model may receive"). */
export const levelWord = (level: string): string => tKey(`data.level.${level}`, level).toLocaleLowerCase(intlLocale());

export function money(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  const digits = usd !== 0 && Math.abs(usd) < 0.1 ? 3 : 2;
  return new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: 2, maximumFractionDigits: digits }).format(usd);
}

/**
 * What something cost, as far as it is priced (docs/model.md, "Cost"): "at least" where part of it used a model with no price, and
 * "not priced" where none of it was, never $0.00 for work nobody priced.
 */
export const costOf = (of: { readonly microUsd: number; readonly unpriced?: true | undefined }): string =>
  (!of.unpriced ? money(of.microUsd) : of.microUsd > 0 ? t("cost.atLeast", { cost: money(of.microUsd) }) : t("cost.unpriced"));

/**
 * What workspaces spent today. Nothing priced where work ran on a model with no price says nothing of what it cost: "not priced", never
 * $0.00. A day nothing ran in did cost nothing.
 */
export function spentToday(workspaces: ReadonlyArray<{ readonly spend: { readonly todayMicroUsd: number; readonly unpriced: boolean }; readonly doneToday: number; readonly failedToday: number }>): string {
  const sum = workspaces.reduce((total, one) => total + one.spend.todayMicroUsd, 0);
  return sum === 0 && workspaces.some((one) => one.spend.unpriced && one.doneToday + one.failedToday > 0) ? t("cost.unpriced.head") : money(sum);
}

/** Several things in one phrase, joined as the page's language joins them. */
export const listed = (items: readonly string[]): string => new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(items);

/**
 * A count, shortened from ten thousand on. British English writes a million "m", which reads as minutes beside "tokens": the short form is
 * written the American way there, "2M".
 */
export function count(value: number): string {
  const compact = value >= 10_000;
  return new Intl.NumberFormat(compact && locale() === "en" ? "en-US" : intlLocale(), { notation: compact ? "compact" : "standard", maximumFractionDigits: 1 }).format(value);
}

export const tokens = (usage: Usage): string => t("cost.tokens", { input: count(usage.inputTokens), output: count(usage.outputTokens) });

export function bytes(value: number): string {
  const units = ["B", "kB", "MB", "GB"];
  let size = value;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) { size /= 1000; unit += 1; }
  return `${new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: size < 10 && unit > 0 ? 1 : 0 }).format(size)} ${units[unit]}`;
}

/** "3 minutes ago", "yesterday"; a date once it is more than a week old. */
export function ago(at: number, now = Date.now()): string {
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return t("time.now");
  const relative = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" });
  if (abs < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return relative.format(Math.round(seconds / 3600), "hour");
  if (abs < 7 * 86_400) return relative.format(Math.round(seconds / 86_400), "day");
  return day(at);
}

export const day = (at: number): string => new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "short", year: "numeric" }).format(at);
export const dateTime = (at: number): string => new Intl.DateTimeFormat(intlLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(at);

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return tn("time.seconds", seconds);
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? tn("time.minutes", minutes) : tn("time.hours", Math.round(minutes / 60));
}

/** An agent's own sentence as it is quoted inside another: without the full stop that would end ours. */
export const quoted = (words: string): string => words.trim().replace(/[.。。]+$/u, "");

/** The first characters of a commit or a digest, for details only. */
export const shortHash = (value: string): string => value.replace(/^sha256:/u, "").slice(0, 8);

/** The state a goal or group is shown in: running, but with something under it waiting for a person, it needs one. */
export const shownState = (task: { readonly state: TaskState; readonly waitingForYou: number; readonly idle?: true | undefined }): TaskState =>
  (task.state !== "running" ? task.state : task.waitingForYou > 0 ? "needs_you" : task.idle ? "waiting" : "running");

export const stateLabel = (state: TaskState): string => t(`state.${state}`);

/** What an attempt did, as the record names it: a tool or a call by its whole name, what it said as it said it. */
export const actionText = (action: QueueAction): string => action.label;
/** The same as part of a sentence: "using git.open-pr", or what it said. */
export const deedText = (action: QueueAction): string => (action.kind === "tool" || action.kind === "native" ? t("deed.using", { tool: isolate(action.label) }) : isolate(action.label));

/** A JSON value as one readable line or block. */
export const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "");

/** A file's text for people in this page's language, only when it differs from the English a form shows and edits. */
export const translated = (translations: unknown, english: string): string | undefined => { const said = human(translations, ["description"], english); return said === english ? undefined : said; };

/** The first sentence of a description, for a heading or a list: the whole of it is where it is edited. */
export const firstSentence = (text: string): string => /^[\s\S]*?[.!?؟](?=\s|$)/u.exec(text.trim())?.[0] ?? text.trim();

/** A task's title for people. A Play's step is titled by its id (`open-pr`), shown as words ("Open pr"). */
export function titleOf(task: { readonly title: string; readonly stepId: string | null; readonly agent?: string | null }): string {
  if (task.title !== task.stepId) return task.title;
  // The one step of Brain's set-up and of its Optimize have names a person reads, in their language: an id reads as a button, or as English.
  if (task.stepId === "propose" && task.agent === SET_UP_AGENT) return t("setup.step");
  if (task.stepId === "optimize" && task.agent === OPTIMIZER_AGENT) return t("optimize.name");
  const words = task.title.replace(/[-_]+/gu, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
