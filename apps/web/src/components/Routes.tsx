import { Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { InsightRoute } from "@brain/contracts";
import { intlLocale, t, tn } from "../i18n";
import { duration, money } from "../lib/format";
import { Table, type Column } from "./ui/Table";

/** The routes table of Insights (docs/model.md, "Choosing a model by results"): how each agent's work came out with each model. */
const percent = (value: number | null): string => (value === null ? "–" : new Intl.NumberFormat(intlLocale(), { style: "percent", maximumFractionDigits: 0 }).format(value));

export function Routes(props: { rows: readonly InsightRoute[]; shared: boolean }): JSX.Element {
  const key = (row: InsightRoute): string => `${row.workspaceId}/${row.agent}/${row.model}/${row.engine ?? ""}`;
  const columns = (): Column<InsightRoute>[] => [
    {
      id: "agent", header: t("routes.agent"), phone: "title", sort: (row) => `${row.agent} ${row.model}`,
      cell: (row) => (
        <div class="min-w-0">
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <A class="link font-medium" href={`/w/${row.workspaceSlug}/settings/agents/${row.agent}`}><bdi>{row.agent}</bdi></A>
            <Show when={row.chosen}><span class="whitespace-nowrap rounded-full border border-rule-2 bg-wash px-2 py-0.5 t-meta font-medium text-ink" title={t("routes.next.title")}>{t("routes.next")}</span></Show>
            <Show when={row.routing === "trusted" && !row.chosen}><span class="whitespace-nowrap rounded-full bg-wash px-2 py-0.5 t-meta text-ink-2">{t("agent.routing.trusted")}</span></Show>
          </p>
          <p class="t-meta text-ink-3"><span class="t-code" dir="ltr">{row.model}</span><Show when={row.engine}> · {row.engine}</Show><Show when={props.shared}> · <bdi>{row.workspace}</bdi></Show></p>
        </div>
      ),
    },
    { id: "accepted", header: t("routes.accepted"), sort: (row) => row.acceptance ?? -1, align: "end", cell: (row) => <span class="whitespace-nowrap tabular-nums">{percent(row.acceptance)}<Show when={row.samples > 0}> <span class="t-meta text-ink-3">({t("routes.of", { n: row.accepted, of: row.samples })})</span></Show></span> },
    { id: "verified", header: t("routes.verified"), sort: (row) => row.verified ?? -1, align: "end", cell: (row) => <span class="whitespace-nowrap tabular-nums">{percent(row.verified)} <span class="t-meta text-ink-3">({tn("routes.tasks", row.tasks)})</span></span> },
    { id: "cost", header: t("routes.cost"), sort: (row) => row.medianMicroUsd ?? -1, align: "end", cell: (row) => <span class="whitespace-nowrap tabular-nums">{row.medianMicroUsd === null ? "–" : money(row.medianMicroUsd)}</span> },
    { id: "time", header: t("routes.time"), sort: (row) => row.medianActiveMs ?? -1, align: "end", cell: (row) => <span class="whitespace-nowrap tabular-nums">{row.medianActiveMs === null ? "–" : duration(row.medianActiveMs)}</span> },
    { id: "asked", header: t("routes.asked"), sort: (row) => row.asked ?? -1, align: "end", cell: (row) => <span class="tabular-nums">{percent(row.asked)}</span> },
    { id: "recovered", header: t("routes.recovered"), sort: (row) => row.recovered ?? -1, align: "end", cell: (row) => <span class="whitespace-nowrap tabular-nums">{percent(row.recovered)}</span> },
    { id: "again", header: t("routes.again"), sort: (row) => row.failedAgain ?? -1, align: "end", cell: (row) => <span class="tabular-nums">{percent(row.failedAgain)}</span> },
  ];
  return (
    <Show when={props.rows.length > 0} fallback={<p class="t-text text-ink-3">{t("routes.none")}</p>}>
      <div class="routes rounded-card border border-rule bg-sheet px-3 py-1" data-testid="routes">
        <Table label={t("insights.routes")} rows={props.rows} by={key} columns={columns()} />
      </div>
    </Show>
  );
}
