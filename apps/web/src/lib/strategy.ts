import type { StrategyFinding, StrategyMeasure } from "@brain/contracts";
import { intlLocale, t, tn } from "../i18n";
import { count, exactMoney, isolate, money } from "./format";
import { intl } from "./intl";

/** What Brain found that could be done better, and what came of a change, in plain words (docs/model.md, "Improving how work is done"). */
const percent = (value: number | null | undefined): string => (value === null || value === undefined ? "–" : intl(Intl.NumberFormat, intlLocale(), { style: "percent", maximumFractionDigits: 0 }).format(value));

const amountOf = (name: string, value: number): string => (name === "spend_usd" ? exactMoney(value * 1_000_000) : count(value));

/** The sentences of one finding: what changes and what is expected of it, or what a person may want to look at. */
export function findingWords(finding: StrategyFinding): string[] {
  const agent = isolate(finding.agent ?? "");
  const step = isolate(finding.step ?? "");
  const work = isolate(finding.work);
  switch (finding.kind) {
    case "model":
      return [tn("improve.model", finding.cases, { agent, model: isolate(finding.model ?? ""), current: isolate(finding.current ?? ""), before: exactMoney(finding.beforeMicroUsd ?? 0), after: exactMoney(finding.afterMicroUsd ?? 0), percent: percent(finding.acceptance), n: count(finding.cases) })];
    case "limits":
      return (finding.limits ?? []).map((limit) => tn("improve.limits", finding.cases, { agent, limit: t(`improve.limit.${limit.name}`), before: amountOf(limit.name, limit.before), after: amountOf(limit.name, limit.after), used: amountOf(limit.name, limit.used), n: count(finding.cases) }));
    case "check":
      return [tn("improve.check", finding.cases, { work, step, times: count(finding.times ?? 0), n: count(finding.cases), text: isolate(finding.text ?? "") })];
    case "reviewer":
      return [tn("improve.reviewer", finding.cases, { reviewer: isolate(finding.reviewer ?? ""), step, work, share: percent(finding.share), n: count(finding.cases) })];
    case "sequence":
      return [tn("improve.sequence", finding.cases, { work, n: count(finding.cases), tools: (finding.tools ?? []).map(isolate).join(" → ") })];
  }
}

/** How some goals came out, in a few words. */
export const measureWords = (measure: StrategyMeasure): string =>
  [tn("improve.measure.goals", measure.goals), ...(measure.acceptance === null ? [] : [t("improve.measure.accepted", { percent: percent(measure.acceptance) })]), ...(measure.medianMicroUsd === null ? [] : [t("improve.measure.cost", { cost: money(measure.medianMicroUsd) })])].join(" · ");
