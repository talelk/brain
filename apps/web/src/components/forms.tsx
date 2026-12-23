import { lazy, createEffect, createSignal, on, Show, untrack, type Accessor, type JSX, Suspense } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { Button, Switch, TextInput } from "@talelk/newui-atoms";
import { Select, toast } from "@talelk/newui-molecules";
import type { InputSpec, Problem, Snapshot } from "@brain/contracts";
import { type ApiFailure, command, useAction, useQuery, type Action } from "../data/api";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { brainOf, brainToml, paths, type Brain } from "../lib/files";
import { CodeEditor } from "./CodeEditor";
import { Rows } from "./fields";
import { Failure } from "./ui/states";
import { offline } from "../data/live";

const FileMarkdown = lazy(() => import("./FileMarkdown"));

/** What the forms of Knowledge and Settings share. Each starts from the active snapshot, and saving writes whole files through `file.write`. */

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
export function useChanged(held: Accessor<string>): { readonly changed: Accessor<boolean>; readonly saved: () => void } {
  const [kept, setKept] = createSignal(untrack(held));
  return { changed: () => held() !== kept(), saved: () => setKept(untrack(held)) };
}

/** The problems of a refused save that are not about `shown`, each with the file it names. */
const elsewhere = (problems: readonly Problem[], shown: readonly string[]): Problem[] => problems.filter((problem) => !shown.includes(problem.path));
export const problemsOf = (write: Write, path: string): Problem[] => (write.error()?.problems ?? []).filter((problem) => problem.path === path);

/** The first field in sight that needs a value and has none; one in a closed section is left to the refusal, which names it. */
const missing = (form: HTMLFormElement | null): HTMLInputElement | undefined =>
  ([...(form?.elements ?? [])] as HTMLInputElement[]).find((field) => field.validity?.valueMissing && field.checkVisibility());

/** Save, and what a refusal says beside it. A field left empty is said by the browser, at the field and in its language, and nothing is sent. */
export function SaveBar(props: { write: Write; onSave: () => void; shown?: readonly string[]; disabled?: boolean; label?: string; /** Beside Save, such as Cancel. */ extra?: JSX.Element }): JSX.Element {
  return (
    <div class="mt-6 flex flex-col gap-3 border-t border-rule pt-5">
      <Failure error={props.write.error()} problems={elsewhere(props.write.error()?.problems ?? [], props.shown ?? [])} />
      <div class="flex flex-wrap gap-2"><Button variant="solid" theme="blue" size="md" loading={props.write.busy()} disabled={offline() || props.disabled} onClick={(event) => { const field = missing(event.currentTarget.form); if (field) field.reportValidity(); else props.onSave(); }}>{props.label ?? t("action.save")}</Button>{props.extra}</div>
    </div>
  );
}

export const Group = (props: { title: string; text?: string; children: JSX.Element }): JSX.Element => (
  <section class="border-t border-rule py-6 first:border-t-0 first:pt-0">
    <h3 class="t-head text-ink">{props.title}</h3>
    <Show when={props.text}><p class="mt-1 max-w-[62ch] t-text text-ink-2">{props.text}</p></Show>
    <div class="mt-4 flex flex-col gap-4">{props.children}</div>
  </section>
);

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
export function useFileText(path: Accessor<string>, fallback: string, skip: boolean): [Accessor<string | undefined>, (text: string) => void, Accessor<ApiFailure | undefined>, { readonly changed: Accessor<boolean>; readonly saved: () => void }] {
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
export const strip = <T extends object>(value: Sourced<T>): T => { const { source: _source, ...rest } = unwrap(value) as Sourced<T> & Record<string, unknown>; return rest as unknown as T; };
export const names = (record: Readonly<Record<string, unknown>>): { label: string; value: string }[] => Object.keys(record).map((name) => ({ label: name, value: name }));

interface InputRow { name: string; spec: InputSpec }
const INPUT_TYPES = ["string", "number", "integer", "boolean", "array", "object"] as const;
export const toRows = (inputs: Readonly<Record<string, InputSpec>>): InputRow[] => Object.entries(inputs).map(([name, spec]) => ({ name, spec }));
export const fromRows = (rows: readonly InputRow[]): Record<string, InputSpec> => Object.fromEntries(rows.filter((row) => row.name !== "").map((row) => [row.name, row.spec]));

export function InputRows(props: { label: string; rows: readonly InputRow[]; onChange: (rows: InputRow[]) => void; readOnly: boolean }): JSX.Element {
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

const ref = (name: string | undefined): string | undefined => (name ? `secret:${name.replace(/^secret:/u, "")}` : undefined);
const bare = (value: string | undefined): string => (value ?? "").replace(/^secret:/u, "");
export function SecretField(props: { label: string; description?: string; value: string | undefined; onChange: (value: string | undefined) => void; disabled: boolean }): JSX.Element {
  return <TextInput size="md" class="t-code" label={props.label} description={props.description ?? t("field.secret.help")} value={bare(props.value)} onChange={(event) => props.onChange(ref(event.currentTarget.value.trim()))} disabled={props.disabled} />;
}

export function useBrain(snapshot: Snapshot): { brain: Brain; set: ReturnType<typeof createStore<Brain>>[1]; write: Write; save: (message: string) => void } {
  const [brain, set] = createStore<Brain>(structuredClone(brainOf(snapshot)));
  const write = useWrite();
  return { brain, set, write, save: (message) => void write.run([{ path: paths.brain, content: brainToml(unwrap(brain)) }], message) };
}
