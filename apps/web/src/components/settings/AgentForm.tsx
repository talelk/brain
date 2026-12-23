import { createSignal, For, Show, untrack, type JSX } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import { Button, Switch, Textarea } from "@talelk/newui-atoms";
import { Select } from "@talelk/newui-molecules";
import type { AgentFile, Snapshot, SnapshotManifest } from "@brain/contracts";
import { DISCOVERY_ABOVE, ROUTING_DEFAULTS, TOOL_DISCOVERY, type ToolDiscovery } from "@brain/contracts/limits";
import { DEFAULT_SANDBOX, PROFILES, profileOfNative, sandboxOf, type Profile } from "@brain/contracts/resources";
import { isolate } from "../../lib/format";
import { t } from "../../i18n";
import { agentToml, paths } from "../../lib/files";
import { ENGINES, NATIVE_LEVELS } from "../../lib/model";
import { Choice, NumberField, PickMany } from "../fields";
import { Failure } from "../ui/states";
import { Disclosure } from "../ui/Disclosure";
import { Group, MarkdownEditor, Problems, SaveBar, problemsOf, strip, useChanged, useFileText, useWrite } from "../forms";

/** What an agent is and may use: its `agent.toml` and its prompt. */
export function AgentForm(props: { name: string; initial: AgentFile; isNew: boolean; snapshot: Snapshot; readOnly: boolean; onSaved: () => void }): JSX.Element {
  const [agent, setAgent] = createStore<AgentFile>(structuredClone(strip(props.initial)));
  const [prompt, setPrompt, promptError, promptEdit] = useFileText(() => paths.prompt(props.name), `# ${props.name}\n\n`, props.isNew);
  const form = useChanged(() => JSON.stringify(agent));
  /** Who may hand the agent work: a person, Brain's own, the other agents and the Plays. */
  const starters = (): { label: string; value: string }[] => [...["person", "heal", "learn", "revert"], ...Object.keys(props.snapshot.agents).filter((name) => name !== props.name), ...Object.keys(props.snapshot.plays).map((name) => `play:${name}`)].map((value) => ({ label: value, value }));
  const write = useWrite(() => { form.saved(); promptEdit.saved(); props.onSaved(); });
  const save = (): void => { const text = prompt(); if (text === undefined) return; void write.run([{ path: paths.agent(props.name), content: agentToml(unwrap(agent)) }, { path: paths.prompt(props.name), content: text }], `${props.isNew ? "Add" : "Change"} the agent ${props.name}`); };
  const engines = (): string[] => [...new Set([...ENGINES, ...agent.engine])];
  return (
    <form onSubmit={(event) => { event.preventDefault(); save(); }}>
      <Group title={t("agent.what")}>
        <Problems items={problemsOf(write, paths.agent(props.name))} />
        <Textarea size="md" label={t("field.description")} description={t("agent.description.help")} rows={2} value={agent.description} onInput={(event) => setAgent("description", event.currentTarget.value)} required disabled={props.readOnly} />
      </Group>
      <Group title={t("agent.tools")} text={t("agent.tools.text")}>
        <PickMany label={t("agent.workspaceTools")} options={Object.entries(props.snapshot.tools).map(([name, tool]) => ({ value: name, label: name, help: t(`effect.${tool.effect}`) }))} value={agent.tools} onChange={(value) => setAgent("tools", value)} disabled={props.readOnly} />
        <Choice label={t("agent.native")} value={agent.native} onChange={(value) => { setAgent("native", value); if (value !== "all") setAgent("model_in_commands", false); if (value === "none") setAgent("skills", undefined); }} disabled={props.readOnly} options={NATIVE_LEVELS.map((level) => ({ value: level, label: t(`agent.native.${level}`), help: t(`agent.native.${level}.help`) }))} />
        <Show when={Object.keys(props.snapshot.skills ?? {}).length > 0 && agent.native !== "none"}>
          <PickMany label={t("agent.skills")} description={t("agent.skills.help")} options={Object.entries(props.snapshot.skills ?? {}).map(([name, skill]) => ({ value: name, label: name, help: skill.description }))} value={agent.skills ?? []} onChange={(value) => setAgent("skills", value.length > 0 ? value : undefined)} disabled={props.readOnly} />
        </Show>
      </Group>
      <Group title={t("agent.prompt")} text={t("agent.prompt.text")}>
        <Show when={prompt() !== undefined} fallback={<Show when={promptError()} fallback={<p class="t-meta text-ink-3">{t("common.loading")}</p>}><Failure error={promptError()} /></Show>}>
          <MarkdownEditor label={t("agent.prompt")} hideLabel value={prompt() ?? ""} onChange={setPrompt} problems={problemsOf(write, paths.prompt(props.name))} readOnly={props.readOnly} />
        </Show>
      </Group>
      <div class="flex flex-col gap-2 border-t border-rule pt-4">
        <Disclosure id="agent-more" summary={t("form.settings.more")}>
          <PickMany label={t("agent.engines")} description={t("agent.engines.help")} options={engines().map((name) => ({ value: name, label: name }))} value={agent.engine} onChange={(value) => setAgent("engine", value)} disabled={props.readOnly} />
          <Show when={props.snapshot.models.length > 1 || agent.routing}>
            <ModelChoice agent={agent} models={props.snapshot.models} disabled={props.readOnly} onModel={(model) => { setAgent("routing", undefined); setAgent("model", model); }} onRouting={(routing) => { setAgent("model", undefined); setAgent("routing", reconcile(routing)); }} />
          </Show>
          <ResourcesField agent={agent} onChange={(resources) => setAgent("resources", reconcile(resources))} disabled={props.readOnly} />
          <Select size="md" label={t("agent.discovery")} description={t("agent.discovery.help", { n: DISCOVERY_ABOVE })} options={TOOL_DISCOVERY.map((mode) => ({ label: t(`agent.discovery.${mode}`), value: mode }))} value={agent.tool_discovery} onValueChange={(value) => { if (value) setAgent("tool_discovery", value as ToolDiscovery); }} disabled={props.readOnly} />
          <PickMany label={t("agent.startedBy")} description={t("agent.startedBy.help")} options={starters()} value={agent.started_by ?? []} onChange={(value) => setAgent("started_by", value.length > 0 ? value : undefined)} disabled={props.readOnly} />
          <Show when={agent.native === "all"}>
            <Switch label={t("agent.modelInCommands")} description={t("agent.modelInCommands.help")} checked={agent.model_in_commands} onCheckedChange={(on) => setAgent("model_in_commands", on)} disabled={props.readOnly} />
          </Show>
        </Disclosure>
        {/* A new agent sets its limits here; a saved one changes them in Limits under the form. */}
        <Show when={props.isNew}>
          <Disclosure summary={t("limits.summary.default")}>
            <p class="t-text text-ink-2">{t("agent.limits.text")}</p>
            <div class="grid gap-4 sm:grid-cols-3">
              <NumberField label={t("agent.limits.turns")} description={t("field.zeroNoCap")} min={0} step={1} value={agent.limits.turns} onChange={(value) => setAgent("limits", "turns", value ?? 0)} disabled={props.readOnly} />
              <NumberField label={t("agent.limits.tokens")} description={t("field.zeroNoCap")} min={0} step={1000} value={agent.limits.tokens} onChange={(value) => setAgent("limits", "tokens", value ?? 0)} disabled={props.readOnly} />
              <NumberField label={t("agent.limits.spend")} description={t("field.zeroNoCap")} min={0} value={agent.limits.spend_usd} onChange={(value) => setAgent("limits", "spend_usd", value ?? 0)} disabled={props.readOnly} />
            </div>
          </Disclosure>
        </Show>
      </div>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={save} shown={[paths.agent(props.name), paths.prompt(props.name)]} disabled={prompt() === undefined || !(props.isNew || form.changed() || promptEdit.changed())} /></Show>
    </form>
  );
}

