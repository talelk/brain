import { For, onMount, Show, untrack, type JSX } from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { Button, Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import { Select } from "@talelk/newui-molecules";
import type { Snapshot } from "@brain/contracts";
import { usePlace, useSession } from "../../data/session";
import { isolate } from "../../lib/format";
import { t, tn } from "../../i18n";
import type { Model } from "../../lib/files";
import { Choice, ListField, NumberField, Rows } from "../fields";
import { PushStatus } from "../bits";
import { DataSelect } from "../DataLevel";
import { Disclosure } from "../ui/Disclosure";
import { Group, SaveBar, SecretField, useBrain, useChanged } from "../forms";

/** The time zone this browser is in: what a workspace's clock is most likely to be. */
const browserZone = (): string => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

/** A group of settings behind one line. An address that names the group (`?open=models`) opens it and brings it into view. */
function More(props: { id: string; summary: JSX.Element; children: JSX.Element }): JSX.Element {
  const [search] = useSearchParams<{ open?: string }>();
  const named = untrack(() => search.open === props.id);
  let place: HTMLDivElement | undefined;
  onMount(() => { if (named) requestAnimationFrame(() => place?.scrollIntoView({ block: "start" })); });
  return <div ref={place}><Disclosure id={`settings-${props.id}`} open={named} class="border-t border-rule py-3" summary={props.summary}>{props.children}</Disclosure></div>;
}

/** How the workspace works: everything of `brain.toml` but its projects. */
export function SettingsForm(props: { snapshot: Snapshot; readOnly: boolean }): JSX.Element {
  const session = useSession();
  const place = usePlace();
  const { brain, set, write, save } = useBrain(props.snapshot);
  const form = useChanged(() => JSON.stringify(brain));
  const approvals = (): Array<{ tool: string; targets: string[]; per_day: number; until: string }> => Object.entries(brain.approvals).map(([tool, rule]) => ({ tool, ...rule, targets: [...rule.targets] }));
  /** The standing approvals Brain offers that the form does not hold yet: a press fills one in, and the person saves it with the rest. */
  const offered = () => (place.brief.data()?.suggested ?? []).filter((one) => { const rule = brain.approvals[one.tool]; return !(rule && one.targets.every((target) => rule.targets.includes(target))); });
  const effectTools = (): { label: string; value: string }[] => Object.entries(props.snapshot.tools).filter(([, tool]) => tool.effect !== "read").map(([name]) => ({ label: name, value: name }));
  /** The values of the lines a person opens, said on the line. */
  const modelsLine = (): string => (brain.models.length === 0 ? t("settings.models.none") : brain.models.map((model) => model.model || model.name).filter(Boolean).join(", "));
  return (
    <form onSubmit={(event) => { event.preventDefault(); save("Change the settings"); }}>
      <div class="flex flex-col gap-4 pb-5">
        <TextInput size="md" label={t("field.name")} value={brain.name} onInput={(event) => set("name", event.currentTarget.value)} required maxlength={100} disabled={props.readOnly} />
        <Textarea size="md" label={t("field.description")} description={t("settings.description.help")} rows={2} value={brain.description} onInput={(event) => set("description", event.currentTarget.value)} disabled={props.readOnly} />
        <Choice label={t("visibility.title")} value={brain.visibility ?? "private"} onChange={(value) => set("visibility", value)} disabled={props.readOnly}
          options={[{ value: "private", label: t("visibility.private"), help: t("visibility.private.help") }, { value: "public", label: t("visibility.public"), help: t("visibility.public.help") }]} />
        <div class="max-w-sm"><NumberField label={t("settings.limits.spend")} description={t("field.zeroNoCap")} min={0} value={brain.limits.daily_spend_usd} onChange={(value) => set("limits", "daily_spend_usd", value ?? 0)} disabled={props.readOnly} /></div>
        <div class="max-w-sm"><DataSelect label={t("data.title")} description={t("data.help")} value={brain.data} onChange={(level) => set("data", level === "internal" ? undefined : level)} disabled={props.readOnly} /></div>
      </div>
      <More id="models" summary={<>{t("settings.models")}<span class="min-w-0 truncate font-normal text-ink-3">· <bdi>{modelsLine()}</bdi></span></>}>
        <p class="max-w-[62ch] t-text text-ink-2">{t("settings.models.text")}</p>
        <Rows<Model> label={t("settings.models")} items={brain.models} onChange={(models) => set("models", models)} add={t("settings.models.add")} disabled={props.readOnly} blank={() => ({ name: brain.models.length === 0 ? "main" : "", provider: "openai-compatible", url: "", model: "" })}>
          {(model, change) => (
            <div class="grid gap-4 sm:grid-cols-2">
              <TextInput size="md" class="t-code" label={t("field.name")} value={model().name} onInput={(event) => change({ ...model(), name: event.currentTarget.value })} required />
              <Select size="md" label={t("settings.models.provider")} options={[{ label: t("settings.models.provider.openai"), value: "openai-compatible" }, { label: "Anthropic", value: "anthropic" }]} value={model().provider} onValueChange={(provider) => { if (provider) change({ ...model(), provider: provider as Model["provider"] }); }} />
              <TextInput size="md" class="t-code" type="url" label={t("first.model.url")} placeholder="https://models.example/v1" value={model().url} onInput={(event) => change({ ...model(), url: event.currentTarget.value })} required />
              <TextInput size="md" class="t-code" label={t("first.model.name")} value={model().model} onInput={(event) => change({ ...model(), model: event.currentTarget.value })} required />
              <SecretField label={t("settings.models.key")} value={model().key} onChange={(key) => change({ ...model(), key })} disabled={props.readOnly} />
              <DataSelect label={t("data.model")} description={t("data.model.help")} value={model().data} onChange={(data) => change({ ...model(), data: data === "internal" ? undefined : data })} disabled={props.readOnly} />
              <div class="sm:col-span-2"><Switch label={t("settings.models.images")} description={t("settings.models.images.help")} checked={model().images === true} onCheckedChange={(on) => change({ ...model(), images: on || undefined })} disabled={props.readOnly} /></div>
              <div class="grid grid-cols-2 gap-3">
                <NumberField label={t("settings.models.inputPrice")} min={0} value={model().input_usd_per_mtok} onChange={(value) => change({ ...model(), input_usd_per_mtok: value })} />
                <NumberField label={t("settings.models.outputPrice")} min={0} value={model().output_usd_per_mtok} onChange={(value) => change({ ...model(), output_usd_per_mtok: value })} />
              </div>
            </div>
          )}
        </Rows>
      </More>
      <More id="running" summary={t("settings.running")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <NumberField label={t("settings.limits.running")} description={t("settings.limits.running.help")} min={0} max={64} step={1} value={brain.limits.running_tasks} onChange={(value) => set("limits", "running_tasks", value ?? 0)} disabled={props.readOnly} />
        </div>
        <Choice label={t("settings.limits.plans")} value={brain.limits.confirm_plans} onChange={(value) => set("limits", "confirm_plans", value)} disabled={props.readOnly} options={[{ value: "person", label: t("settings.limits.plans.person"), help: t("settings.limits.plans.person.help") }, { value: "auto", label: t("settings.limits.plans.auto"), help: t("settings.limits.plans.auto.help") }]} />
        <div>
      <Group title={t("settings.healing")} text={t("settings.healing.text")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <Choice label={t("settings.healing.mode")} value={brain.healing.mode} onChange={(value) => set("healing", "mode", value)} disabled={props.readOnly} options={[{ value: "auto", label: t("settings.healing.auto"), help: t("settings.healing.auto.help") }, { value: "off", label: t("settings.healing.off"), help: t("settings.healing.off.help") }]} />
          <NumberField label={t("settings.healing.perDay")} description={t("field.zeroNoCap")} min={0} step={1} value={brain.healing.per_day} onChange={(value) => set("healing", "per_day", value ?? 0)} disabled={props.readOnly} />
        </div>
      </Group>
      <Group title={t("settings.learning")} text={t("settings.learning.text")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <Choice label={t("settings.learning.mode")} value={brain.learning.mode} onChange={(value) => set("learning", "mode", value)} disabled={props.readOnly} options={[{ value: "auto", label: t("settings.learning.auto"), help: t("settings.learning.auto.help") }, { value: "off", label: t("settings.learning.off"), help: t("settings.learning.off.help") }]} />
          <NumberField label={t("settings.learning.perDay")} description={t("field.zeroNoCap")} min={0} step={1} value={brain.learning.per_day} onChange={(value) => set("learning", "per_day", value ?? 0)} disabled={props.readOnly} />
        </div>
        <div class="mt-4"><Switch label={t("settings.learning.accept")} description={t("settings.learning.accept.help")} checked={brain.learning.auto_accept} onCheckedChange={(on) => set("learning", "auto_accept", on)} disabled={props.readOnly} data-testid="auto-accept" /></div>
      </Group>
      <Group title={t("settings.cleanup")} text={t("settings.cleanup.text")}>
        <NumberField label={t("settings.cleanup.hours")} description={t("settings.cleanup.never")} min={0} step={1} value={brain.cleanup.superseded_after_hours} onChange={(value) => set("cleanup", "superseded_after_hours", value ?? 0)} disabled={props.readOnly} />
      </Group>
        </div>
      </More>
      <More id="connections" summary={t("settings.connections")}>
        <div>
      <Group title={t("settings.github")} text={t("settings.github.text")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <SecretField label={t("settings.github.credential")} value={brain.github?.credential} onChange={(credential) => set("github", credential ? { ...brain.github, credential } : undefined)} disabled={props.readOnly} />
          <SecretField label={t("settings.github.webhook")} description={t("settings.github.webhook.help")} value={brain.github?.webhook_secret} onChange={(secret) => { if (brain.github) set("github", { credential: brain.github.credential, ...(secret ? { webhook_secret: secret } : {}) }); }} disabled={props.readOnly || !brain.github} />
        </div>
      </Group>
      <Group title={t("settings.git")} text={t("settings.git.text")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <TextInput size="md" class="t-code" type="url" label={t("settings.git.remote")} placeholder="https://github.com/acme/workspace-files.git" value={brain.git?.remote ?? ""} onInput={(event) => set("git", event.currentTarget.value.trim() === "" ? undefined : { ...brain.git, remote: event.currentTarget.value.trim() })} disabled={props.readOnly} />
          <SecretField label={t("settings.git.credential")} description={t("settings.git.credential.help")} value={brain.git?.credential} onChange={(credential) => { if (brain.git) set("git", { remote: brain.git.remote, ...(credential ? { credential } : {}) }); }} disabled={props.readOnly || !brain.git} />
        </div>
        <Show when={props.snapshot.git}><PushStatus push={place.brief.data()?.folderPush} /></Show>
      </Group>
      <Group title={t("settings.teams")} text={t("settings.teams.text")}>
        <div class="max-w-sm"><SecretField label={t("settings.teams.webhook")} value={brain.teams?.webhook} onChange={(webhook) => set("teams", webhook ? { webhook, digest: brain.teams?.digest ?? true } : undefined)} disabled={props.readOnly} /></div>
        <Show when={brain.teams}>{(teams) => <div class="mt-4"><Switch label={t("settings.teams.digest")} description={t("settings.teams.digest.help")} checked={teams().digest !== false} onCheckedChange={(digest) => set("teams", { webhook: teams().webhook, digest })} disabled={props.readOnly} /></div>}</Show>
      </Group>
      <Show when={session.bot() || brain.telegram}>
        <Group title={t("health.delivery.telegram")}>
          <Switch label={t("settings.telegram")} description={t("settings.telegram.help")} checked={brain.telegram === true} onCheckedChange={(on) => set("telegram", on || undefined)} disabled={props.readOnly} data-testid="telegram-switch" />
        </Group>
      </Show>
      <Group title={t("settings.webhook")} text={t("settings.webhook.text")}>
        <div class="grid gap-4 sm:grid-cols-2">
          <TextInput size="md" class="t-code" type="url" label={t("settings.webhook.url")} placeholder="https://ci.example.com/brain" value={brain.webhook?.url ?? ""} onInput={(event) => set("webhook", event.currentTarget.value.trim() === "" ? undefined : { secret: brain.webhook?.secret ?? "secret:brain-webhook", url: event.currentTarget.value.trim() })} disabled={props.readOnly} />
          <SecretField label={t("settings.webhook.secret")} description={t("settings.webhook.secret.help")} value={brain.webhook?.secret} onChange={(secret) => { if (brain.webhook) set("webhook", { url: brain.webhook.url, secret: secret ?? "secret:brain-webhook" }); }} disabled={props.readOnly || !brain.webhook} />
        </div>
      </Group>
        </div>
      </More>
      <More id="approvals" summary={t("settings.approvals")}>
        <p class="max-w-[62ch] t-text text-ink-2">{t("settings.approvals.text")}</p>
        <Show when={!props.readOnly && offered().length > 0}>
          <ul class="flex flex-col gap-2" data-testid="standing-suggestions">
            <For each={offered()}>
              {(one) => (
                <li class="flex flex-wrap items-center justify-between gap-3 rounded-control border border-rule bg-wash px-4 py-3">
                  <p class="min-w-0 flex-1 basis-64 t-text text-ink-2">{tn("standing.offer", one.approved, { tool: isolate(one.tool) })} <bdi class="t-code code-ltr text-ink">{one.targets.join(", ")}</bdi></p>
                  <Button variant="outline" size="md" iconLeft="lucide-plus" onClick={() => set("approvals", one.tool, { targets: [...one.targets], per_day: one.per_day, until: one.until })}>{t("standing.fill")}</Button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Rows label={t("settings.approvals")} items={approvals()} add={t("settings.approvals.add")} disabled={props.readOnly} blank={() => ({ tool: "", targets: [], per_day: 1, until: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10) })}
          onChange={(rows) => set("approvals", Object.fromEntries(rows.map((row) => [row.tool, { targets: row.targets, per_day: row.per_day, until: row.until }])))}>
          {(rule, change) => (
            <div class="grid gap-4 sm:grid-cols-2">
              <Select size="md" label={t("settings.approvals.tool")} options={effectTools()} value={rule().tool || null} onValueChange={(tool) => { if (tool) change({ ...rule(), tool }); }} />
              <ListField label={t("settings.approvals.targets")} description={t("settings.approvals.targets.help")} value={rule().targets} onChange={(targets) => change({ ...rule(), targets })} />
              <NumberField label={t("settings.approvals.perDay")} min={1} step={1} value={rule().per_day} onChange={(value) => change({ ...rule(), per_day: value ?? 1 })} />
              <TextInput size="md" type="date" label={t("settings.approvals.until")} value={rule().until} onInput={(event) => change({ ...rule(), until: event.currentTarget.value })} />
            </div>
          )}
        </Rows>
      </More>
      <More id="more" summary={t("form.settings.more")}>
        <div class="max-w-sm">
          <TextInput size="md" label={t("settings.timezone")} description={t("settings.timezone.help")} placeholder={browserZone()} value={brain.timezone ?? ""} onInput={(event) => set("timezone", event.currentTarget.value || undefined)} disabled={props.readOnly} />
          <Show when={!props.readOnly && (brain.timezone ?? "") === "" && browserZone() !== "UTC"}><button type="button" class="link mt-1 t-text" onClick={() => set("timezone", browserZone())}>{t("settings.timezone.use", { zone: browserZone() })}</button></Show>
        </div>
        <Show when={session.user().instanceAdmin}>
          <Choice label={t("settings.platform")} value={brain.platform ?? ""} onChange={(value) => set("platform", value === "" ? undefined : value)} disabled={props.readOnly}
            options={[{ value: "", label: t("new.platform.none"), help: t("new.platform.none.help") }, { value: "read", label: t("new.platform.read"), help: t("new.platform.read.help") }, { value: "admin", label: t("new.platform.admin"), help: t("new.platform.admin.help") }]} />
        </Show>
        <Show when={session.user().instanceAdmin} fallback={<Show when={brain.runner_domain}>{(domain) => <p class="t-text text-ink-2">{t("settings.domain.set", { name: domain() })}</p>}</Show>}>
          <div class="max-w-sm"><TextInput size="md" class="t-code" label={t("settings.domain")} description={t("settings.domain.help")} placeholder="prod" value={brain.runner_domain ?? ""} onInput={(event) => set("runner_domain", event.currentTarget.value.trim() || undefined)} disabled={props.readOnly} /></div>
        </Show>
        <p class="t-text text-ink-2">{t("settings.packs", { packs: brain.packs.join(", ") || t("fields.none") })}</p>
      </More>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={() => save("Change the settings")} disabled={!form.changed()} /></Show>
    </form>
  );
}
