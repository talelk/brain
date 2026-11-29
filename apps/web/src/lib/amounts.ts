import { MEGABYTE } from "@brain/contracts/limits";
import { intlLocale, tn } from "../i18n";
import { money } from "./format";

/** The amounts of a goal's limits as a person reads them beside the limit's name: money in dollars, times in milliseconds, storage in bytes, anything else as a count. */

/** A time in the whole units a limit is written in: "2 days", "1 hour 30 minutes". */
export function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return tn("time.seconds", Math.max(0, Math.round(ms / 1000)));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [...(days > 0 ? [tn("time.days", days)] : []), ...(hours > 0 ? [tn("time.hours", hours)] : []), ...(rest > 0 ? [tn("time.minutes", rest)] : [])].join(" ");
}

export function amount(limit: string, value: number): string {
  if (limit.endsWith("spend_usd")) return money(value * 1_000_000);
  if (limit.endsWith("_time")) return span(value);
  if (limit === "storage") return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: "megabyte", maximumFractionDigits: value < 10 * MEGABYTE ? 1 : 0 }).format(value / MEGABYTE);
  return new Intl.NumberFormat(intlLocale()).format(value);
}
