import { nextCron } from "@brain/contracts/cron";
import { direction, intlLocale, t, tn } from "../i18n";

/** Schedules as people say them: the presets of the form, the plain-words reading of a cron expression, and the next times in a time zone. */
export type Preset =
  | { readonly kind: "hourly"; readonly minute: number }
  | { readonly kind: "daily" | "weekdays"; readonly hour: number; readonly minute: number }
  | { readonly kind: "weekly"; readonly day: number; readonly hour: number; readonly minute: number }
  | { readonly kind: "monthly"; readonly date: number; readonly hour: number; readonly minute: number }
  | { readonly kind: "custom"; readonly cron: string };
export const PRESETS = ["hourly", "daily", "weekdays", "weekly", "monthly", "custom"] as const;

const n = "(\\d{1,2})";
/** The preset a cron expression is, when it is one of them; else `custom`. */
export function presetOf(cron: string): Preset {
  const text = cron.trim().replace(/\s+/gu, " ");
  const at = (pattern: string): number[] | undefined => new RegExp(`^${pattern}$`, "u").exec(text)?.slice(1).map(Number);
  let m: number[] | undefined;
  if ((m = at(`${n} \\* \\* \\* \\*`))) return { kind: "hourly", minute: m[0] ?? 0 };
  if ((m = at(`${n} ${n} \\* \\* \\*`))) return { kind: "daily", minute: m[0] ?? 0, hour: m[1] ?? 0 };
  if ((m = at(`${n} ${n} \\* \\* 1-5`))) return { kind: "weekdays", minute: m[0] ?? 0, hour: m[1] ?? 0 };
  if ((m = at(`${n} ${n} \\* \\* ([0-7])`))) return { kind: "weekly", minute: m[0] ?? 0, hour: m[1] ?? 0, day: (m[2] ?? 0) % 7 };
  if ((m = at(`${n} ${n} ${n} \\* \\*`))) return { kind: "monthly", minute: m[0] ?? 0, hour: m[1] ?? 0, date: m[2] ?? 1 };
  return { kind: "custom", cron: text };
}

export function cronOf(preset: Preset): string {
  switch (preset.kind) {
    case "hourly": return `${preset.minute} * * * *`;
    case "daily": return `${preset.minute} ${preset.hour} * * *`;
    case "weekdays": return `${preset.minute} ${preset.hour} * * 1-5`;
    case "weekly": return `${preset.minute} ${preset.hour} * * ${preset.day}`;
    case "monthly": return `${preset.minute} ${preset.hour} ${preset.date} * *`;
    case "custom": return preset.cron;
  }
}

const two = (value: number): string => String(value).padStart(2, "0");
export const clock = (hour: number, minute: number): string => `${two(hour)}:${two(minute)}`;
/** A weekday's name in the language of the page (0 is Sunday). */
export const weekday = (day: number): string => new Intl.DateTimeFormat(intlLocale(), { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2024, 0, 7 + day));

/** The other shapes people write, said in words; the rest is "a custom schedule", whose expression is in the editor and under Details. */
export type Shape =
  | { readonly kind: "minutes"; readonly every: number }
  | { readonly kind: "hours"; readonly every: number; readonly minute: number }
  | { readonly kind: "days"; readonly days: readonly number[]; readonly hour: number; readonly minute: number }
  | { readonly kind: "times"; readonly times: readonly string[] };

