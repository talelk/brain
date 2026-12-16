import { createMemo, For, Match, Show, Switch, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { Approval, PreviewItem, PreviewKind } from "@brain/contracts";
import { useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t, tKey, tn } from "../i18n";
import { count, exactMoney, isolate, titleOf } from "../lib/format";
import { inZone, webhookWords, words } from "../lib/schedule";
import { Icon } from "./ui/Icon";

/**
 * What a proposed change of the files adds, changes and removes, as the Governor read it from the files (docs/model.md, "Setting up in plain
 * words"): one card per thing, saying what an approver weighs. It is part of what the approval is bound to.
 */
const ICONS: Record<PreviewKind, string> = {
  agent: "lucide-bot", tool: "lucide-wrench", play: "lucide-list-ordered", schedule: "lucide-calendar-clock", limit: "lucide-gauge", skill: "lucide-graduation-cap", memory: "lucide-brain", document: "lucide-file-text",
};

/** The limits a change may touch, by the names the Limits list uses. */
const LIMITS: Readonly<Record<string, string>> = {
  "limits.daily_spend_usd": "limit.workspace.daily_spend_usd", "limits.running_tasks": "limit.workspace.running_tasks", "limits.paused": "limit.paused", "limits.checkpoint": "changes.limit.checkpoint",
  "limits.checkpoint_timeout": "changes.limit.checkpoint_timeout", "limits.confirm_plans": "changes.limit.confirm_plans", "healing.mode": "settings.healing.mode", "healing.per_day": "settings.healing.perDay",
  "cleanup.superseded_after_hours": "changes.limit.superseded",
};

/** The limits where 0 means that there is none. */
const OFF_AT_ZERO = new Set(["limits.daily_spend_usd", "limits.running_tasks", "healing.per_day", "cleanup.superseded_after_hours"]);
const value = (name: string, held: unknown): string => (held === 0 && OFF_AT_ZERO.has(name) ? t("limits.noCap") : held === null || held === "" ? t("changes.limit.none") : typeof held === "boolean" ? t(held ? "changes.yes" : "changes.no") : typeof held === "number" ? count(held) : String(held));
const field = (name: string): string => tKey(`changes.field.${name}`, name);

const Fact = (props: { label: string; children: JSX.Element }): JSX.Element => (
  <><dt class="text-ink-3">{props.label}</dt><dd class="min-w-0 break-words text-ink">{props.children}</dd></>
);
const Facts = (props: { children: JSX.Element }): JSX.Element => <dl class="grid gap-x-4 gap-y-1 t-text sm:grid-cols-[max-content_minmax(0,1fr)]">{props.children}</dl>;
const Code = (props: { text: string }): JSX.Element => <code class="t-code code-ltr" dir="ltr">{props.text}</code>;
const Codes = (props: { items: readonly string[] }): JSX.Element => <span class="flex flex-wrap gap-x-3 gap-y-0.5 rtl:justify-end" dir="ltr"><For each={props.items}>{(item) => <Code text={item} />}</For></span>;
/** A tool's effect: a change of something outside is said in orange words only where it needs weighing most. */
const Effect = (props: { effect: "read" | "write" | "privileged" }): JSX.Element => (
  <span class={`inline-flex items-center gap-1 whitespace-nowrap t-meta ${props.effect === "privileged" ? "font-semibold text-bad" : props.effect === "write" ? "font-semibold text-ink" : "text-ink-3"}`}>
    <Icon name={props.effect === "read" ? "lucide-eye" : props.effect === "write" ? "lucide-pencil" : "lucide-shield-alert"} class="size-4" />{t(`changes.effect.${props.effect}`)}
  </span>
);

/** The secrets set now, for a person who may know. */
type Present = ReadonlySet<string> | undefined;

function Body(props: { item: PreviewItem; present: Present; admin: boolean }): JSX.Element {
  const place = usePlace();
  return (
    <Switch>
      <Match when={props.item.kind === "agent" ? props.item : undefined}>
        {(item) => (
          <Facts>
            <Fact label={t("changes.agent.tools")}>
              <Show when={item().facts.tools.length > 0} fallback={t("changes.none")}>
                <ul class="flex flex-col gap-0.5"><For each={item().facts.tools}>{(tool) => <li class="flex flex-wrap items-center gap-x-2"><Code text={tool.name} /><Effect effect={tool.effect} /></li>}</For></ul>
              </Show>
            </Fact>
            <Fact label={t("changes.agent.native")}>{t(`changes.native.${item().facts.native}`)}</Fact>
            <Fact label={t("changes.agent.limits")}>
              {[item().facts.limits.spendUsd > 0 ? t("changes.limit.spend", { usd: isolate(exactMoney(item().facts.limits.spendUsd * 1_000_000)) }) : t("changes.limit.noSpend"),
                item().facts.limits.turns > 0 ? tn("changes.limit.turns", item().facts.limits.turns, { n: count(item().facts.limits.turns) }) : "",
                item().facts.limits.tokens > 0 ? t("changes.limit.tokens", { n: count(item().facts.limits.tokens) }) : ""].filter(Boolean).join(" · ")}
            </Fact>
            <Show when={item().facts.model}>{(model) => <Fact label={t("changes.agent.model")}><Code text={model()} /></Fact>}</Show>
            <Show when={item().facts.routing}>{(routing) => <Fact label={t("changes.agent.routing")}><span class="flex flex-col gap-0.5"><Codes items={routing().models} /><span class="t-meta text-ink-2">{tn("changes.agent.routing.when", routing().minSamples, { percent: Math.round(routing().minAcceptance * 100) })}</span></span></Fact>}</Show>
            <Show when={item().facts.skills.length > 0}><Fact label={t("changes.agent.skills")}><Codes items={item().facts.skills} /></Fact></Show>
            <Show when={item().facts.startedBy.length > 0 || item().facts.startedByWas !== undefined}>
              <Fact label={t("agent.startedBy")}>
                <Show when={item().facts.startedByWas}>{(was) => <><Show when={was().length > 0} fallback={t("tasks.filter.all")}><Codes items={was()} /></Show> {t("changes.limit.becomes")} </>}</Show>
                <Show when={item().facts.startedBy.length > 0} fallback={t("tasks.filter.all")}><Codes items={item().facts.startedBy} /></Show>
              </Fact>
            </Show>
            <Show when={item().facts.commandsCallModel}><Fact label={t("changes.agent.commands")}>{t("changes.yes")}</Fact></Show>
          </Facts>
        )}
      </Match>
      <Match when={props.item.kind === "tool" ? props.item : undefined}>
        {(item) => (
          <Facts>
            <Fact label={t("changes.tool.effect")}><Effect effect={item().facts.effect} /></Fact>
            <Fact label={t("changes.tool.hosts")}>
              <Show when={item().facts.hosts.length > 0} fallback={t("changes.tool.noNetwork")}>
                <Show when={!item().facts.hosts.includes("*")} fallback={<span class="font-semibold text-bad">{t("changes.tool.anyHost")}</span>}><Codes items={item().facts.hosts} /></Show>
              </Show>
            </Fact>
            <Fact label={t("changes.tool.secrets")}>
              <Show when={item().facts.secrets.length > 0} fallback={t("changes.none")}>
                <ul class="flex flex-col gap-0.5">
                  <For each={item().facts.secrets}>
                    {(secret) => {
                      /** As it is now where the person may know, else as it was when the change was proposed. */
                      const set = (): boolean | undefined => (secret.set === undefined ? undefined : props.present ? props.present.has(secret.name) : secret.set);
                      return (
                        <li class="flex flex-wrap items-center gap-x-2" data-testid="preview-secret">
                          <Code text={secret.name} />
                          <Show when={set() !== undefined}>
                            <span class={`inline-flex items-center gap-1 t-meta ${set() ? "text-ink-3" : "font-semibold text-ink"}`}>
                              <Icon name={set() ? "lucide-check" : "lucide-key-round"} class="size-4" />{t(set() ? "changes.secret.set" : "changes.secret.unset")}
                            </span>
                          </Show>
                          <Show when={set() === false && props.admin}><A class="link t-meta font-medium" href={place.to("/settings/people")}>{t("changes.secret.add")}</A></Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </Fact>
            <Fact label={t("changes.tool.runs")}>{t(`changes.runs.${item().facts.runs}`)}</Fact>
          </Facts>
        )}
      </Match>
      <Match when={props.item.kind === "play" ? props.item : undefined}>
        {(item) => (
          <Facts>
            <Fact label={t("changes.play.steps")}>
              <ol class="flex flex-col gap-0.5">
                <For each={item().facts.steps}>
                  {(step, index) => (
                    <li class="flex flex-wrap items-baseline gap-x-2">
                      <span class="text-ink-3">{index() + 1}.</span><bdi>{titleOf({ title: step.id, stepId: step.id })}</bdi><Code text={step.agent} />
                      <Show when={step.reviewBy}>{(by) => <span class="t-meta text-ink-3">{t("play.step.tag.review", { agent: by() })}</span>}</Show>
                      <Show when={step.sample !== undefined}><span class="t-meta text-ink-3">{t("play.step.sample")}: {step.sample}%</span></Show>
                      <Show when={step.judge}>{(by) => <span class="t-meta text-ink-3">{t("play.step.judge")}: {by()}</span>}</Show>
                      <Show when={step.approve}><span class="t-meta text-ink-3">{t("play.step.tag.approve")}</span></Show>
                    </li>
                  )}
                </For>
              </ol>
            </Fact>
            <Show when={item().facts.inputs.length > 0}><Fact label={t("plays.asks")}><Codes items={item().facts.inputs} /></Fact></Show>
            <Show when={item().facts.webhook}>{(event) => <Fact label={t("changes.play.starts")}>{webhookWords(event())}</Fact>}</Show>
            <Show when={item().facts.commands.length > 0}><Fact label={t("changes.play.commands")}><Codes items={item().facts.commands} /></Fact></Show>
          </Facts>
        )}
      </Match>
      <Match when={props.item.kind === "schedule" ? props.item : undefined}>
        {(item) => (
          <Facts>
            <Fact label={t("changes.schedule.when")}>{words(item().facts.cron, item().facts.timezone)} <span class="t-meta text-ink-3">(<Code text={item().facts.cron} />)</span></Fact>
            <Show when={item().change !== "removed"}>
              <Fact label={t("changes.schedule.next")}>
                <Show when={item().facts.next.length > 0} fallback={t(item().facts.paused ? "schedule.next.paused" : "schedule.next.none")}>
                  <ol class="flex flex-col gap-0.5" data-testid="next-times"><For each={item().facts.next}>{(at) => <li><time datetime={new Date(at).toISOString()}>{inZone(at, item().facts.timezone)}</time></li>}</For></ol>
                  <span class="t-meta text-ink-3">{item().facts.timezone}</span>
                </Show>
              </Fact>
            </Show>
          </Facts>
        )}
      </Match>
      <Match when={props.item.kind === "limit" ? props.item : undefined}>
        {(item) => (
          <p class="t-text text-ink">
            <span class="sr-only">{t("changes.limit.was")} </span><bdi class="text-ink-2">{value(item().name, item().facts.before)}</bdi>
            <Icon name="lucide-arrow-right" class="mx-2 inline-block size-4 align-middle text-ink-3 rtl:rotate-180" />
            <span class="sr-only"> {t("changes.limit.becomes")} </span><strong><bdi>{value(item().name, item().facts.after)}</bdi></strong>
          </p>
        )}
      </Match>
    </Switch>
  );
}

/** The page of the workspace that holds a thing; none for one taken away, whose page is gone. */
function pageOf(item: PreviewItem): string | undefined {
  if (item.change === "removed") return undefined;
  const name = encodeURIComponent(item.name);
  switch (item.kind) {
    case "agent": return `/settings/agents/${name}`;
    case "tool": return `/settings/tools/${name}`;
    case "play": return `/knowledge/plays/${name}`;
    case "schedule": return "/work/scheduled";
    case "skill": return `/knowledge/skills/${name}`;
    case "memory": return `/knowledge/memory/${name}`;
    case "limit": return "/settings/general";
    case "document": return `/settings/files?path=${name}`;
  }
}

/** A way to a page, with what it is called. */
interface Link { readonly to: string; readonly words: string }

function Card(props: { item: PreviewItem; present: Present; admin: boolean; /** The way to the thing, once the change is made. */ link: Link | undefined }): JSX.Element {
  const item = (): PreviewItem => props.item;
  /** The name a person knows it by: a Play's or an entry's title, a limit's label, else its name. */
  const name = (): { text: string; code: boolean } => {
    const held = item();
    if (held.kind === "play" || held.kind === "schedule" || held.kind === "memory") return { text: held.facts.title, code: false };
    if (held.kind === "limit") return { text: tKey(LIMITS[held.name] ?? "", held.name), code: LIMITS[held.name] === undefined };
    return { text: held.name, code: true };
  };
  const about = (): string => { const held = item(); return held.kind === "agent" || held.kind === "tool" || held.kind === "play" ? held.facts.description : held.kind === "skill" ? held.facts.title : ""; };
  return (
    <li class="flex min-w-0 flex-col gap-2 rounded-card border border-rule bg-sheet p-3 sm:p-3.5" data-testid="preview-item" data-kind={item().kind} data-change={item().change}>
      <div class="flex items-start gap-2.5">
        <Icon name={ICONS[item().kind]} class="mt-0.5 size-4 shrink-0 text-ink-3" />
        <div class="min-w-0 flex-1">
          <h4 class="flex flex-wrap items-baseline gap-x-2 t-text font-semibold text-ink">
            <span class="t-meta font-semibold uppercase tracking-wide text-ink-3">{t(`changes.${item().change}.${item().kind}`)}</span>
            <Show when={name().code} fallback={<bdi class="min-w-0 break-words">{name().text}</bdi>}><code class="t-code code-ltr min-w-0 break-all" dir="ltr">{name().text}</code></Show>
          </h4>
          <Show when={about()}><p class="t-text text-ink-2" dir="auto">{about()}</p></Show>
          <Show when={item().fields.length > 0}><p class="t-meta text-ink-2">{t("changes.differs", { fields: item().fields.map((one) => isolate(field(one))).join(", ") })}</p></Show>
        </div>
        <Show when={props.link}>{(way) => <A class="link shrink-0 whitespace-nowrap t-text font-medium" href={way().to} aria-label={`${way().words}: ${name().text}`}>{way().words}</A>}</Show>
      </div>
      <Show when={item().change !== "removed" || item().kind === "schedule"}><Body item={item()} present={props.present} admin={props.admin} /></Show>
    </li>
  );
}

export function ChangePreview(props: { approval: Approval; /** The change was made: each thing leads to its page. */ made?: boolean }): JSX.Element {
  const place = usePlace();
  const items = (): readonly PreviewItem[] => props.approval.subject.preview ?? [];
  const unexplained = (): readonly string[] => props.approval.subject.unexplained ?? [];
  const admin = (): boolean => place.can("admin");
  /** Which secrets are still unset, asked only where a tool is given one and the person may know. */
  const asks = (): boolean => admin() && (props.approval.state === "pending" || props.made === true) && items().some((item) => item.kind === "tool" && item.facts.secrets.some((secret) => secret.set !== undefined));
  const named = (): string[] => [...new Set(items().flatMap((item) => (item.kind === "tool" ? item.facts.secrets.map((secret) => secret.name) : [])))];
  /** The query takes fifty names: a change of more is not claimed to be set or unset, the preview then says nothing of it. */
  const asked = (): string[] | undefined => (named().length > 0 && named().length <= 50 ? named() : undefined);
  const secrets = useQuery("secrets.list", () => (asks() && asked() ? { workspaceId: place.id(), names: asked() as string[], limit: 50 } : undefined));
  const present = createMemo((): Present => { const listed = secrets.data(); return listed ? new Set(listed.secrets.map((secret) => secret.name)) : undefined; });
  /** A change of the platform's pack sources names things of a pack, which have no page of this workspace's own. */
  const packs = (): boolean => ((props.approval.subject.input as { files?: Array<{ path?: string }> } | null)?.files ?? []).every((file) => file.path?.startsWith("packs/") === true);
  const link = (item: PreviewItem): Link | undefined => {
    if (!props.made) return undefined;
    if (packs()) return { to: place.to("/knowledge/packs"), words: t("changes.open.packs") };
    const page = pageOf(item);
    return page === undefined ? undefined : { to: place.to(page), words: t(`changes.open.${item.kind}`) };
  };
  return (
    <section class="flex flex-col gap-2" aria-label={t("changes.title")} data-testid="change-preview">
      <h3 class="t-meta font-semibold text-ink-3">{items().length > 0 ? tn("changes.count", items().length) : t(props.made ? "changes.title.made" : "changes.title")}</h3>
      <Show when={items().length > 0}>
        <ul class="flex flex-col gap-2"><For each={items()}>{(item) => <Card item={item} present={present()} admin={admin()} link={link(item)} />}</For></ul>
      </Show>
      <Show when={unexplained().length > 0}>
        <p class="flex items-start gap-2 rounded-card border border-rule-2 bg-wash px-3 py-2.5 t-text text-ink" data-testid="preview-unexplained">
          <Icon name="lucide-file-diff" class="mt-0.5 size-4 shrink-0 text-ink-3" />
          <span>{t("changes.unexplained")} <For each={unexplained()}>{(path) => <code class="t-code code-ltr me-2 break-all" dir="ltr">{path}</code>}</For></span>
        </p>
      </Show>
    </section>
  );
}
