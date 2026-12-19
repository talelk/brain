import { lazy, createEffect, createSignal, For, on, onMount, Show, untrack, type Accessor, type JSX, Suspense } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import { useSearchParams } from "@solidjs/router";
import { Button, Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import { Select, toast } from "@talelk/newui-molecules";
import type { AgentFile, InputSpec, PlayFile, Problem, Snapshot, SnapshotManifest, StepSpec, ToolFile, VerifySpec } from "@brain/contracts";
import { EFFECT_FLOOR, EFFECTS, effectOf } from "@brain/contracts/effects";
import { DISCOVERY_ABOVE, durationMs, LIMIT_DEFAULTS, ROUTING_DEFAULTS, TOOL_DISCOVERY, type ToolDiscovery } from "@brain/contracts/limits";
import { span } from "../lib/amounts";
import { DEFAULT_SANDBOX, PROFILES, profileOfNative, sandboxOf, type Profile } from "@brain/contracts/resources";
import { type ApiFailure, command, useAction, useQuery, type Action } from "../data/api";
import { usePlace, useSession } from "../data/session";
import { isolate } from "../lib/format";
import { said } from "../lib/said";
import { t, tn } from "../i18n";
import { agentToml, brainOf, brainToml, paths, playToml, toolToml, type Brain, type Model, type Project } from "../lib/files";
import { ENGINES, NATIVE_LEVELS, slugify } from "../lib/model";
import { onGithub, projectNameOf } from "../lib/repo";
import { CodeEditor } from "./CodeEditor";
import { Choice, LinesField, ListField, NumberField, PickMany, Rows } from "./fields";
import { OutcomeFields, type OutcomeDraft } from "./Outcome";
import { linesOf } from "../lib/lines";
import { VerifyRows } from "./VerifyRows";
import { PushStatus } from "./bits";
import { Empty, Failure } from "./ui/states";
import { offline } from "../data/live";
import { AnyHostBadge, NetworkField } from "./Trust";
import { DataBadge, DataSelect } from "./DataLevel";
import { ScheduleEditor } from "./Schedule";
import { Disclosure } from "./ui/Disclosure";

const FileMarkdown = lazy(() => import("./FileMarkdown"));

/** The forms of Knowledge and Settings. Each starts from the active snapshot, and saving writes whole files through `file.write`. */

interface FileDraft { readonly path: string; readonly content: string }
export type Write = Action<[files: readonly FileDraft[], message: string]>;

/** Saving files: one commit, a short confirmation, or the refusal with each problem. */
export function useWrite(done?: () => void): Write {
  const place = usePlace();
  return useAction(async (files: readonly FileDraft[], message: string) => {
    await command("file.write", { workspaceId: place.id(), files: [...files], message });
    toast.success({ title: t("workspace.saved") });
    done?.();
  });
}

/**
 * Whether what a form holds differs from what it opened with or last saved: only then is there something to save. `saved` is called once a
 * save went through.
 */
function useChanged(held: Accessor<string>): { readonly changed: Accessor<boolean>; readonly saved: () => void } {
  const [kept, setKept] = createSignal(untrack(held));
  return { changed: () => held() !== kept(), saved: () => setKept(untrack(held)) };
}

/** The problems of a refused save that are not about `shown`, each with the file it names. */
const elsewhere = (problems: readonly Problem[], shown: readonly string[]): Problem[] => problems.filter((problem) => !shown.includes(problem.path));
export const problemsOf = (write: Write, path: string): Problem[] => (write.error()?.problems ?? []).filter((problem) => problem.path === path);

export function SaveBar(props: { write: Write; onSave: () => void; shown?: readonly string[]; disabled?: boolean; label?: string; /** Beside Save, such as Cancel. */ extra?: JSX.Element }): JSX.Element {
  return (
    <div class="mt-6 flex flex-col gap-3 border-t border-rule pt-5">
      <Failure error={props.write.error()} problems={elsewhere(props.write.error()?.problems ?? [], props.shown ?? [])} />
      <div class="flex flex-wrap gap-2"><Button variant="solid" theme="blue" size="md" loading={props.write.busy()} disabled={offline() || props.disabled} onClick={props.onSave}>{props.label ?? t("action.save")}</Button>{props.extra}</div>
    </div>
  );
}

const Group = (props: { title: string; text?: string; children: JSX.Element }): JSX.Element => (
  <section class="border-t border-rule py-6 first:border-t-0 first:pt-0">
    <h3 class="t-head text-ink">{props.title}</h3>
    <Show when={props.text}><p class="mt-1 max-w-[62ch] t-text text-ink-2">{props.text}</p></Show>
    <div class="mt-4 flex flex-col gap-4">{props.children}</div>
  </section>
);
const Problems = (props: { items: readonly Problem[] }): JSX.Element => <Show when={props.items.length > 0}><ul class="flex flex-col gap-1 rounded-card bg-bad-soft px-4 py-3 t-text text-bad" role="alert"><For each={props.items}>{(problem) => <li>{said(problem.message)}</li>}</For></ul></Show>;

/** Markdown with a preview: a prompt, a memory entry. */
export function MarkdownEditor(props: { value: string; onChange: (value: string) => void; label: string; /** A heading above already says what the text is. */ hideLabel?: boolean; problems?: readonly Problem[]; readOnly?: boolean }): JSX.Element {
  const [preview, setPreview] = createSignal(false);
  return (
    <div>
      <div class="mb-2 flex items-center justify-between gap-3">
        <span class={props.hideLabel ? "sr-only" : "t-text font-medium text-ink-2"}>{props.label}</span>
        <button type="button" class="link ms-auto min-h-6 t-text" aria-pressed={preview()} onClick={() => setPreview(!preview())}>{preview() ? t("editor.write") : t("editor.preview")}</button>
      </div>
      <Show when={preview()} fallback={<CodeEditor value={props.value} onChange={props.onChange} label={props.label} problems={props.problems} readOnly={props.readOnly} rows={14} wrap />}>
        <div class="rounded-card border border-rule-2 bg-sheet p-5"><Suspense><FileMarkdown text={props.value} /></Suspense></div>
      </Show>
    </div>
  );
}

/** A file's text, read once, then the person's own draft of it. */
function useFileText(path: Accessor<string>, fallback: string, skip: boolean): [Accessor<string | undefined>, (text: string) => void, Accessor<ApiFailure | undefined>, { readonly changed: Accessor<boolean>; readonly saved: () => void }] {
  const place = usePlace();
  const [text, setText] = createSignal<string | undefined>(skip ? fallback : undefined);
  /** The text as it was read or last saved. */
  const [kept, setKept] = createSignal<string | undefined>(skip ? fallback : undefined);
  const read = useQuery("file.read", () => (skip ? undefined : { workspaceId: place.id(), path: path() }));
  createEffect(on(() => read.data() ?? (read.error()?.code === "NOT_FOUND" ? { content: fallback } : undefined), (file) => { if (file && text() === undefined) { setText(file.content); setKept(file.content); } }));
  /** A read that failed for a reason other than "no such file yet": shown instead of a loading line that never ends. */
  const failed = (): ApiFailure | undefined => (text() === undefined && read.error()?.code !== "NOT_FOUND" ? read.error() : undefined);
  return [text, setText, failed, { changed: () => text() !== kept(), saved: () => setKept(untrack(text)) }];
}

type Sourced<T> = T & { readonly source?: string };
const strip = <T extends object>(value: Sourced<T>): T => { const { source: _source, ...rest } = unwrap(value) as Sourced<T> & Record<string, unknown>; return rest as unknown as T; };
const names = (record: Readonly<Record<string, unknown>>): { label: string; value: string }[] => Object.keys(record).map((name) => ({ label: name, value: name }));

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

/** How long answers are reused, as the form offers it. */
const CACHE_TIMES = ["15m", "1h", "6h", "1d", "7d"] as const;

interface InputRow { name: string; spec: InputSpec }
const INPUT_TYPES = ["string", "number", "integer", "boolean", "array", "object"] as const;
const toRows = (inputs: Readonly<Record<string, InputSpec>>): InputRow[] => Object.entries(inputs).map(([name, spec]) => ({ name, spec }));
const fromRows = (rows: readonly InputRow[]): Record<string, InputSpec> => Object.fromEntries(rows.filter((row) => row.name !== "").map((row) => [row.name, row.spec]));

function InputRows(props: { label: string; rows: readonly InputRow[]; onChange: (rows: InputRow[]) => void; readOnly: boolean }): JSX.Element {
  return (
    <Rows label={props.label} items={props.rows} onChange={props.onChange} add={t("inputs.add")} disabled={props.readOnly} blank={(): InputRow => ({ name: "", spec: { type: "string", description: "", required: true } })}>
      {(row, change) => (
        <div class="grid gap-3 sm:grid-cols-[10rem_8rem_minmax(0,1fr)]">
          <TextInput size="md" label={t("inputs.name")} class="t-code" value={row().name} onInput={(event) => change({ ...row(), name: event.currentTarget.value })} />
          <Select size="md" label={t("inputs.type")} options={INPUT_TYPES.map((type) => ({ label: type, value: type }))} value={row().spec.type} onValueChange={(type) => { if (type) change({ ...row(), spec: { ...row().spec, type: type as InputSpec["type"] } }); }} />
          <TextInput size="md" label={t("field.description")} value={row().spec.description} onInput={(event) => change({ ...row(), spec: { ...row().spec, description: event.currentTarget.value } })} />
          <div class="sm:col-span-3"><Switch label={t("inputs.required")} checked={row().spec.required} onCheckedChange={(required) => change({ ...row(), spec: { ...row().spec, required } })} /></div>
        </div>
      )}
    </Rows>
  );
}

export function ToolForm(props: { name: string; initial: ToolFile; isNew: boolean; readOnly: boolean; onSaved: () => void }): JSX.Element {
  const start = structuredClone(strip(props.initial));
  const [tool, setTool] = createStore<ToolFile>({ ...start, effect: effectOf(props.name, start.effect) });
  /** The least effect Brain gives this tool, whatever is written; none for most tools. */
  const floor = (): ToolFile["effect"] => effectOf(props.name, "read");
  const [inputs, setInputs] = createSignal(toRows(props.initial.inputs));
  const scripted = (): boolean => tool.runs === undefined && tool.host_command === undefined && tool.mcp === undefined;
  const [script, setScript, scriptError, scriptEdit] = useFileText(() => paths.script(props.name), "#!/bin/sh\nset -eu\n\n# The call's input arrives as JSON on standard input; print the result as JSON.\n", props.isNew || !scripted());
  /** A read tool changes nothing: what it would say of an unknown call is left out of its file. Only a read tool's answers are reused. */
  const file = (): ToolFile => ({ ...unwrap(tool), ...(tool.effect === "read" ? { idempotent: undefined, check: undefined, compensate: undefined } : { cache: undefined }), inputs: fromRows(inputs()) });
  const form = useChanged(() => JSON.stringify([tool, inputs()]));
  const write = useWrite(() => { form.saved(); scriptEdit.saved(); props.onSaved(); });
  /** Whether its answers can be reused: it reads, and runs in a sandbox of its own. */
  const reusable = (): boolean => tool.effect === "read" && tool.runs === undefined && tool.host_command === undefined;
  /** The times offered, with the one the file says when it is none of them. */
  const kept = (): string[] => [...new Set([...CACHE_TIMES, ...(start.cache ? [start.cache] : [])])];
  const save = (): void => { const text = script(); if (scripted() && text === undefined) return; void write.run([{ path: paths.tool(props.name), content: toolToml(file()) }, ...(scripted() ? [{ path: paths.script(props.name), content: text ?? "" }] : [])], `${props.isNew ? "Add" : "Change"} the tool ${props.name}`); };
  return (
    <form onSubmit={(event) => { event.preventDefault(); save(); }}>
      <Group title={t("tool.what")}>
        <Problems items={problemsOf(write, paths.tool(props.name))} />
        <Textarea size="md" label={t("field.description")} description={t("tool.description.help")} rows={4} value={tool.description} onInput={(event) => setTool("description", event.currentTarget.value)} required disabled={props.readOnly} />
        <Choice label={t("tool.effect")} value={tool.effect} onChange={(value) => setTool("effect", value)} disabled={props.readOnly} options={EFFECTS.map((effect) => ({ value: effect, label: t(`effect.${effect}`), help: t(`effect.${effect}.help`), disabled: EFFECTS.indexOf(effect) < EFFECTS.indexOf(floor()) }))} />
        <Show when={Object.hasOwn(EFFECT_FLOOR, props.name)}><p class="t-text text-ink-2">{t("tool.effect.floor", { effect: t(`effect.${floor()}`) })}</p></Show>
        <p class="t-text text-ink-2">{tool.runs === "brain" ? t("tool.runs.brain") : tool.host_command !== undefined ? t("tool.runs.host", { command: tool.host_command }) : tool.mcp ? t("tool.runs.mcp", { tool: tool.mcp.tool, url: tool.mcp.url }) : t("tool.runs.script")}</p>
        <Show when={reusable()}>
          <Select size="md" label={t("tool.cache")} description={t("tool.cache.help")} options={[{ label: t("tool.cache.off"), value: "off" }, ...kept().map((time) => ({ label: t("tool.cache.for", { time: span(durationMs(time)) }), value: time }))]} value={tool.cache ?? "off"} onValueChange={(value) => { if (value) setTool("cache", value === "off" ? undefined : value); }} disabled={props.readOnly} />
        </Show>
      </Group>
      {/* An MCP tool's inputs are the server's schema, kept in the file beside it. */}
      <Show when={tool.mcp === undefined}>
        <Group title={t("tool.inputs")} text={t("tool.inputs.text")}>
          <InputRows label={t("tool.inputs")} rows={inputs()} onChange={setInputs} readOnly={props.readOnly} />
        </Group>
      </Show>
      <Show when={tool.runs === undefined && (scripted() || tool.mcp !== undefined)}>
        <Group title={t("tool.reach")} text={t("tool.reach.text")}>
          {/* An MCP tool reaches its server and nothing else. */}
          <Show when={tool.mcp === undefined} fallback={<ListField label={t("tool.network")} description={t("tool.network.mcp")} value={tool.network} onChange={(value) => setTool("network", value)} disabled={props.readOnly} />}>
            <NetworkField label={t("tool.network")} placeholder="api.github.com" value={tool.network} onChange={(value) => setTool("network", value)} disabled={props.readOnly} />
          </Show>
          <ListField label={t("tool.secrets")} description={t("tool.secrets.help")} value={tool.secrets} onChange={(value) => setTool("secrets", value)} disabled={props.readOnly} />
        </Group>
      </Show>
      <div class="flex flex-col gap-2 border-t border-rule pt-4">
        <Show when={tool.runs !== "brain" && tool.effect !== "read"}>
          <Disclosure id="tool-unknown" summary={t("tool.unknown")}>
            <p class="max-w-[62ch] t-text text-ink-2">{t("tool.unknown.text")}</p>
            <Show when={tool.host_command === undefined}><Switch label={t("tool.idempotent")} description={t("tool.idempotent.help")} checked={tool.idempotent === true} onCheckedChange={(on) => setTool("idempotent", on || undefined)} disabled={props.readOnly} /></Show>
            <div class="grid gap-4 sm:grid-cols-2">
              <TextInput size="md" label={t("tool.check")} description={t("tool.check.help")} value={tool.check ?? ""} onInput={(event) => setTool("check", event.currentTarget.value.trim() || undefined)} disabled={props.readOnly} />
              <TextInput size="md" label={t("tool.compensate")} description={t("tool.compensate.help")} value={tool.compensate ?? ""} onInput={(event) => setTool("compensate", event.currentTarget.value.trim() || undefined)} disabled={props.readOnly} />
            </div>
          </Disclosure>
        </Show>
        <Show when={tool.runs === undefined}>
          <Disclosure id="tool-sandbox" summary={t("tool.sandbox")}>
            <p class="max-w-[62ch] t-text text-ink-2">{t("tool.sandbox.text")}</p>
            <div class="grid gap-4 sm:grid-cols-2">
              <NumberField label={t("tool.timeout")} min={1} max={3600} step={1} value={tool.timeout_seconds} onChange={(value) => setTool("timeout_seconds", value ?? 60)} disabled={props.readOnly} />
              <Show when={scripted()}><ListField label={t("tool.needs")} description={t("tool.needs.help")} value={tool.needs} onChange={(value) => setTool("needs", value)} disabled={props.readOnly} /></Show>
            </div>
          </Disclosure>
        </Show>
        <Show when={scripted()}>
          {/* A new tool is nothing without its script: it is open from the start. */}
          <Disclosure open={props.isNew} summary={t("tool.script")}>
            <p class="max-w-[62ch] t-text text-ink-2">{t("tool.script.text")}</p>
            <Show when={script() !== undefined} fallback={<Show when={scriptError()} fallback={<p class="t-meta text-ink-3">{t("common.loading")}</p>}><Failure error={scriptError()} /></Show>}>
              <CodeEditor label={t("tool.script")} value={script() ?? ""} onChange={setScript} problems={problemsOf(write, paths.script(props.name))} readOnly={props.readOnly} />
            </Show>
          </Disclosure>
        </Show>
      </div>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={save} shown={[paths.tool(props.name), paths.script(props.name)]} disabled={(scripted() && script() === undefined) || !(props.isNew || form.changed() || (scripted() && scriptEdit.changed()))} /></Show>
    </form>
  );
}

const blankStep = (agent: string): StepSpec => ({ id: "", agent, goal: "", after: [], requires: [], max_rounds: LIMIT_DEFAULTS.max_rounds, approve: false });

export function PlayForm(props: { name: string; initial: PlayFile; isNew: boolean; snapshot: Snapshot; readOnly: boolean; /** The step whose checks and rounds are shown open and brought into view. */ focus?: string | undefined; onSaved: () => void }): JSX.Element {
  const [play, setPlay] = createStore<PlayFile>(structuredClone(strip(props.initial)));
  const [inputs, setInputs] = createSignal(toRows(props.initial.inputs));
  const [trigger, setTrigger] = createSignal<"none" | "schedule" | "webhook">(props.initial.trigger?.schedule ? "schedule" : props.initial.trigger?.webhook ? "webhook" : "none");
  const [when, setWhen] = createSignal(props.initial.trigger?.schedule ?? props.initial.trigger?.webhook ?? "");
  const [paused, setPaused] = createSignal(props.initial.trigger?.paused === true);
  const agents = (): { label: string; value: string }[] => names(props.snapshot.agents);
  const [outcome, setOutcome] = createSignal<OutcomeDraft>({ acceptance: props.initial.outcome?.acceptance ?? [], constraints: props.initial.outcome?.constraints ?? [], deliverables: props.initial.outcome?.deliverables ?? [] });
  /** What done means as the file holds it: left out when nothing is written. */
  const written = (): PlayFile["outcome"] => {
    const lists = { acceptance: linesOf(outcome().acceptance), constraints: linesOf(outcome().constraints), deliverables: linesOf(outcome().deliverables) };
    return Object.values(lists).some((list) => list.length > 0) ? lists : undefined;
  };
  const file = (): PlayFile => ({ ...unwrap(play), outcome: written(), inputs: fromRows(inputs()), trigger: trigger() === "none" ? undefined : trigger() === "schedule" ? { schedule: when(), ...(paused() ? { paused: true } : {}) } : { webhook: when() } });
  const form = useChanged(() => JSON.stringify([play, inputs(), outcome(), trigger(), when(), paused()]));
  const write = useWrite(() => { form.saved(); props.onSaved(); });
  const save = (): void => void write.run([{ path: paths.play(props.name), content: playToml(file()) }], `${props.isNew ? "Add" : "Change"} the Play ${props.name}`);
  const step = (index: number, patch: Partial<StepSpec>): void => setPlay("step", index, patch);
  /** A step's id is made from its agent (`developer`, then `developer-2`) until the person names it. A step already saved keeps its id: other steps and goals refer to it. */
  const saved = new Set(props.isNew ? [] : props.initial.step.map((one) => one.id));
  const [named, setNamed] = createSignal<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = createSignal<ReadonlySet<number>>(new Set());
  const unique = (base: string, index: number): string => {
    const used = new Set(unwrap(play).step.filter((_, at) => at !== index).map((other) => other.id));
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
    return id;
  };
  const inferred = (index: number): boolean => { const id = (play.step[index] as StepSpec).id; return id === "" || (!saved.has(id) && !named().has(id)); };
  /** Gives the step the id its agent suggests, and the steps that wait for it follow the new id. */
  const infer = (index: number, agent: string | undefined): void => {
    const before = (play.step[index] as StepSpec).id;
    const id = unique(slugify(agent ?? "") || "step", index);
    setPlay("step", index, { agent, id });
    if (before !== "" && before !== id) setPlay("step", (_, at) => at !== index, "after", (list) => list.map((one) => (one === before ? id : one)));
  };
  const rename = (index: number, id: string): void => {
    const before = (play.step[index] as StepSpec).id;
    setNamed(new Set([...named(), id]));
    setPlay("step", index, { id });
    setPlay("step", (_, at) => at !== index, "after", (list) => list.map((one) => (one === before ? id : one)));
  };
  const move = (index: number, by: number): void => { const steps = [...unwrap(play).step]; const [moved] = steps.splice(index, 1); if (moved) { steps.splice(index + by, 0, moved); setPlay("step", steps); } };
  return (
    <form onSubmit={(event) => { event.preventDefault(); save(); }}>
      <Group title={t("play.what")}>
        <Problems items={problemsOf(write, paths.play(props.name))} />
        <TextInput size="md" label={t("field.title")} value={play.title} onInput={(event) => setPlay("title", event.currentTarget.value)} required maxlength={200} disabled={props.readOnly} />
        <Textarea size="md" label={t("field.description")} rows={2} value={play.description} onInput={(event) => setPlay("description", event.currentTarget.value)} disabled={props.readOnly} />
      </Group>
      <Group title={t("play.steps")} text={t("play.steps.text")}>
        <ol class="chain chain-plain">
          <For each={play.step.map((_, index) => index)}>
            {(index) => {
              const current = (): StepSpec => play.step[index] as StepSpec;
              const earlier = (): string[] => play.step.slice(0, index).map((other) => other.id).filter((id) => id !== "");
              return (
                <li class="chain-item">
                  <span class="chain-link" aria-hidden="true">{index + 1}</span>
                  <div class="min-w-0 pb-5 ps-2">
                    <div class="flex flex-wrap items-end gap-3">
                      <div class="w-48"><Select size="md" label={t("play.step.agent", { n: index + 1 })} options={agents()} value={current().agent ?? null} onValueChange={(value) => { if (inferred(index)) infer(index, value ?? undefined); else step(index, { agent: value ?? undefined }); }} disabled={props.readOnly} /></div>
                      <Show when={renaming().has(index) && !saved.has(current().id)} fallback={
                        <p class="pb-2 t-text text-ink-2" data-testid="step-id">{t("play.step.idAuto")} <code class="t-code code-ltr text-ink">{current().id}</code>
                          <Show when={!props.readOnly && !saved.has(current().id)}> <button type="button" class="link" onClick={() => setRenaming(new Set([...renaming(), index]))}>{t("play.step.rename")}</button></Show>
                        </p>
                      }>
                        <div class="w-40"><TextInput size="md" label={t("play.step.id", { n: index + 1 })} class="t-code" value={current().id} onInput={(event) => rename(index, event.currentTarget.value)} required /></div>
                      </Show>
                      <Show when={!props.readOnly}>
                        <div class="ms-auto flex">
                          <Button variant="ghost" size="md" icon="lucide-arrow-up" aria-label={t("plan.earlier")} disabled={index === 0} onClick={() => move(index, -1)} />
                          <Button variant="ghost" size="md" icon="lucide-arrow-down" aria-label={t("plan.later")} disabled={index === play.step.length - 1} onClick={() => move(index, 1)} />
                          <Button variant="ghost" size="md" icon="lucide-trash-2" aria-label={t("action.remove")} disabled={play.step.length === 1} onClick={() => setPlay("step", play.step.filter((_, at) => at !== index))} />
                        </div>
                      </Show>
                    </div>
                    <div class="mt-3"><Textarea size="md" label={t("play.step.goal")} description={index === 0 ? t("play.step.goal.help") : undefined} rows={3} value={current().goal ?? ""} onInput={(event) => step(index, { goal: event.currentTarget.value })} disabled={props.readOnly} /></div>
                    <Show when={earlier().length > 0}>
                      <div class="mt-3"><PickMany label={t("play.step.after")} options={earlier().map((id) => ({ value: id, label: id }))} value={current().after} onChange={(after) => step(index, { after })} disabled={props.readOnly} /></div>
                    </Show>
                    <div ref={(element) => { if (untrack(() => props.focus === current().id)) requestAnimationFrame(() => element.scrollIntoView({ block: "center" })); }}>
                    <Disclosure class="mt-3" open={untrack(() => props.focus === current().id)} summary={<span>{t("play.step.more")}{[current().verify?.length ? t("play.step.tag.verify") : undefined, current().review_by && t("play.step.tag.review", { agent: current().review_by ?? "" }), current().approve && t("play.step.tag.approve"), current().when && t("play.step.tag.when"), current().for_each && t("play.step.tag.forEach"), current().candidates !== undefined && t("play.step.tag.candidates")].filter(Boolean).map((tag) => ` (${tag})`).join("")}</span>}>
                      <VerifyRows value={current().verify ?? []} onChange={(verify: VerifySpec[]) => step(index, { verify: verify.length > 0 ? verify : undefined })} snapshot={props.snapshot} disabled={props.readOnly} />
                      <div class="grid gap-4 pt-1 sm:grid-cols-2">
                        <Select size="md" label={t("play.step.reviewBy")} description={t(current().verify?.length ? "play.step.reviewBy.verified.help" : "play.step.reviewBy.help")} options={[{ label: t(current().verify?.length ? "play.step.reviewBy.verified" : "play.step.reviewBy.default"), value: "" }, ...agents().filter((agent) => agent.value !== current().agent)]} value={current().review_by ?? ""} onValueChange={(value) => step(index, { review_by: value || undefined })} disabled={props.readOnly} />
                        <NumberField label={t("play.step.maxRounds")} min={1} max={10} step={1} value={current().max_rounds} onChange={(value) => step(index, { max_rounds: value ?? LIMIT_DEFAULTS.max_rounds })} disabled={props.readOnly} />
                        <NumberField label={t("play.step.sample")} description={t("play.step.sample.help")} min={0} max={100} step={5} value={current().sample} onChange={(value) => step(index, { sample: value === undefined || value >= 100 ? undefined : value })} disabled={props.readOnly || current().approve || current().candidates !== undefined || Boolean(current().judge)} />
                        <NumberField label={t("play.step.targetScore")} description={t("play.step.targetScore.help")} min={0} max={1} step={0.05} value={current().target_score} onChange={(value) => step(index, { target_score: value })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.when")} description={t("play.step.when.help")} class="t-code" value={current().when ?? ""} onInput={(event) => step(index, { when: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.forEach")} description={t("play.step.forEach.help")} class="t-code" value={current().for_each ?? ""} onInput={(event) => step(index, { for_each: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <ListField label={t("play.step.candidates")} description={t("play.step.candidates.help")} value={Array.isArray(current().candidates) ? (current().candidates as string[]) : current().candidates !== undefined ? [String(current().candidates)] : []}
                          onChange={(value) => step(index, { candidates: value.length === 0 ? undefined : value.length === 1 && /^\d+$/u.test(value[0] ?? "") ? Number(value[0]) : value })} disabled={props.readOnly} />
                        <TextInput size="md" label={t("play.step.judge")} description={t("play.step.judge.help")} value={current().judge ?? ""} onInput={(event) => step(index, { judge: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                        <div class="self-end"><Switch label={t("play.step.approve")} description={t("play.step.approve.help")} checked={current().approve} onCheckedChange={(approve) => step(index, { approve })} disabled={props.readOnly} /></div>
                      </div>
                    </Disclosure>
                    </div>
                  </div>
                </li>
              );
            }}
          </For>
        </ol>
        <Show when={!props.readOnly}><div><Button variant="ghost" size="md" iconLeft="lucide-plus" onClick={() => { const agent = agents()[0]?.value ?? ""; setPlay("step", [...play.step, { ...blankStep(agent), id: unique(slugify(agent) || "step", play.step.length), after: play.step.at(-1)?.id ? [play.step.at(-1)?.id ?? ""] : [] }]); }}>{t("play.step.add")}</Button></div></Show>
      </Group>
      <Group title={t("outcome.title")} text={t("play.outcome.text")}>
        <Disclosure open={props.initial.outcome !== undefined} summary={t("play.outcome.open")}><OutcomeFields value={outcome()} onChange={setOutcome} disabled={props.readOnly} /></Disclosure>
      </Group>
      <Group title={t("play.inputs")} text={t("play.inputs.text")}>
        <InputRows label={t("play.inputs")} rows={inputs()} onChange={setInputs} readOnly={props.readOnly} />
      </Group>
      <Group title={t("play.trigger")} text={t("play.trigger.text")}>
        <Choice label={t("play.trigger")} value={trigger()} onChange={setTrigger} disabled={props.readOnly} options={[{ value: "none", label: t("play.trigger.none"), help: t("play.trigger.none.help") }, { value: "schedule", label: t("play.trigger.schedule"), help: t("play.trigger.schedule.help") }, { value: "webhook", label: t("play.trigger.webhook"), help: t("play.trigger.webhook.help") }]} />
        <Show when={trigger() === "schedule"}>
          <ScheduleEditor timezone={props.snapshot.timezone} value={when()} onChange={setWhen} disabled={props.readOnly} />
          <Switch label={t("schedule.pause")} description={t("schedule.pause.help")} checked={paused()} onCheckedChange={setPaused} disabled={props.readOnly} />
        </Show>
        <Show when={trigger() === "webhook"}>
          <div class="max-w-sm"><TextInput size="md" class="t-code" label={t("play.trigger.event")} placeholder="github.issues.opened" value={when()} onInput={(event) => setWhen(event.currentTarget.value)} required disabled={props.readOnly} /></div>
        </Show>
      </Group>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={save} shown={[paths.play(props.name)]} disabled={!(props.isNew || form.changed())} /></Show>
    </form>
  );
}

const ref = (name: string | undefined): string | undefined => (name ? `secret:${name.replace(/^secret:/u, "")}` : undefined);
const bare = (value: string | undefined): string => (value ?? "").replace(/^secret:/u, "");
function SecretField(props: { label: string; description?: string; value: string | undefined; onChange: (value: string | undefined) => void; disabled: boolean }): JSX.Element {
  return <TextInput size="md" class="t-code" label={props.label} description={props.description ?? t("field.secret.help")} value={bare(props.value)} onChange={(event) => props.onChange(ref(event.currentTarget.value.trim()))} disabled={props.disabled} />;
}

function useBrain(snapshot: Snapshot): { brain: Brain; set: ReturnType<typeof createStore<Brain>>[1]; write: Write; save: (message: string) => void } {
  const [brain, set] = createStore<Brain>(structuredClone(brainOf(snapshot)));
  const write = useWrite();
  return { brain, set, write, save: (message) => void write.run([{ path: paths.brain, content: brainToml(unwrap(brain)) }], message) };
}

export function ProjectsForm(props: { snapshot: Snapshot; readOnly: boolean }): JSX.Element {
  const place = usePlace();
  const { brain, set, write, save } = useBrain(props.snapshot);
  const secrets = useQuery("secrets.list", () => (props.readOnly ? undefined : { workspaceId: place.id(), names: ["github"], limit: 1 }));
  const hasGithubSecret = (): boolean => (secrets.data()?.secrets ?? []).some((secret) => secret.name === "github");
  /** Typing the address fills what follows from it, until the person writes their own: the name, and the GitHub credential when this workspace has one. */
  const typed = (project: Project, repo: string): Project => {
    const inferred = project.name === "" || project.name === projectNameOf(project.repo);
    return { ...project, repo, ...(inferred ? { name: repo.trim() === "" ? "" : projectNameOf(repo) } : {}), ...(project.credential === undefined && onGithub(repo) && hasGithubSecret() ? { credential: "secret:github" } : {}) };
  };
  const blank = (): Project => ({ name: "", repo: "", branch: "main", access: "read", network: [] });
  /** Anything differs from the files: only then is there something to save. */
  const changed = (): boolean => JSON.stringify(brain.projects) !== JSON.stringify(brainOf(props.snapshot).projects);
  return (
    <form onSubmit={(event) => { event.preventDefault(); save("Change the projects"); }}>
      <Problems items={problemsOf(write, paths.brain)} />
      <Show when={brain.projects.length > 0 || changed()} fallback={
        <Empty bordered icon="lucide-folder-git-2" title={t("projects.none")} description={t("projects.none.text")} action={<Show when={!props.readOnly}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-plus" onClick={() => set("projects", [blank()])}>{t("projects.add")}</Button></Show>} />
      }>
      <Rows<Project> label={t("projects.list")} items={brain.projects} onChange={(projects) => set("projects", projects)} add={t("projects.add")} disabled={props.readOnly} blank={blank}>
        {(project, change) => (
          <div class="flex flex-col gap-4">
            <TextInput size="md" class="t-code" label={t("projects.repo")} placeholder="https://github.com/acme/shop.git" value={project().repo} onInput={(event) => change(typed(project(), event.currentTarget.value))} required disabled={props.readOnly} />
            <Switch label={t("new.repo.write")} description={t("new.repo.write.help")} checked={project().access === "write"} onCheckedChange={(on) => change({ ...project(), access: on ? "write" : "read" })} disabled={props.readOnly} />
            <Disclosure summary={<span>{t("form.more")} <span class="t-text font-normal text-ink-2">({t("projects.inferred", { name: project().name || "…", branch: project().branch, credential: project().credential ?? t("fields.none") })}<Show when={!project().network.includes("*")}>{project().network.length === 0 ? t("projects.network.closed") : t("projects.network.named", { hosts: project().network.join(", ") })}</Show>)</span> <AnyHostBadge network={project().network} /> <DataBadge level={project().data} /></span>}>
              <div class="grid gap-4 sm:grid-cols-2">
                <TextInput size="md" class="t-code" label={t("field.name")} placeholder={projectNameOf(project().repo)} value={project().name} onInput={(event) => change({ ...project(), name: event.currentTarget.value })} required disabled={props.readOnly} />
                <TextInput size="md" class="t-code" label={t("projects.branch")} value={project().branch} onInput={(event) => change({ ...project(), branch: event.currentTarget.value })} required disabled={props.readOnly} />
                <SecretField label={t("projects.credential")} description={t("projects.credential.help")} value={project().credential} onChange={(credential) => change({ ...project(), credential })} disabled={props.readOnly} />
                <TextInput size="md" class="t-code" dir="ltr" label={t("projects.setup")} description={t("projects.setup.help")} placeholder="pnpm install --frozen-lockfile" value={project().setup ?? ""} onInput={(event) => change({ ...project(), setup: event.currentTarget.value || undefined })} disabled={props.readOnly} />
                <DataSelect label={t("data.project")} description={t("data.project.help")} inherit={t("data.project.same")} value={project().data} onChange={(data) => change({ ...project(), data })} disabled={props.readOnly} />
              </div>
              <LinesField label={t("projects.verify")} description={t("projects.verify.help")} placeholder="pnpm test" rows={2} code value={project().verify ?? []} onChange={(verify) => change({ ...project(), verify: verify.length > 0 ? verify : undefined })} disabled={props.readOnly} />
              <NetworkField label={t("projects.network")} placeholder="registry.npmjs.org" value={project().network} onChange={(network) => change({ ...project(), network })} disabled={props.readOnly} />
            </Disclosure>
          </div>
        )}
      </Rows>
        <Show when={!props.readOnly && changed()}><SaveBar write={write} onSave={() => save("Change the projects")} shown={[paths.brain]} extra={<Button variant="ghost" size="md" onClick={() => { set("projects", structuredClone(brainOf(props.snapshot).projects) as Project[]); write.clear(); }}>{t("action.cancel")}</Button>} /></Show>
      </Show>
    </form>
  );
}

/** The time zone this browser is in: what a workspace's clock is most likely to be. */
const browserZone = (): string => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

/** A group of settings behind one line. */
/** An address that names the group (`?open=models`) opens it and brings it into view. */
function More(props: { id: string; summary: JSX.Element; children: JSX.Element }): JSX.Element {
  const [search] = useSearchParams<{ open?: string }>();
  const named = untrack(() => search.open === props.id);
  let place: HTMLDivElement | undefined;
  onMount(() => { if (named) requestAnimationFrame(() => place?.scrollIntoView({ block: "start" })); });
  return <div ref={place}><Disclosure id={`settings-${props.id}`} open={named} class="border-t border-rule py-3" summary={props.summary}>{props.children}</Disclosure></div>;
}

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
        <Problems items={problemsOf(write, paths.brain)} />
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
      <Show when={!props.readOnly}><SaveBar write={write} onSave={() => save("Change the settings")} shown={[paths.brain]} disabled={!form.changed()} /></Show>
    </form>
  );
}
