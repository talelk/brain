import { createEffect, createSignal, Match, on, Show, Switch, untrack, type JSX } from "solid-js";
import { TextInput } from "@talelk/newui-atoms";
import { Select } from "@talelk/newui-molecules";
import type { JsonValue, SnapshotManifest, VerifySpec } from "@brain/contracts";
import { t } from "../i18n";
import { Rows } from "./fields";

/** A step's `verify`, one row for each thing Brain proves of its work: a file kept, a command run, or a `read` tool asked. */
type Kind = "file" | "command" | "tool";
const kindOf = (entry: VerifySpec): Kind => (entry.command !== undefined ? "command" : entry.tool !== undefined ? "tool" : "file");
const blank: Record<Kind, VerifySpec> = { file: { file: "" }, command: { command: "" }, tool: { tool: "" } };

/** A tool's input, typed as a JSON object; what does not read as one is said and not kept. */
function Input(props: { value: VerifySpec["with"]; onChange: (value: VerifySpec["with"]) => void; disabled: boolean }): JSX.Element {
  const [text, setText] = createSignal(untrack(() => (props.value ? JSON.stringify(props.value) : "")));
  const [wrong, setWrong] = createSignal(false);
  /** Rows are kept by position: when another row's input moves into this one, what is shown follows it. */
  createEffect(on(() => JSON.stringify(props.value ?? null), (now) => {
    let typed: string | undefined;
    try { typed = JSON.stringify(text().trim() === "" ? null : JSON.parse(text())); } catch { typed = undefined; }
    if (typed === now) return;
    setText(props.value ? JSON.stringify(props.value) : "");
    setWrong(false);
  }, { defer: true }));
  const type = (typed: string): void => {
    setText(typed);
    if (typed.trim() === "") { setWrong(false); return props.onChange(undefined); }
    try {
      const value = JSON.parse(typed) as JsonValue;
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
      setWrong(false);
      props.onChange(value as NonNullable<VerifySpec["with"]>);
    } catch { setWrong(true); }
  };
  return (
    <div class="sm:col-span-2">
      <TextInput size="md" class="t-code" dir="ltr" label={t("verify.with")} description={t("verify.with.help")} placeholder='{"url": "https://shop.example/health"}' value={text()} onInput={(event) => type(event.currentTarget.value)} disabled={props.disabled} />
      <Show when={wrong()}><p class="mt-1 t-text text-bad" role="alert">{t("verify.with.wrong")}</p></Show>
    </div>
  );
}

export function VerifyRows(props: { value: readonly VerifySpec[]; onChange: (value: VerifySpec[]) => void; snapshot: SnapshotManifest; disabled: boolean }): JSX.Element {
  const projects = (): { label: string; value: string }[] => [{ label: t("verify.project.all"), value: "" }, ...props.snapshot.projects.map((project) => ({ label: project.name, value: project.name }))];
  /** Only a tool that reads, and that a runner runs, can verify. */
  const tools = (): { label: string; value: string }[] => Object.entries(props.snapshot.tools).filter(([, tool]) => tool.effect === "read" && tool.runs !== "brain").map(([name]) => ({ label: name, value: name }));
  return (
    <div class="mb-4">
      <p class="mb-2 t-meta text-ink-3">{t("verify.help")}</p>
      <Rows<VerifySpec> label={t("verify.title")} items={props.value} onChange={props.onChange} add={t("verify.add")} disabled={props.disabled} blank={() => ({ ...blank.command })}>
        {(entry, change) => (
          <div class="grid gap-3 sm:grid-cols-2">
            <Select size="md" label={t("verify.kind")} options={(["command", "file", "tool"] as const).map((kind) => ({ label: t(`verify.kind.${kind}`), value: kind }))} value={kindOf(entry())} onValueChange={(kind) => { if (kind && kind !== kindOf(entry())) change({ ...blank[kind as Kind] }); }} disabled={props.disabled} />
            <Switch>
              <Match when={kindOf(entry()) === "file"}>
                <TextInput size="md" class="t-code" dir="ltr" label={t("verify.file")} placeholder="report.md" value={entry().file ?? ""} onInput={(event) => change({ file: event.currentTarget.value })} required disabled={props.disabled} />
              </Match>
              <Match when={kindOf(entry()) === "command"}>
                <Select size="md" label={t("verify.project")} options={projects()} value={entry().project ?? ""} onValueChange={(project) => change({ command: entry().command ?? "", ...(project ? { project } : {}) })} disabled={props.disabled} />
                <div class="sm:col-span-2"><TextInput size="md" class="t-code" dir="ltr" label={t("verify.command")} description={t("verify.command.help")} placeholder="pnpm test" value={entry().command ?? ""} onInput={(event) => change({ ...entry(), command: event.currentTarget.value })} required disabled={props.disabled} /></div>
              </Match>
              <Match when={kindOf(entry()) === "tool"}>
                <Select size="md" label={t("verify.tool")} options={tools()} value={entry().tool || null} onValueChange={(tool) => change({ ...entry(), tool: tool ?? "" })} disabled={props.disabled} />
                <Input value={entry().with} onChange={(input) => change({ ...entry(), with: input })} disabled={props.disabled} />
                <div class="sm:col-span-2"><TextInput size="md" class="t-code" dir="ltr" label={t("verify.expect")} description={t("verify.expect.help")} placeholder="result.status == 200" value={entry().expect ?? ""} onInput={(event) => change({ ...entry(), expect: event.currentTarget.value || undefined })} disabled={props.disabled} /></div>
              </Match>
            </Switch>
          </div>
        )}
      </Rows>
    </div>
  );
}