/** The value of the model choice that chooses by results: no model's name, since a name holds no space. */
const BY_RESULTS = "by results";
type Routing = NonNullable<AgentFile["routing"]>;
/** What a model costs for ranking: its two prices together, and none last. */
const price = (model: SnapshotManifest["models"][number]): number => (model.input_usd_per_mtok === undefined && model.output_usd_per_mtok === undefined ? Number.POSITIVE_INFINITY : (model.input_usd_per_mtok ?? 0) + (model.output_usd_per_mtok ?? 0));

/** Which model does an agent's work: the workspace's first, one it names, or the cheapest of a list that has proved itself (`[routing]`). */
function ModelChoice(props: { agent: AgentFile; models: SnapshotManifest["models"]; disabled: boolean; onModel: (model: string | undefined) => void; onRouting: (routing: Routing) => void }): JSX.Element {
  const routing = (): Routing | undefined => props.agent.routing;
  const choose = (value: string | null): void => {
    if (value === null) return;
    if (value !== BY_RESULTS) return props.onModel(value || undefined);
    // Cheapest first, by price: the dearest is the one trusted until another has proved itself.
    const ordered = [...props.models].sort((a, b) => price(a) - price(b)).map((model) => model.name);
    props.onRouting({ models: ordered, min_acceptance: ROUTING_DEFAULTS.min_acceptance, min_samples: ROUTING_DEFAULTS.min_samples });
  };
  const set = (change: Partial<Routing>): void => props.onRouting({ ...(unwrap(routing()) as Routing), ...change });
  /** What the last move or removal did, said to a screen reader. */
  const [moved, setMoved] = createSignal("");
  let list: HTMLOListElement | undefined;
  /** The order changes the rows, which drops the focus: it goes back to the model's own button, or its other one where that one is spent. */
  const focus = (name: string, ...buttons: string[]): void => queueMicrotask(() => {
    const row = [...(list?.children ?? [])].find((item) => (item as HTMLElement).dataset["model"] === name);
    buttons.map((which) => row?.querySelector<HTMLButtonElement>(`[data-move="${which}"]`)).find((button) => button && !button.disabled)?.focus();
  });
  const move = (at: number, by: number): void => {
    const models = [...routing()!.models];
    const [one] = models.splice(at, 1);
    models.splice(at + by, 0, one!);
    set({ models });
    setMoved(t("agent.routing.moved", { name: isolate(one!), n: at + by + 1, total: models.length }));
    focus(one!, by < 0 ? "up" : "down", by < 0 ? "down" : "up");
  };
  const remove = (name: string): void => {
    const models = routing()!.models;
    const next = models[models.indexOf(name) + 1] ?? models[models.indexOf(name) - 1]!;
    set({ models: models.filter((one) => one !== name) });
    setMoved(t("agent.routing.removed", { name: isolate(name) }));
    focus(next, "remove", "up", "down");
  };
  const label = (name: string): string => { const model = props.models.find((one) => one.name === name); return model ? `${model.name} (${model.model})` : name; };
  const others = (): string[] => props.models.map((model) => model.name).filter((name) => !routing()?.models.includes(name));
  return (
    <div class="flex flex-col gap-4">
      <Select size="md" label={t("agent.model")} description={t(routing() ? "agent.routing.help" : "agent.model.help")} options={[{ label: t("agent.model.default"), value: "" }, ...props.models.map((model) => ({ label: label(model.name), value: model.name })), ...(props.models.length > 1 ? [{ label: t("agent.routing.choice"), value: BY_RESULTS }] : [])]}
        value={routing() ? BY_RESULTS : props.agent.model ?? ""} onValueChange={choose} disabled={props.disabled} />
      <Show when={routing()}>
        {(route) => (
          <fieldset class="flex min-w-0 flex-col gap-3" disabled={props.disabled}>
            <legend class="mb-1.5 t-text font-medium text-ink-2">{t("agent.routing.models")}</legend>
            <p class="sr-only" role="status">{moved()}</p>
            <ol ref={list} class="flex flex-col divide-y divide-rule rounded-card border border-rule bg-paper" data-testid="route-models">
              <For each={route().models}>
                {(name, at) => (
                  <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 pe-2 ps-3.5" data-model={name}>
                    <span class="t-meta tabular text-ink-3">{at() + 1}</span>
                    <span class="min-w-0 flex-1 basis-36 break-words t-code text-ink" dir="ltr">{label(name)}</span>
                    <Show when={at() === route().models.length - 1}><span class="whitespace-nowrap rounded-full bg-wash px-2 py-0.5 t-meta text-ink-2">{t("agent.routing.trusted")}</span></Show>
                    <Show when={!props.disabled}>
                      <span class="ms-auto flex gap-1 max-sm:basis-full max-sm:justify-end">
                        <Button variant="ghost" size="sm" icon="lucide-arrow-up" data-move="up" aria-label={t("agent.routing.cheaper", { name })} disabled={at() === 0} onClick={() => move(at(), -1)} />
                        <Button variant="ghost" size="sm" icon="lucide-arrow-down" data-move="down" aria-label={t("agent.routing.dearer", { name })} disabled={at() === route().models.length - 1} onClick={() => move(at(), 1)} />
                        <Button variant="ghost" size="sm" icon="lucide-trash-2" data-move="remove" aria-label={t("agent.routing.remove", { name })} disabled={route().models.length <= 2} onClick={() => remove(name)} />
                      </span>
                    </Show>
                  </li>
                )}
              </For>
            </ol>
            <Show when={!props.disabled && others().length > 0}>
              <div class="max-w-sm"><Select size="md" label={t("agent.routing.add")} options={[{ label: t("agent.routing.add.choose"), value: "" }, ...others().map((name) => ({ label: label(name), value: name }))]} value="" onValueChange={(name) => { if (name) set({ models: [name, ...route().models] }); }} /></div>
            </Show>
            <div class="grid gap-4 sm:grid-cols-2">
              <NumberField label={t("agent.routing.acceptance")} description={t("agent.routing.acceptance.help")} min={0} max={100} step={1} value={Math.round(route().min_acceptance * 100)} onChange={(value) => set({ min_acceptance: Math.min(100, Math.max(0, value ?? 80)) / 100 })} disabled={props.disabled} />
              <NumberField label={t("agent.routing.samples")} description={t("agent.routing.samples.help")} min={1} max={1000} step={1} value={route().min_samples} onChange={(value) => set({ min_samples: value ?? ROUTING_DEFAULTS.min_samples })} disabled={props.disabled} />
            </div>
          </fieldset>
        )}
      </Show>
    </div>
  );
}

