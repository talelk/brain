import { createEffect, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { Button, Textarea } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { Task } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { keptVerified, workUnderWay } from "../lib/progress";
import { createAttachments, SteerAttachments, wire } from "./Attach";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/** The longest direction the Governor takes. */
const MOST = 4000;

/** Saying what to change of a goal that is under way: the words, what is kept, and what happens to the work that runs. */
export function SteerDialog(props: { task: Task; open: boolean; onClose: () => void }): JSX.Element {
  const place = usePlace();
  const [text, setText] = createSignal("");
  /** Documents that come with the direction, or are the direction when no words are given. */
  const attach = createAttachments();
  const [form, setForm] = createSignal<HTMLFormElement>();
  createEffect(() => { const element = form(); if (element) onCleanup(wire(element, attach, () => true)); });
  const send = useAction(async () => {
    const documents = await attach.request();
    await command("task.steer", { workspaceId: place.id(), taskId: props.task.id, ...(text().trim() === "" ? {} : { instruction: text().trim() }), ...(documents ? { documents } : {}) });
    setText("");
    attach.clear();
    done(t("toast.directed"));
    props.onClose();
  });
  const kept = (): number => keptVerified(props.task);
  const running = (): number => workUnderWay(props.task).length;
  /** A goal with tasks has its plan changed; one that is one agent's work is told. */
  const planned = (): boolean => props.task.subtasks.length > 0;
  const happens = (): string => (props.task.paused ? t("steer.paused") : planned() ? t("steer.plan") : running() > 0 ? tn("steer.running", running()) : t("steer.next"));
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <Dialog.Content size="lg">
        <form class="flex flex-col gap-4" classList={{ "drop-active": attach.dragging() }} data-testid="steer-form" ref={setForm} onSubmit={(event) => { event.preventDefault(); void send.run(); }}>
          <Dialog.Header><Dialog.Title>{t("steer.title")}</Dialog.Title><Dialog.Description>{t("steer.help")}</Dialog.Description></Dialog.Header>
          <Textarea size="md" label={t("steer.label")} placeholder={t("steer.placeholder")} rows={4} maxlength={MOST} value={text()} onInput={(event) => setText(event.currentTarget.value)} autofocus />
          <SteerAttachments attach={attach} busy={send.busy()} onUseAsText={(pasted: string) => {
            const joined = text().trim() === "" ? pasted : `${text().trimEnd()}\n\n${pasted}`;
            // What does not fit is not cut: the text stays a document.
            if (joined.length > MOST) return false;
            setText(joined);
            return true;
          }} />
          <ul class="flex flex-col gap-2 rounded-card bg-paper px-4 py-3 t-text text-ink-2" data-testid="steer-preview">
            <li class="flex gap-2"><Icon name="lucide-badge-check" class={`mt-0.5 size-4 shrink-0 ${kept() > 0 ? "text-ok" : "text-ink-3"}`} /><span>{kept() > 0 ? tn(planned() ? "steer.kept.planned" : "steer.kept", kept()) : t("steer.kept.none")}</span></li>
            <li class="flex gap-2"><Icon name="lucide-milestone" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span>{happens()}</span></li>
            <Show when={planned() && !props.task.paused}><li class="flex gap-2"><Icon name="lucide-lock" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span>{t("steer.effects")}</span></li></Show>
          </ul>
          <Failure error={send.error()} />
          <div class="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
            <Button type="submit" variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline() || (text().trim() === "" && attach.items().length === 0) || attach.stops() !== undefined}>{t("steer.send")}</Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
