import { createSignal, For, Show, type JSX } from "solid-js";
import type { Kpi, KpiFigure, KpiName } from "@brain/contracts";
import { intlLocale, t, tKey, tn } from "../i18n";
import { count, money, sentenceStart } from "../lib/format";
import { Icon } from "./ui/Icon";
import { intl } from "../lib/intl";

/** The outcome measures (docs/model.md, "Outcome measures"): each as a figure with what it was before, and its definition on request. */
const number = (value: number, options: Intl.NumberFormatOptions = {}): string => intl(Intl.NumberFormat, intlLocale(), { maximumFractionDigits: 2, ...options }).format(value);
const percent = (value: number): string => number(value, { style: "percent", maximumFractionDigits: 0 });
const SHARES: readonly KpiName[] = ["verified-success", "recovery", "wasted", "autonomous", "evidence"];

/** A measure's value as it is read; null where it is not measured. */
function shownOf(name: KpiName, figure: KpiFigure): string | null {
  if (figure.value === null) return null;
  if (SHARES.includes(name)) return percent(figure.value);
  if (name === "cost-per-verified") return money(figure.value);
  // The change of a share, in points of a hundred.
  if (name === "learning") {
    const points = figure.value * 100;
    return tn("kpi.points", Math.abs(Math.round(points)), { points: number(points, { maximumFractionDigits: 0, signDisplay: "exceptZero" }) });
  }
  return number(figure.value);
}

/** What the figure was worked out from, and what is said beside it. */
function detailOf(name: KpiName, figure: KpiFigure): string[] {
  const { part, of: over } = figure;
  if (figure.value === null) return [t(`kpi.missing.${figure.missing ?? "no-goals"}`)];
  const said: string[] = [];
  if (name === "wasted") said.push(t("kpi.wasted.sub", { part: count(part ?? 0), of: count(over ?? 0) }));
  else if (name === "attention") said.push(t("kpi.attention.sub", { part: count(part ?? 0), of: number(over ?? 0, { maximumFractionDigits: 1 }) }));
  else if (part !== undefined) said.push(tKey(`kpi.${name}.sub`, "", { part: count(part), of: count(over ?? 0) }));
  else if (over !== undefined) said.push(tKey(`kpi.${name}.sub`, "", { of: count(over) }));
  if (figure.sentBack !== undefined) said.push(t("kpi.sentBack", { share: percent(figure.sentBack) }));
  if (figure.planned !== undefined) said.push(t("kpi.planned", { n: count(figure.planned) }));
  if (figure.perGbHour !== undefined) said.push(t("kpi.perGb", { n: number(figure.perGbHour) }));
  if (figure.unpriced) said.push(t("kpi.unpriced"));
  return said.filter((text) => text !== "");
}

function Measure(props: { kpi: Kpi }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const name = (): KpiName => props.kpi.name;
  const label = (): string => t(`kpi.${name()}`);
  const value = (): string | null => shownOf(name(), props.kpi.now);
  const about = `kpi-about-${props.kpi.name}`;
  return (
    <li class="flex min-w-0 flex-col gap-1 rounded-card border border-rule bg-sheet p-3 min-[360px]:first:col-span-2" data-testid="kpi" data-kpi={name()}>
      <div class="flex items-start justify-between gap-1">
        <h3 class="min-w-0 t-meta font-medium text-ink-2">{label()}</h3>
        <button type="button" class="-m-2 grid size-9 shrink-0 place-items-center rounded-control text-ink-3 hover:bg-wash hover:text-ink" aria-expanded={open()} aria-controls={about} aria-label={t("kpi.definition", { name: label() })} onClick={() => setOpen(!open())}>
          <Icon name={open() ? "lucide-x" : "lucide-info"} class="size-4" />
        </button>
      </div>
      <p id={about} class="rounded-control bg-wash px-2 py-1.5 t-meta text-ink" hidden={!open()}>{t(`kpi.${name()}.def`)}</p>
      <Show when={value()} fallback={<p class="t-text font-medium text-ink-3" data-testid="kpi-value">{t("kpi.notMeasured")}</p>}>
        {(shown) => <p class="t-title tabular text-ink" data-testid="kpi-value">{sentenceStart(shown())}</p>}
      </Show>
      <ul class="t-meta text-ink-3"><For each={detailOf(name(), props.kpi.now)}>{(line) => <li>{line}</li>}</For></ul>
      <p class="mt-auto pt-1 t-meta tabular text-ink-3" data-testid="kpi-before">{t("kpi.before", { value: shownOf(name(), props.kpi.before) ?? t("kpi.notMeasured.before") })}</p>
    </li>
  );
}

/** Eleven measures: the first is two cells wide, so the rows of two and of four are full. */
export function Kpis(props: { kpis: readonly Kpi[] }): JSX.Element {
  return (
    <ul class="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 min-[1100px]:grid-cols-4" aria-label={t("kpi.title")}>
      <For each={props.kpis}>{(kpi) => <Measure kpi={kpi} />}</For>
    </ul>
  );
}
