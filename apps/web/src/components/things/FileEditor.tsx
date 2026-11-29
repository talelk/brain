import { createSignal, Show, type JSX } from "solid-js";
import { TabButtons } from "@talelk/newui-molecules";
import type { FileEntry } from "@brain/contracts";
import { useQuery } from "../../data/api";
import { usePlace } from "../../data/session";
import { t } from "../../i18n";
import { CodeEditor } from "../CodeEditor";
import { problemsOf, SaveBar, useWrite } from "../forms";
import { Failure } from "../ui/states";

/** Every file of one thing, as text: the raw editor, the level under the form. */
export function FileEditor(props: { files: readonly FileEntry[]; readOnly: boolean }): JSX.Element {
  const place = usePlace();
  const [path, setPath] = createSignal(props.files[0]?.path ?? "");
  const [drafts, setDrafts] = createSignal<Readonly<Record<string, string>>>({});
  const file = useQuery("file.read", () => (path() ? { workspaceId: place.id(), path: path() } : undefined));
  const write = useWrite(() => setDrafts({}));
  const text = (): string | undefined => drafts()[path()] ?? file.data()?.content;
  const changed = (): { path: string; content: string }[] => Object.entries(drafts()).map(([at, content]) => ({ path: at, content }));
  return (
    <div>
      <Show when={props.files.length > 1}>
        <TabButtons class="mb-3" label={t("workspace.files")} wrap value={path()} onValueChange={setPath} options={props.files.map((entry) => ({ value: entry.path, label: `${entry.path.split("/").at(-1)}${drafts()[entry.path] !== undefined ? " *" : ""}` }))} />
      </Show>
      <Show when={text() !== undefined} fallback={<Failure error={file.error()} />}>
        <CodeEditor label={path()} value={text() ?? ""} onChange={(value) => setDrafts({ ...drafts(), [path()]: value })} problems={problemsOf(write, path())} readOnly={props.readOnly} rows={16} />
      </Show>
      <Show when={!props.readOnly}><SaveBar write={write} onSave={() => void write.run(changed(), `Change ${changed().map((entry) => entry.path).join(", ")}`)} shown={[path()]} disabled={changed().length === 0} /></Show>
    </div>
  );
}

/** The same thing as a form, or as its files. */
export function ModeSwitch(props: { raw: boolean; onChange: (raw: boolean) => void; class?: string }): JSX.Element {
  return <TabButtons class={props.class} label={t("workspace.mode")} value={props.raw ? "file" : "form"} onValueChange={(value) => props.onChange(value === "file")} options={[{ value: "form", label: t("workspace.mode.form") }, { value: "file", label: t("workspace.mode.file") }]} />;
}
