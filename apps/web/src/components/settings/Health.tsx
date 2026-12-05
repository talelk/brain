import { Icon } from "../ui/Icon";
import { createEffect, createSignal, Show, type JSX } from "solid-js";
import { A, useSearchParams } from "@solidjs/router";
import { Button, TextInput } from "@talelk/newui-atoms";
import { Section, StatGrid } from "@talelk/newui-organisms";
import type { AuditVerifyResult, Health as Answer, Runner } from "@brain/contracts";
import { HOST_CAPABILITY } from "@brain/contracts/launcher";
import { command, query, useAction } from "../../data/api";
import { usePlace, useSession } from "../../data/session";
import { t, tn } from "../../i18n";
import { ago, bytes, count, dateTime } from "../../lib/format";
import { Code, ConfirmButton, PushStatus, Sign } from "../bits";
import { Keyed } from "../../lib/keyed";
import { Failure, Ready, Empty } from "../ui/states";
import { Deliveries } from "../Deliveries";
import { auditBreak, said } from "../../lib/said";
import { DomainBadges } from "../Trust";
import { Capacity } from "../ui/Capacity";
import { cpus, memory } from "../../lib/amounts";
import { noRoom } from "../../lib/queue";
import { ModelFix } from "../ModelFix";
import { modelLabel } from "../../lib/model";
import { Disclosure } from "../ui/Disclosure";
import { ReadinessPanel, useHealth } from "../Readiness";

function RunnerRow(props: { runner: Runner; admin: boolean }): JSX.Element {
  /** Free slots take nothing while the runner has no room left for a sandbox. */
  const full = () => (props.runner.online && props.runner.freeSlots > 0 ? noRoom(props.runner.resources) : undefined);
  const remove = useAction(() => command("runner.remove", { runnerId: props.runner.id }));
  const capabilities = (): string => props.runner.capabilities.filter((name) => !name.startsWith(HOST_CAPABILITY)).join(", ") || t("fields.none");
  const hostCommands = (): string => props.runner.capabilities.filter((name) => name.startsWith(HOST_CAPABILITY)).map((name) => name.slice(HOST_CAPABILITY.length)).sort().join(", ");
  return (
    <li class="border-b border-rule py-3 last:border-b-0">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <div class="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-2"><p class="min-w-0 truncate t-text font-semibold text-ink">{props.runner.name}</p><DomainBadges domains={props.runner.domains} /></div>
        <Sign ok={props.runner.online} yes={t("health.runner.online")} no={t("health.runner.offline")} />
        <span class="t-text text-ink-2">{full() ? t(`queue.slot.full.${full()!}`) : tn("health.runner.slots", props.runner.slots, { free: props.runner.freeSlots })}</span>
      </div>
      <Show when={!props.runner.online && props.runner.lastSeenAt}><p class="t-meta text-ink-3">{t("health.runner.seen", { when: ago(props.runner.lastSeenAt ?? 0) })}</p></Show>
      <Show when={props.runner.online && props.runner.resources}>
        {(resources) => <div class="mt-2 flex flex-col gap-1.5"><Capacity runner={props.runner.name} resources={resources()} /><p class="t-meta text-ink-3">{t("capacity.most", { memory: memory(resources().sandbox.memoryMb), cpus: cpus(resources().sandbox.cpuMillicores) })}</p></div>}
      </Show>
      {/* What a runner has is told to an instance admin only, who may also remove it. */}
      <Show when={props.admin}>
        <Disclosure>
          <p class="t-meta text-ink-2">{t("health.runner.engines", { engines: props.runner.engines.join(", ") || t("fields.none") })} {t("health.runner.has", { capabilities: capabilities() })}</p>
          <p class="t-meta text-ink-2" data-testid="host-commands">{hostCommands() ? t("health.runner.hostCommands", { names: hostCommands() }) : t("health.runner.hostCommands.none")}</p>
          <div><ConfirmButton label={t("action.remove")} confirm={t("health.runner.remove.confirm", { name: props.runner.name })} busy={remove.busy()} onConfirm={() => void remove.run()} /></div>
        </Disclosure>
      </Show>
      <Failure error={remove.error()} class="mt-2" />
    </li>
  );
}

