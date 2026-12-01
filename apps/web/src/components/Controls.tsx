import { createSignal, Show, type JSX, lazy, Suspense } from "solid-js";
import { Button, Textarea } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { Task } from "@brain/contracts";
import { OPTIMIZE_PLAY } from "@brain/contracts/strategy";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { hasEnded, keptVerified, workUnderWay } from "../lib/progress";
import { ConfirmButton } from "./bits";
import { HandOverButton } from "./HandOver";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";
import { directingRole } from "../lib/model";

/** Saving a goal as a case, whose code comes when it is asked for. */
const KeepCase = lazy(async () => ({ default: (await import("./KeepCase")).KeepCase }));

/** The longest direction the Governor takes. */
const MOST = 4000;

/** Saying what to change of a goal that is under way: the words, what is kept, and what happens to the work that runs. */
function SteerDialog(props: { task: Task; open: boolean; onClose: () => void }): JSX.Element {
  const place = usePlace();
  const [text, setText] = createSignal("");
  const send = useAction(async () => {
    await command("task.steer", { workspaceId: place.id(), taskId: props.task.id, instruction: text().trim() });
    setText("");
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
        <form class="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void send.run(); }}>
          <Dialog.Header><Dialog.Title>{t("steer.title")}</Dialog.Title><Dialog.Description>{t("steer.help")}</Dialog.Description></Dialog.Header>
          <Textarea size="md" label={t("steer.label")} placeholder={t("steer.placeholder")} rows={4} maxlength={MOST} value={text()} onInput={(event) => setText(event.currentTarget.value)} autofocus />
          <ul class="flex flex-col gap-2 rounded-card bg-paper px-4 py-3 t-text text-ink-2" data-testid="steer-preview">
            <li class="flex gap-2"><Icon name="lucide-badge-check" class={`mt-0.5 size-4 shrink-0 ${kept() > 0 ? "text-ok" : "text-ink-3"}`} /><span>{kept() > 0 ? tn(planned() ? "steer.kept.planned" : "steer.kept", kept()) : t("steer.kept.none")}</span></li>
            <li class="flex gap-2"><Icon name="lucide-milestone" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span>{happens()}</span></li>
            <Show when={planned() && !props.task.paused}><li class="flex gap-2"><Icon name="lucide-lock" class="mt-0.5 size-4 shrink-0 text-ink-3" /><span>{t("steer.effects")}</span></li></Show>
          </ul>
          <Failure error={send.error()} />
          <div class="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="md" onClick={props.onClose}>{t("action.cancel")}</Button>
            <Button type="submit" variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline() || text().trim() === ""}>{t("steer.send")}</Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** What a person does to a goal as a whole: steer it, pause or resume it, stop it, or try it again once it ended badly. Its evidence is a view, behind its tab. */
export function Controls(props: { task: Task }): JSX.Element {
  const place = usePlace();
  const [steering, setSteering] = createSignal(false);
  const [keeping, setKeeping] = createSignal(false);
  /** Whether the person may direct it; anyone who may stop work may pause or stop it. */
  const directs = (): boolean => place.can(directingRole(props.task));
  /** A task of an evaluation is changed by nobody: it can only be stopped. */
  const real = (): boolean => props.task.evaluation === undefined;
  const open = (): boolean => !hasEnded(props.task);
  /** An ended goal is what a case is drawn from; only an admin saves one. */
  const keepable = (): boolean => real() && !open() && place.can("admin") && !ownFiles();
  /** A goal that changes the workspace's own files (set-up, tuning, healing, learning) is nothing to replay as an evaluation. */
  const ownFiles = (): boolean => props.task.play === "set-up" || props.task.play === OPTIMIZE_PLAY || props.task.heals !== undefined || props.task.learns !== undefined;
  const paused = (): boolean => props.task.steer.paused;
  const pause = useAction(async (value: boolean) => { await command("task.steer", { workspaceId: place.id(), taskId: props.task.id, paused: value }); done(t(value ? "toast.paused" : "toast.resumed")); });
  const stop = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.stopped")); });
  const retry = useAction(async () => { await command("task.retry", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.retried")); });
  const retriable = (): boolean => real() && (props.task.state === "failed" || (props.task.state === "stopped" && !props.task.supersededBy));
  /** Stopping a goal Brain archived closes it for good, so what it holds can be forgotten. */
  const close = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.closed")); });
  /** Whether any button is there: a goal that ended well, or one read by a viewer, has none. */
  const any = (): boolean => place.can("member") && (open() || retriable() || keepable() || (real() && props.task.proof?.archived === true));
  return (
    <Show when={any()}>
    <div class="flex flex-col gap-2">
      <div class="flex flex-wrap items-center gap-2" role="group" aria-label={t("control.label")} data-testid="controls">
        <Show when={place.can("member") && open() && real()}>
          <Show when={directs()}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-navigation" disabled={offline()} onClick={() => setSteering(true)}>{t("control.steer")}</Button></Show>
          <Button variant="outline" size="md" iconLeft={paused() ? "lucide-play" : "lucide-pause"} loading={pause.busy()} disabled={offline()} onClick={() => void pause.run(!paused())}>{t(paused() ? "control.resume" : "control.pause")}</Button>
        </Show>
        <Show when={directs() && retriable()}><Button variant="solid" theme="blue" size="md" iconLeft="lucide-rotate-cw" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("task.retry")}</Button></Show>
        <Show when={directs() && real()}><HandOverButton task={props.task} /></Show>
        <Show when={keepable()}><Button variant="outline" size="md" iconLeft="lucide-flask-conical" disabled={offline()} onClick={() => setKeeping(true)}>{t("eval.keep")}</Button></Show>
        <Show when={place.can("member") && open()}><span class="sm:ms-auto"><ConfirmButton label={t("control.stop")} confirm={t("control.stop.confirm")} busy={stop.busy()} onConfirm={() => void stop.run()} icon="lucide-square" /></span></Show>
        <Show when={place.can("member") && real() && props.task.proof?.archived}><span class="sm:ms-auto"><ConfirmButton label={t("control.close")} confirm={t("control.close.confirm")} busy={close.busy()} onConfirm={() => void close.run()} icon="lucide-archive-x" /></span></Show>
      </div>
      <Failure error={pause.error() ?? stop.error() ?? retry.error() ?? close.error()} />
      <Show when={steering()}><SteerDialog task={props.task} open={steering()} onClose={() => setSteering(false)} /></Show>
      <Show when={keeping()}><Suspense><KeepCase task={props.task} onClose={() => setKeeping(false)} /></Suspense></Show>
    </div>
    </Show>
  );
}
