import type { AttemptRoute } from "@brain/contracts";
import { t, tn } from "../i18n";
import { isolate, money } from "./format";

/** Why a run was given its model, in one sentence (docs/model.md, "Choosing a model by results"). */
export function routeWords(route: AttemptRoute): string {
  const model = isolate(route.model);
  const figures = { model, accepted: route.accepted, trusted: isolate(route.trusted) };
  switch (route.why) {
    case "proven": {
      const base = route.similar ? "route.proven.similar" : "route.proven";
      const said = route.medianMicroUsd === null ? tn(base, route.samples, figures) : tn(`${base}.cost`, route.samples, { ...figures, cost: money(route.medianMicroUsd) });
      return route.unpriced ? `${said} ${t("route.unpriced")}` : said;
    }
    case "exploring": return route.samples === 0 ? t("route.exploring.new", figures) : tn("route.exploring", route.samples, figures);
    default: return t(`route.${route.why}`, figures);
  }
}