/** What an agent's sandbox is given: its size by itself, one of the named sizes, or memory and CPUs of its own. */
function ResourcesField(props: { agent: AgentFile; onChange: (resources: AgentFile["resources"]) => void; disabled: boolean }): JSX.Element {
  const own = (): boolean => props.agent.resources?.memory_mb !== undefined || props.agent.resources?.cpus !== undefined;
  const [custom, setCustom] = createSignal(untrack(own));
  const chosen = (): string => (custom() || own() ? "custom" : props.agent.resources?.profile ?? "auto");
  const automatic = (): string => t("agent.resources.auto", { size: t(`agent.resources.size.${profileOfNative(props.agent.native)}`) });
  const choose = (value: string | null): void => {
    if (value === null || value === chosen()) return;
    setCustom(value === "custom");
    // Its own memory starts from the size it had, so there is something to change.
    if (value === "custom") { const size = sandboxOf(props.agent, DEFAULT_SANDBOX); props.onChange({ memory_mb: size.memoryMb, cpus: size.cpuMillicores / 1000 }); }
    else props.onChange(value === "auto" ? undefined : { profile: value as Profile });
  };
  const set = (key: "memory_mb" | "cpus", value: number | undefined): void => {
    const next = { ...props.agent.resources, profile: undefined, [key]: value };
    props.onChange(next.memory_mb === undefined && next.cpus === undefined ? undefined : next);
  };
  return (
    <div class="flex flex-col gap-4">
      <Select size="md" label={t("agent.resources")} description={t("agent.resources.help")} options={[{ label: automatic(), value: "auto" }, ...PROFILES.map((profile) => ({ label: t(`agent.resources.${profile}`), value: profile })), { label: t("agent.resources.custom"), value: "custom" }]} value={chosen()} onValueChange={choose} disabled={props.disabled} />
      <Show when={chosen() === "custom"}>
        <div class="grid gap-4 sm:grid-cols-2">
          <NumberField label={t("agent.resources.memory")} min={128} step={128} value={props.agent.resources?.memory_mb} onChange={(value) => set("memory_mb", value)} disabled={props.disabled} />
          <NumberField label={t("agent.resources.cpus")} min={0.1} step={0.1} value={props.agent.resources?.cpus} onChange={(value) => set("cpus", value)} disabled={props.disabled} />
        </div>
      </Show>
    </div>
  );
}
