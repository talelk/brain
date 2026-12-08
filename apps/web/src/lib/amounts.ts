import { MEGABYTE } from "@brain/contracts/limits";
import { intlLocale, t, tn } from "../i18n";
import { exactMoney } from "./format";
import { intl } from "./intl";

/** The amounts of a goal's limits as a person reads them beside the limit's name: money in dollars, times in milliseconds, storage in bytes, anything else as a count. */

/** A time in the whole units a limit is written in: "2 days", "1 hour 30 minutes". */
export function span(ms: number): string {
  if (ms > 0 && ms < 1000) return t("time.underSecond");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return tn("time.seconds", Math.max(0, Math.round(ms / 1000)));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [...(days > 0 ? [tn("time.days", days)] : []), ...(hours > 0 ? [tn("time.hours", hours)] : []), ...(rest > 0 ? [tn("time.minutes", rest)] : [])].join(" ");
}

const unit = (value: number, name: "megabyte" | "gigabyte", digits: number): string => intl(Intl.NumberFormat, intlLocale(), { style: "unit", unit: name, maximumFractionDigits: digits }).format(value);
const number = (value: number, digits: number): string => intl(Intl.NumberFormat, intlLocale(), { maximumFractionDigits: digits }).format(value);
/** A sandbox's or a runner's memory, from MB: in GB from one GB up. */
export const memory = (mb: number): string => (mb < 1024 ? unit(mb, "megabyte", 0) : unit(mb / 1024, "gigabyte", 1));
/** CPU, from millicores: "0.5 CPU", "2 CPUs". */
export const cpus = (millicores: number): string => tn("capacity.cpus", millicores / 1000, { count: number(millicores / 1000, 2) });

/** What is used of what there is, with the unit said once where one serves both: "0 of 4 CPUs", "0 of 8 GB", "512 MB of 4 GB". */
export const cpusUsed = (used: number, total: number): { used: string; total: string } => ({ used: number(used / 1000, 2), total: cpus(total) });
export function memoryUsed(used: number, total: number): { used: string; total: string } {
  const large = total >= 1024;
  const alone = used === 0 || used >= 1024 === large;
  return { used: alone ? number(large ? used / 1024 : used, large ? 1 : 0) : memory(used), total: memory(total) };
}

export function amount(limit: string, value: number): string {
  if (limit === "agent.memory_mb") return memory(value);
  if (limit.endsWith("spend_usd")) return exactMoney(value * 1_000_000);
  if (limit.endsWith("_time")) return span(value);
  if (limit === "storage") return intl(Intl.NumberFormat, intlLocale(), { style: "unit", unit: "megabyte", maximumFractionDigits: value < 10 * MEGABYTE ? 1 : 0 }).format(value / MEGABYTE);
  return intl(Intl.NumberFormat, intlLocale()).format(value);
}
