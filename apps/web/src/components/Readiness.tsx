import { createEffect, createMemo, For, onCleanup, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { Health, ReadinessItem } from "@brain/contracts";
import { useQuery, type Loaded } from "../data/api";
import { usePlace } from "../data/session";
import { t, tKey, tn } from "../i18n";
import { isolate, levelWord } from "../lib/format";
import { modelLabel } from "../lib/model";
import { fixHref, homeItems } from "../lib/readiness";
import { said } from "../lib/said";
import { ModelFix } from "./ModelFix";
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";
import { Ready } from "./ui/states";

/** A workspace's readiness in plain words (docs/model.md, "Readiness"): what stops work and what will bite later, each with its way to put it right. */

const one = (value: ReadinessItem["params"][string] | undefined): string => isolate(String(value ?? ""));
const several = (value: ReadinessItem["params"][string] | undefined): string => (Array.isArray(value) ? value.map(isolate).join(", ") : one(value));

/** What an item says. */
function words(item: ReadinessItem): string {
  const p = item.params;
  switch (item.id) {
    case "invalid-folder": return t("ready.invalid-folder", { path: one(p["path"]), problem: said(String(p["problem"] ?? "")) });
    case "model-key": return p["secrets"] ? t("ready.model-key.named", { secrets: several(p["secrets"]) }) : t("ready.model-key");
    case "model-unreachable": case "model-silent": return t("ready.model-silent", { name: isolate(modelLabel({ name: String(p["name"]), model: String(p["model"]) })) });
    case "model": return t("ready.model", { name: isolate(modelLabel({ name: String(p["name"]), model: String(p["model"]) })) });
    case "credential": return t(p["secret"] ? "ready.credential.named" : "ready.credential", { project: one(p["project"]), secret: one(p["secret"]) });
    case "no-domain-runner": return p["domain"] ? t("ready.no-domain-runner", { domain: one(p["domain"]) }) : t("ready.no-domain-runner.none");
    case "agent-runner": return t(p["what"] === "engine" ? "ready.agent-runner.engine" : "ready.agent-runner", { agents: several(p["agents"]), need: one(p["need"]) });
    case "agent-model": return t("ready.agent-model", { agents: several(p["agents"]) });
    case "data-class": return t("ready.data-class", { level: levelWord(String(p["level"])) });
    case "model-withheld": return t("ready.model-withheld", { agents: several(p["agents"]), level: levelWord(String(p["level"])) });
    case "restricted-network": return t("ready.restricted-network", { names: several(p["names"]) });
    case "no-agent": return t("ready.no-agent", { agent: one(p["agent"]) });
    case "record": return t("ready.record");
    case "secret": {
      const said = tKey(`ready.secret.${String(p["use"])}`, "", { tool: one(p["tool"]), name: one(p["name"]) });
      return p["secret"] ? `${said} ${t("ready.secret.name", { secret: one(p["secret"]) })}` : said;
    }
    case "webhook-secret": return t("ready.webhook-secret", { plays: several(p["plays"]) });
    case "setup-network": return t("ready.setup-network", { project: one(p["project"]) });
    case "open-network": return p["project"] ? t("ready.open-network.project", { project: one(p["project"]) }) : t("ready.open-network.tool", { tool: one(p["tool"]) });
    case "approval-expired": case "approval-ending": return t(`ready.${item.id}`, { tool: one(p["tool"]), until: one(p["until"]) });
    case "schedule-paused": case "schedule-overdue": return t(`ready.${item.id}`, { title: one(p["title"]) });
    case "backup": return p["days"] === undefined ? t("ready.backup.none") : tn("ready.backup", Number(p["days"]));
    case "pack-update": return tn("ready.pack-update", Number(p["count"]));
    case "push-failed": return t("ready.push-failed", { detail: said(String(p["detail"] ?? "")) });
    case "runner": return tn("ready.runner", Number(p["count"]));
    case "agents": return tn("ready.agents", Number(p["count"]));
    default: return t(`ready.${item.id}`);
  }
}

/** What a model's trouble can leave with no way to it here: the model is the admin workspace's. */
const MODEL_ITEMS: ReadonlySet<ReadinessItem["id"]> = new Set(["data-class", "model-key", "model-unreachable", "model-silent", "secret", "unpriced"]);

const LOOK = { blocker: ["lucide-circle-x", "text-bad"], warning: ["lucide-triangle-alert", "text-ink-2"], ok: ["lucide-check", "text-ink-3"] } as const;

/** One item: its sentence, what the model server said of a silent model, and the way to put it right. */
function Item(props: { item: ReadinessItem; models: Health["models"]; here?: boolean }): JSX.Element {
  const place = usePlace();
  const item = (): ReadinessItem => props.item;
  const silent = (): Health["models"][number] | undefined => (item().id === "model-silent" || item().id === "model-unreachable" ? props.models.find((model) => model.name === item().params["name"]) : undefined);
  /** A page that already shows what would put it right needs no way to itself. */
  const href = (): string | undefined => { const fix = item().fix; return fix && item().level !== "ok" ? fixHref(fix, place.summary().slug) : undefined; };
  return (
    <li class="flex items-start gap-2.5 py-2" data-testid={silent() ? "home-model-trouble" : "readiness-item"} data-id={item().id}>
      <Icon name={LOOK[item().level][0]} class={`mt-0.5 size-4 shrink-0 ${LOOK[item().level][1]}`} />
      <div class="flex min-w-0 flex-1 flex-wrap items-start gap-x-4 gap-y-1">
        <div class="min-w-0 flex-1 basis-60 t-text text-ink">
          <p class="break-words"><span class="sr-only">{t(`ready.level.${item().level}`)}: </span>{words(item())}</p>
          <Show when={silent()?.detail}>{(detail) => <p class="text-ink-2" dir="auto">{said(detail())}</p>}</Show>
          {/* What the verifier found is for whoever runs this Brain: it stands under Details. */}
          <Show when={item().id === "record"}><Disclosure id="record-detail" summary={t("ready.details")}><p class="break-words t-meta text-ink-2" dir="auto">{said(String(item().params["problem"] ?? ""))}</p></Disclosure></Show>
          <Show when={silent()}>{(model) => <p><ModelFix model={model()} /></p>}</Show>
        </div>
        <Show when={!silent() && place.can("admin") && item().level !== "ok"}>
          <Show when={href()} fallback={<Show when={MODEL_ITEMS.has(item().id)}><span class="t-meta text-ink-3">{t("model.askInstance")}</span></Show>}>
            {(to) => <A href={to()} class="link shrink-0 whitespace-nowrap t-text font-medium" aria-label={`${t("ready.fix")}: ${words(item())}`}>{t("ready.fix")}</A>}
          </Show>
        </Show>
      </div>
    </li>
  );
}

const Items = (props: { items: readonly ReadinessItem[]; models: Health["models"]; label: string }): JSX.Element => (
  <ul class="flex flex-col divide-y divide-rule" aria-label={props.label}><For each={props.items}>{(item) => <Item item={item} models={props.models} />}</For></ul>
);

/** Home: what stops work in the workspace, above the goal box. Nothing while all is well. */
export function Blockers(): JSX.Element {
  const place = usePlace();
  const health = useHealth(place.id);
  const shown = createMemo(() => homeItems(health.data()?.readiness ?? []));
  const stopping = (): number => shown().filter((item) => item.level === "blocker").length;
  return (
    <Show when={shown().length > 0}>
      <div class={`rounded-card border px-4 py-2 ${stopping() > 0 || shown().some((item) => item.id === "record") ? "border-bad bg-bad-soft" : "border-rule bg-sheet"}`} role="status" data-testid="home-warning">
        <Show when={stopping() > 0}><p class="pt-1 t-text font-semibold text-ink">{tn("ready.stop", stopping())}</p></Show>
        <Items items={shown()} models={health.data()?.models ?? []} label={t("ready.title")} />
        <Show when={!place.can("admin")}><p class="pb-1 t-meta text-ink-2">{t("ready.askAdmin")}</p></Show>
      </div>
    </Show>
  );
}

/** How long a model that has not answered is given before it is asked about again. */
const ASK_AGAIN_MS = 3000;
/** The workspace's health, read again shortly while a model has not answered yet: until then it is neither well nor silent. */
export function useHealth(workspaceId: () => string | undefined): Loaded<Health> {
  const health = useQuery("health", () => { const id = workspaceId(); return id === undefined ? undefined : { workspaceId: id }; });
  createEffect(() => {
    if (!health.data()?.models.some((model) => model.pending)) return;
    const timer = setTimeout(() => health.refetch(), ASK_AGAIN_MS);
    onCleanup(() => clearTimeout(timer));
  });
  return health;
}

/** The whole report: "Ready to work", or how many things stop work, then each item. It leads Health and ends New workspace. */
export function ReadinessPanel(): JSX.Element {
  const place = usePlace();
  const health = useHealth(place.id);
  return (
    <Ready shape="lines" data={health.data()} error={health.error()} retry={health.refetch}>
      {(loaded) => {
        const of = (level: ReadinessItem["level"]) => createMemo(() => loaded().readiness.filter((item) => item.level === level));
        const blockers = of("blocker");
        const warnings = of("warning");
        const fine = of("ok");
        const checking = (): boolean => loaded().models.some((model) => model.pending);
        return (
          <section class={`rounded-card border bg-sheet px-4 py-3 sm:px-5 ${blockers().length > 0 ? "border-bad" : "border-rule"}`} aria-labelledby="readiness" data-testid="readiness">
            <div class="flex items-start gap-3">
              <Icon name={blockers().length > 0 ? "lucide-circle-x" : checking() ? "lucide-circle-dashed" : "lucide-circle-check"} class={`mt-1 size-5 shrink-0 ${blockers().length > 0 ? "text-bad" : "text-ink-2"}`} />
              <div class="min-w-0">
                <h2 id="readiness" class="t-head text-ink">{blockers().length > 0 ? tn("ready.stop", blockers().length) : t(checking() ? "ready.checking" : "ready.yes")}</h2>
                <p class="t-text text-ink-2">{warnings().length > 0 ? tn("ready.warnings", warnings().length) : t("ready.noWarnings")}</p>
              </div>
            </div>
            <Show when={blockers().length > 0}><div class="mt-2 border-t border-rule"><Items items={blockers()} models={loaded().models} label={t("ready.blockers")} /></div></Show>
            <Show when={warnings().length > 0}><div class="mt-1 border-t border-rule"><Items items={warnings()} models={loaded().models} label={t("ready.warningList")} /></div></Show>
            <Show when={!place.can("admin") && blockers().length + warnings().length > 0}><p class="mt-1 t-meta text-ink-3">{t("ready.askAdmin")}</p></Show>
            <Show when={fine().length > 0}>
              <Disclosure id="readiness-fine" class="mt-1 border-t border-rule pt-1" summary={t("ready.fine")}><Items items={fine()} models={loaded().models} label={t("ready.fine")} /></Disclosure>
            </Show>
          </section>
        );
      }}
    </Ready>
  );
}
