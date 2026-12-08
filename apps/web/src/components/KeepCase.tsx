import { createEffect, createSignal, Show, type JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button, Checkbox, Textarea, TextInput } from "@talelk/newui-atoms";
import { Dialog, Select } from "@talelk/newui-molecules";
import type { Task } from "@brain/contracts";
import { CASE_KINDS, evaluationDraftPath } from "@brain/contracts/evaluation";
import { command, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { usePlace, useSession } from "../data/session";
import { t } from "../i18n";
import { paths } from "../lib/files";
import { isSlug, slugify } from "../lib/model";
import { caseField, reviewed, withCaseField, type CaseField } from "../lib/casedraft";
import { Disclosure } from "./ui/Disclosure";
import { Failure, Loading } from "./ui/states";
import { done } from "./ui/toast";

/**
 * Keeping an ended task as an evaluation case (docs/model.md, "Evaluation cases"): Brain's draft of it, the few lines a person decides, the
 * whole text for who wants it, and saving it as a memory entry they have reviewed.
 */
export function KeepCase(props: { task: Task; onClose: () => void }): JSX.Element {
  const place = usePlace();
  const session = useSession();
  const navigate = useNavigate();
  const draft = useQuery("file.read", () => ({ workspaceId: place.id(), path: evaluationDraftPath(props.task.id) }));
  // The draft is read once: what the person writes is theirs, whatever Brain would draft a moment later.
  const [text, setText] = createSignal<string>();
  createEffect(() => { const content = draft.data()?.content; if (content !== undefined && text() === undefined) setText(content); });
  const [typed, setTyped] = createSignal<string>();
  const [read, setRead] = createSignal(false);
  /** The task's first words, cut between two of them. */
  const named = (): string => { const slug = slugify(props.task.title); return slug.length <= 50 ? slug : slug.slice(0, 51).replace(/-[^-]*$/u, ""); };
  const name = (): string => typed() ?? `eval-${named() || "case"}`;
  const there = useQuery("workspace.files", () => (isSlug(name()) ? { workspaceId: place.id(), prefix: paths.memory(name()), limit: 5 } : undefined));
  const taken = (): boolean => there.data()?.files.some((file) => file.path === paths.memory(name())) === true;
  const problem = (): string | undefined => (!isSlug(name()) ? t("workspace.new.name.slug") : taken() ? t("workspace.new.exists", { name: name() }) : undefined);
  const field = (which: CaseField): string | undefined => caseField(text() ?? "", which);
  const set = (which: CaseField, value: string): void => void setText(withCaseField(text() ?? "", which, value));
  const save = useAction(async () => {
    const entry = name();
    await command("file.write", { workspaceId: place.id(), files: [{ path: paths.memory(entry), content: reviewed(text() ?? "", session.user().email, new Date().toISOString()) }], message: `Keep an evaluation case: ${entry}` });
    done(t("eval.keep.saved"));
    props.onClose();
    navigate(place.to(`/knowledge/memory/${entry}`));
  });
  /** A field of the case, shown only while the text still holds it in the form Brain wrote. */
  const Held = (held: { which: CaseField; children: (value: () => string) => JSX.Element }): JSX.Element => (
    <Show when={field(held.which) !== undefined}>{held.children(() => field(held.which) ?? "")}</Show>
  );
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <Dialog.Content size="lg">
        <form class="flex max-h-[80dvh] flex-col gap-4 overflow-y-auto p-0.5" onSubmit={(event) => { event.preventDefault(); void save.run(); }} data-testid="keep-case">
          <Dialog.Header><Dialog.Title>{t("eval.keep.title")}</Dialog.Title><Dialog.Description>{t("eval.keep.help")}</Dialog.Description></Dialog.Header>
          <Show when={text() !== undefined} fallback={<Show when={draft.error()} fallback={<Loading />}><Failure error={draft.error()} /></Show>}>
            <TextInput size="md" class="t-code" dir="ltr" label={t("eval.keep.name")} value={name()} error={problem()} onInput={(event) => setTyped(event.currentTarget.value)} />
            <Held which="kind">{(value) => <Select size="md" label={t("eval.keep.kind")} options={CASE_KINDS.map((kind) => ({ value: kind, label: t(`eval.kind.${kind}`) }))} value={value()} onValueChange={(next) => { if (next) set("kind", next); }} />}</Held>
            <Held which="description">{(value) => <TextInput size="md" dir="auto" label={t("eval.keep.description")} value={value()} onInput={(event) => set("description", event.currentTarget.value)} />}</Held>
            <Held which="acceptance">{(value) => <Textarea size="md" dir="auto" label={t("eval.keep.acceptance")} description={t("eval.keep.acceptance.help")} rows={3} value={value()} onChange={(event) => set("acceptance", event.currentTarget.value)} />}</Held>
            <div class="grid gap-4 sm:grid-cols-2">
              <Held which="max_tokens">{(value) => <TextInput size="md" type="number" min="0" step="1000" inputmode="numeric" label={t("eval.keep.tokens")} description={t("eval.keep.none")} value={value()} onChange={(event) => set("max_tokens", event.currentTarget.value)} />}</Held>
              <Held which="max_usd">{(value) => <TextInput size="md" type="number" min="0" step="0.01" inputmode="decimal" label={t("eval.keep.cost")} description={t("eval.keep.none")} value={value()} onChange={(event) => set("max_usd", event.currentTarget.value)} />}</Held>
            </div>
            <Disclosure summary={t("eval.keep.whole")}>
              <Textarea size="md" class="t-code code-ltr" dir="ltr" label={t("eval.keep.text")} rows={16} spellcheck={false} value={text() ?? ""} onInput={(event) => setText(event.currentTarget.value)} />
            </Disclosure>
          </Show>
          <Show when={save.error()}>{(error) => <Failure error={error()} refused={t("eval.keep.refused")} problems={error().problems.map((one) => ({ ...one, path: "" }))} />}</Show>
          {/* What saving asks, and the way to it, stay in sight while a long form scrolls above them. */}
          <div class="sticky -bottom-0.5 z-10 -mx-0.5 flex flex-col gap-3 border-t border-rule bg-sheet px-0.5 pb-1 pt-3">
            <Checkbox size="md" label={t("eval.keep.reviewed")} checked={read()} onCheckedChange={setRead} />
            <div class="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
              <Button type="submit" variant="solid" theme="blue" size="md" loading={save.busy()} disabled={offline() || text() === undefined || !read() || problem() !== undefined}>{t("eval.keep.save")}</Button>
            </div>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
