import { createSignal, For, Show, type JSX } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { Task } from "@brain/contracts";
import { command, query, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { t } from "../i18n";
import { titleOf, translated } from "../lib/format";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/** Handing a task to another agent, and taking a goal's state elsewhere (docs/model.md, "Handing work to another agent"). */

/** The agents a task may go to, each with what it does, and the ones that lack what the task needs said so and left out of the choice. */
function Choose(props: { task: Task; onClose: () => void }): JSX.Element {
  const place = useQuery("workspace.get", () => ({ workspaceId: props.task.workspaceId }));
  const [agent, setAgent] = createSignal<string>();
  const send = useAction(async () => {
    const to = agent();
    if (!to) return;
    await command("task.edit", { workspaceId: props.task.workspaceId, taskId: props.task.id, changes: [{ op: "change", id: props.task.id, agent: to }] });
    done(t("toast.handed", { agent: to }));
    props.onClose();
  });
  const options = () => [...(props.task.handover?.agents ?? [])].sort((a, b) => a.lacks.length - b.lacks.length || a.name.localeCompare(b.name));
  const about = (name: string): string => { const found = place.data()?.snapshot.agents[name]; return found ? (translated(found.translations, found.description) ?? found.description) : ""; };
  const lacking = (lacks: readonly string[]): string => lacks.map((need) => (need === "files.write" ? t("handover.writes") : need)).join(", ");
  return (
    <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void send.run(); }}>
      <Dialog.Header>
        <Dialog.Title>{t("handover.title")}</Dialog.Title>
        <Dialog.Description>{t("handover.help", { title: titleOf(props.task), agent: props.task.agent ?? "" })}</Dialog.Description>
      </Dialog.Header>
      <fieldset class="flex max-h-[50vh] flex-col gap-2 overflow-auto" data-testid="handover-agents">
        <legend class="sr-only">{t("handover.agent")}</legend>
        <For each={options()}>
          {(option) => (
            <label class={`flex gap-3 rounded-card border px-3 py-2 ${option.lacks.length > 0 ? "border-dashed border-rule" : agent() === option.name ? "border-accent bg-accent-soft" : "cursor-pointer border-rule-2 hover:bg-wash"}`}>
              <input type="radio" name="agent" class="mt-1 accent-(--accent)" value={option.name} disabled={option.lacks.length > 0} checked={agent() === option.name} onChange={() => setAgent(option.name)} />
              <span class="min-w-0">
                <span class="block t-text font-semibold text-ink"><bdi>{option.name}</bdi></span>
                <Show when={about(option.name)}><span class="block t-meta text-ink-2" dir="auto">{about(option.name)}</span></Show>
                <Show when={option.lacks.length > 0}><span class="mt-0.5 flex gap-1.5 t-meta text-ink-3"><Icon name="lucide-circle-slash-2" class="mt-0.5 size-3.5 shrink-0" /><span>{t("handover.lacks", { needs: lacking(option.lacks) })}</span></span></Show>
              </span>
            </label>
          )}
        </For>
      </fieldset>
      <Failure error={send.error()} />
      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
        <Button type="submit" variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline() || agent() === undefined}>{t("handover.send")}</Button>
      </div>
    </form>
  );
}

/** The button that hands a task over, where it may be: for a member, a task one agent does that has started and is not done. */
export function HandOverButton(props: { task: Task }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <Show when={props.task.handover?.agents.length}>
      <Button variant="outline" size="md" iconLeft="lucide-user-round-cog" disabled={offline()} onClick={() => setOpen(true)}>{t("handover.open")}</Button>
      <Show when={open()}>
        <Dialog.Root open={open()} onOpenChange={setOpen}>
          <Dialog.Content size="lg"><Choose task={props.task} onClose={() => setOpen(false)} /></Dialog.Content>
        </Dialog.Root>
      </Show>
    </Show>
  );
}

/** Hands a text to the browser as a file. */
function save(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** A goal's whole state as a file: another agent, or a new goal in another Brain, can go on from it. */
export function DownloadHandoff(props: { task: Task }): JSX.Element {
  const download = useAction(async () => {
    const record = await query("task.get", { workspaceId: props.task.workspaceId, taskId: props.task.id, view: "full" });
    if (record.handoff === null) return;
    const slug = props.task.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60);
    save(`handoff-${slug || "goal"}.md`, record.handoff);
  });
  return (
    <section class="rounded-card border border-rule bg-sheet px-4 py-3" aria-label={t("handoff.title")} data-testid="goal-handoff">
      <h2 class="mb-1 t-text font-semibold text-ink-2">{t("handoff.title")}</h2>
      <p class="mb-2 t-meta text-ink-3">{t("handoff.help")}</p>
      <Button variant="outline" size="sm" iconLeft="lucide-file-down" loading={download.busy()} disabled={offline()} onClick={() => void download.run()}>{t("handoff.download")}</Button>
      <Failure error={download.error()} class="mt-2" />
    </section>
  );
}