/** A one-time token and the command that starts a runner with it. */
function AddRunner(): JSX.Element {
  const [name, setName] = createSignal("");
  const [domains, setDomains] = createSignal("");
  const [made, setMade] = createSignal<{ token: string; expiresAt: number }>();
  const [copied, setCopied] = createSignal(false);
  const named = (): string[] => domains().split(/[\s,]+/u).filter((domain) => domain !== "");
  const make = useAction(async () => { setCopied(false); setMade(await command("runner.token", { ...(name().trim() ? { name: name().trim() } : {}), domains: named() })); });
  const line = (): string => `pnpm brain runner --governor ${location.origin} --token ${made()?.token ?? ""}`;
  return (
    <div class="rounded-card border border-rule bg-sheet p-4 sm:p-5">
      <p class="max-w-[62ch] t-text text-ink-2">{t("health.runner.add.text")}</p>
      <Show when={made()} fallback={
        <form class="mt-4 flex flex-wrap items-end gap-3" onSubmit={(event) => { event.preventDefault(); void make.run(); }}>
          <div class="w-64 max-w-full"><TextInput size="md" label={t("health.runner.name")} placeholder={t("health.runner.name.help")} value={name()} onInput={(event) => setName(event.currentTarget.value)} maxlength={100} /></div>
          <div class="w-64 max-w-full"><TextInput size="md" class="t-code" label={t("health.runner.domains")} placeholder={t("health.runner.name.help")} aria-describedby="runner-domains-help" value={domains()} onInput={(event) => setDomains(event.currentTarget.value)} maxlength={500} /></div>
          <Button type="submit" variant="solid" theme="blue" size="md" loading={make.busy()}>{t("health.runner.token")}</Button>
          <p id="runner-domains-help" class="w-full max-w-[62ch] t-meta text-ink-3">{t("health.runner.domains.help")}</p>
        </form>
      }>
        {(token) => (
          <div class="mt-4 flex flex-col gap-3">
            <Show when={named().length > 0}><p class="flex flex-wrap items-center gap-2 t-text text-ink-2">{t("health.runner.domains.token")} <DomainBadges domains={named()} /></p></Show>
            <p class="t-text text-ink">{t("health.runner.run")}</p>
            <Code text={line()} />
            <div class="flex flex-wrap items-center gap-3">
              <Button variant="outline" size="md" iconLeft={copied() ? "lucide-check" : "lucide-copy"} onClick={() => void navigator.clipboard.writeText(line()).then(() => setCopied(true))}>{copied() ? t("action.copied") : t("action.copy")}</Button>
              <span class="t-meta text-ink-3">{t("health.runner.expires", { when: dateTime(token().expiresAt) })}</span>
            </div>
          </div>
        )}
      </Show>
      <Failure error={make.error()} class="mt-3" />
    </div>
  );
}

function Audit(props: { audit: Answer["audit"]; admin: boolean }): JSX.Element {
  const [result, setResult] = createSignal<AuditVerifyResult>();
  const verify = useAction(async () => setResult(await query("audit.verify", {})));
  return (
    <>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Sign verified ok={props.audit.problem === null} yes={t("health.audit.ok")} no={t("health.audit.problem")} />
        <p class="min-w-0 flex-1 basis-60 t-text text-ink-2">
          {tn("health.audit.events", props.audit.events, { n: count(props.audit.events) })} {props.audit.lastCheckpointAt ? t("health.audit.checkpoint", { when: ago(props.audit.lastCheckpointAt) }) : t("health.audit.checkpoint.none")}
        </p>
        <Show when={props.admin}><Button variant="outline" size="md" loading={verify.busy()} onClick={() => void verify.run()}>{t("health.audit.verify")}</Button></Show>
      </div>
      <Show when={props.audit.problem}>
        {(problem) => (
          <div class="mt-3 rounded-card bg-bad-soft px-4 py-3 t-text text-bad" role="alert">
            <p>{t("ready.record")}</p>
            <Disclosure class="mt-1" summary={t("ready.details")}><p class="break-words t-meta" dir="auto">{said(problem())}</p></Disclosure>
          </div>
        )}
      </Show>
      <Failure error={verify.error()} class="mt-3" />
      <Show when={result()}>
        {(verified) => (
          <p role="status" class={`mt-3 rounded-card px-4 py-3 t-text ${verified().ok ? "bg-ok-soft text-ok" : "bg-bad-soft text-bad"}`}>
            {verified().ok ? t("health.audit.verified", { events: count(verified().events), checkpoints: verified().checkpoints }) : t("health.audit.broken", { detail: verified().break ? auditBreak(verified().break?.kind ?? "", verified().break?.seq ?? null, verified().break?.detail ?? "") : "" })}
          </p>
        )}
      </Show>
    </>
  );
}