export function shapeOf(cron: string): Shape | undefined {
  const fields = cron.trim().split(/\s+/u);
  if (fields.length !== 5) return undefined;
  const [minute = "", hour = "", date = "", month = "", day = ""] = fields;
  if (date !== "*" || month !== "*") return undefined;
  const number = (text: string, max: number): number | undefined => (/^\d{1,2}$/u.test(text) && Number(text) <= max ? Number(text) : undefined);
  const step = /^(?:\*|\*\/(\d{1,2}))$/u;
  if (hour === "*" && day === "*") {
    const every = step.exec(minute);
    if (every) { const n = Number(every[1] ?? 1); return n >= 1 ? { kind: "minutes", every: n } : undefined; }
  }
  const at = number(minute, 59);
  if (at === undefined) return undefined;
  const hours = /^\*\/(\d{1,2})$/u.exec(hour);
  if (hours && day === "*") return Number(hours[1]) >= 1 ? { kind: "hours", every: Number(hours[1]), minute: at } : undefined;
  const list = hour.split(",").map((part) => number(part, 23));
  if (list.length > 1 && day === "*" && list.every((part) => part !== undefined)) return { kind: "times", times: (list as number[]).map((h) => clock(h, at)) };
  const one = number(hour, 23);
  if (one === undefined || day === "*") return undefined;
  const days: number[] = [];
  for (const part of day.split(",")) {
    const range = /^([0-7])(?:-([0-7]))?$/u.exec(part);
    if (!range) return undefined;
    const from = Number(range[1]);
    const to = Number(range[2] ?? range[1]);
    if (to < from) return undefined;
    for (let d = from; d <= to; d += 1) if (!days.includes(d % 7)) days.push(d % 7);
  }
  return { kind: "days", days, hour: one, minute: at };
}

/** A list in the language of the page: "Monday, Wednesday and Friday". */
const listed = (items: readonly string[]): string => new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(items);

/** "Every Monday at 08:00, Africa/Tunis": a schedule in words, once; the expression itself is never part of the sentence. */
export function words(cron: string, timeZone: string): string {
  const p = presetOf(cron);
  // The zone name is left-to-right text inside a sentence that may run right to left: isolate it.
  const zone = direction() === "rtl" ? `\u2066${timeZone}\u2069` : timeZone;
  switch (p.kind) {
    case "hourly": return t("schedule.words.hourly", { minute: two(p.minute), zone });
    case "daily": return t("schedule.words.daily", { time: clock(p.hour, p.minute), zone });
    case "weekdays": return t("schedule.words.weekdays", { time: clock(p.hour, p.minute), zone });
    case "weekly": return t("schedule.words.weekly", { day: weekday(p.day), time: clock(p.hour, p.minute), zone });
    case "monthly": return t("schedule.words.monthly", { date: p.date, time: clock(p.hour, p.minute), zone });
    case "custom": {
      const shape = shapeOf(p.cron);
      if (shape?.kind === "minutes") return tn("schedule.words.minutes", shape.every, { zone });
      if (shape?.kind === "hours") return tn("schedule.words.hours", shape.every, { minute: two(shape.minute), zone });
      if (shape?.kind === "times") return t("schedule.words.times", { times: listed(shape.times), zone });
      if (shape?.kind === "days") return t("schedule.words.days", { days: listed(shape.days.map(weekday)), time: clock(shape.hour, shape.minute), zone });
      return t("schedule.words.custom", { zone });
    }
  }
}

/** The next `count` times a schedule fires after `from`, or none when it names no time. */
export function upcoming(cron: string, timeZone: string, count: number, from = Date.now()): number[] {
  const out: number[] = [];
  let at = from;
  for (let step = 0; step < count; step += 1) {
    const next = nextCron(cron, at, timeZone);
    if (next === undefined) break;
    out.push(next);
    at = next;
  }
  return out;
}

/** A moment on the clock of a time zone: "Mon 17 Nov, 08:00". */
export const inZone = (at: number, timeZone: string): string =>
  new Intl.DateTimeFormat(intlLocale(), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(at);

/** "github.issues.opened" as "on GitHub issues opened". */
export const webhookWords = (event: string): string => t("schedule.words.webhook", { event: event.split(".").slice(1).join(" ").replaceAll("_", " ") });
export const isValidCron = (cron: string, timeZone: string): boolean => cron.trim().split(/\s+/u).length === 5 && nextCron(cron, Date.now(), timeZone) !== undefined;
