import { createSignal, Show, type JSX } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { Switch, Textarea, TextInput } from "@talelk/newui-atoms";
import { Select } from "@talelk/newui-molecules";
import type { ToolFile } from "@brain/contracts";
import { EFFECT_FLOOR, EFFECTS, effectOf } from "@brain/contracts/effects";
import { durationMs } from "@brain/contracts/limits";
import { span } from "../../lib/amounts";
import { t } from "../../i18n";
import { paths, toolToml } from "../../lib/files";
import { CodeEditor } from "../CodeEditor";
import { Choice, ListField, NumberField } from "../fields";
import { Failure } from "../ui/states";
import { NetworkField } from "../Trust";
import { Disclosure } from "../ui/Disclosure";
import { Group, InputRows, Problems, SaveBar, fromRows, problemsOf, strip, toRows, useChanged, useFileText, useWrite } from "../forms";

/** How long answers are reused, as the form offers it. */
const CACHE_TIMES = ["15m", "1h", "6h", "1d", "7d"] as const;

/** What a tool is, needs and answers: its `tool.toml` and the script it runs. */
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