/** Health: what Brain needs to run work and keep its record. */
export function Health(): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const health = useHealth(place.id);
  const admin = (): boolean => session.user().instanceAdmin;
  /** `?open=runners` or `?open=record`, as a readiness item leads here: that part is brought into view. */
  const [search] = useSearchParams<{ open?: string }>();
  const parts = new Map<string, HTMLElement>();
  const part = (name: string) => (element: HTMLElement): void => void parts.set(name, element);
  createEffect(() => {
    const named = search.open;
    if (named && health.data()) requestAnimationFrame(() => parts.get(named)?.scrollIntoView({ block: "start" }));
  });
  return (
    <>
      <p class="mb-4 t-text text-ink-2">{t("health.text")}</p>
      <div class="mb-6"><ReadinessPanel /></div>
      <Ready shape="cards" data={health.data()} error={health.error()} retry={health.refetch}>
        {(loaded) => (
          <div class="flex flex-col gap-6">
            <StatGrid columns={4} stats={[
              { label: t("health.runners"), icon: "lucide-server", value: `${loaded().runners.filter((runner) => runner.online).length} / ${loaded().runners.length}`, hint: t("health.runners.aside") },
              { label: t("health.models"), icon: "lucide-brain-circuit", value: loaded().models.length === 0 || loaded().models.some((model) => model.pending) ? "—" : `${loaded().models.filter((model) => model.reachable).length} / ${loaded().models.length}`, hint: t("instance.health.models.hint") },
              { label: t("health.audit"), icon: "lucide-shield-check", value: loaded().audit.problem === null ? t("health.audit.ok") : t("health.audit.problem"), hint: tn("health.audit.events", loaded().audit.events, { n: count(loaded().audit.events) }) },
              { label: t("health.backup"), icon: "lucide-archive", value: loaded().backup.lastAt ? ago(loaded().backup.lastAt ?? 0) : "—", hint: loaded().backup.lastAt ? dateTime(loaded().backup.lastAt ?? 0) : t("health.backup.none") },
            ]} />
            <Show when={loaded().unknownCalls > 0}>
              <p class="flex items-start gap-2 rounded-card border border-(--needs-line) bg-sheet px-4 py-3 t-text text-ink" data-testid="unknown-calls">
                <Icon name="lucide-circle-help" class="mt-0.5 size-4 shrink-0 text-needs-text" />
                <span>{tn("health.unknownCalls", loaded().unknownCalls, { n: count(loaded().unknownCalls) })} <A class="link" href={`${place.to("/inbox")}?show=answer`}>{t("health.unknownCalls.inbox")}</A></span>
              </p>
            </Show>
            <Show when={loaded().archived.count > 0}>
              <div class="flex items-start gap-2 rounded-card border border-rule bg-sheet px-4 py-3" data-testid="archived-goals">
                <Icon name="lucide-archive" class="mt-0.5 size-4 shrink-0 text-ink-3" />
                <div class="min-w-0 flex-1">
                  <p class="t-text text-ink">{tn("health.archived", loaded().archived.count, { n: count(loaded().archived.count), size: bytes(loaded().archived.bytes) })}</p>
                  <p class="t-meta text-ink-3">{t("health.archived.text")}</p>
                  <ul class="mt-1 flex flex-col">
                    <Keyed each={loaded().archived.goals} by={(goal) => goal.taskId}>{(goal) => <li class="min-w-0"><A class="link block truncate py-0.5 t-text" href={place.to(`/tasks/${goal().taskId}`)} dir="auto">{goal().title}</A></li>}</Keyed>
                  </ul>
                  <Show when={loaded().archived.count > loaded().archived.goals.length}><p class="t-meta"><A class="link" href={`${place.to("/work")}?state=stopped`}>{t("health.archived.more", { n: count(loaded().archived.count - loaded().archived.goals.length) })}</A></p></Show>
                </div>
              </div>
            </Show>
            <div class="grid items-start gap-6 2xl:grid-cols-2">
              <div ref={part("runners")}><Section title={t("health.runners")} description={t("health.runners.aside")} headingLevel={2}>
                <Show when={loaded().runners.length > 0} fallback={<Empty bordered icon="lucide-server-off" title={t("health.runners.none")} description={t("health.runners.none.text")} />}>
                  <ul class="rounded-card border border-rule bg-sheet px-4"><Keyed each={loaded().runners} by={(runner) => runner.id}>{(runner) => <RunnerRow runner={runner()} admin={admin()} />}</Keyed></ul>
                </Show>
                <Show when={admin()}><Disclosure class="mt-3" open={search.open === "runners" && loaded().runners.every((runner) => !runner.online)} summary={t("health.runner.add")}><AddRunner /></Disclosure></Show>
              </Section></div>
              <div class="flex flex-col gap-6">
                <Section title={t("health.models")} headingLevel={2}>
                  <Show when={loaded().models.length > 0} fallback={<Empty bordered icon="lucide-brain-circuit" title={t("health.models.none")} description={t("health.models.none.text")} action={<Button variant="outline" route={place.to()}>{t("health.models.connect")}</Button>} />}>
                    <ul class="rounded-card border border-rule bg-sheet px-4">
                      <Keyed each={loaded().models} by={(model) => model.name}>
                        {(model) => (
                          <li class="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-rule py-3 last:border-b-0">
                            <code class="t-code code-ltr font-medium text-ink">{modelLabel(model())}</code>
                            <Show when={!model().pending} fallback={<span class="inline-flex items-center gap-1.5 t-text text-ink-2" data-testid="model-checking"><Icon name="lucide-circle-dashed" class="size-4 text-ink-3" />{t("ready.checking")}</span>}>
                              <Sign ok={model().reachable} yes={t("health.models.reachable")} no={t("health.models.unreachable")} />
                            </Show>
                            <span class="min-w-0 flex-1 basis-48 t-text text-ink-2">{said(model().detail)}</span>
                            <Show when={!model().priced}><span class="inline-flex items-center gap-1.5 t-meta text-ink-2"><Icon name="lucide-info" class="size-3.5 text-ink-3" />{t("health.models.unpriced")}</span></Show>
                            <Show when={model().inherited}><span class="basis-full t-meta text-ink-3">{model().inherited?.workspace ? t("health.models.inherited", { workspace: model().inherited?.workspace ?? "" }) : t("health.models.inherited.admin")}</span></Show>
                            <Show when={(!model().reachable && !model().pending) || place.can("admin")}><span class="basis-full"><ModelFix model={model()} /></span></Show>
                          </li>
                        )}
                      </Keyed>
                    </ul>
                  </Show>
                </Section>
                <Deliveries deliveries={loaded().deliveries} unset={new Set(loaded().readiness.flatMap((item) => (item.id === "secret" && (item.params["use"] === "teams" || item.params["use"] === "webhook") ? [String(item.params["use"])] : [])))} />
                <Show when={loaded().folderPush !== undefined}>
                  <Section title={t("health.folderPush")} description={t("health.folderPush.aside")} headingLevel={2}><div class="rounded-card border border-rule bg-sheet p-4"><PushStatus push={loaded().folderPush} /></div></Section>
                </Show>
                <div ref={part("record")}><Section title={t("health.audit")} description={t("health.audit.aside")} headingLevel={2}><div class="rounded-card border border-rule bg-sheet p-4"><Audit audit={loaded().audit} admin={admin()} /></div></Section></div>
                <Show when={loaded().resources}>{(used) => (
                  <p class="flex items-start gap-2 t-text text-ink-2" data-testid="resources">
                    <Icon name="lucide-gauge" class="mt-0.5 size-4 shrink-0 text-ink-3" />
                    <span class="flex min-w-0 flex-wrap items-center gap-x-3">{t("health.resources", { used: count(used().governorMb), budget: count(used().budgetMb) })}
                      <Sign ok={used().governorMb <= used().budgetMb} yes={t("health.resources.within")} no={t("health.resources.above")} />
                      <Show when={used().governorMb > used().budgetMb}><span class="basis-full t-meta text-ink-3">{t("health.resources.over")}</span></Show>
                    </span>
                  </p>
                )}</Show>
                <p class="flex items-start gap-2 t-text text-ink-2" data-testid="proof-bytes"><Icon name="lucide-file-check" class="mt-0.5 size-4 shrink-0 text-ink-3" />{t("health.proofs", { size: bytes(loaded().proofBytes) })} <A class="link" href={place.to("/settings/general")}>{t("health.proofs.keep")}</A></p>
              </div>
            </div>
            <p class="t-meta text-ink-3">{t("health.version", { version: loaded().version })}</p>
          </div>
        )}
      </Ready>
    </>
  );
}
