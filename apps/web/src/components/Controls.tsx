import { createSignal, Show, type JSX, lazy, Suspense } from "solid-js";
import { Button } from "@talelk/newui-atoms";
import type { Task } from "@brain/contracts";
import { OPTIMIZE_PLAY } from "@brain/contracts/strategy";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { hasEnded } from "../lib/progress";
import { ConfirmButton } from "./bits";
import { HandOverButton } from "./HandOver";
import { Failure } from "./ui/states";
import { done } from "./ui/toast";
import { directingRole } from "../lib/model";

/** Saving a goal as a case, whose code comes when it is asked for. */
const KeepCase = lazy(async () => ({ default: (await import("./KeepCase")).KeepCase }));

/** Saying what to change of a goal that is under way is a chunk of its own, read when the dialog is first opened (with the part that attaches documents). */
const SteerDialog = lazy(async () => ({ default: (await import("./SteerDialog")).SteerDialog }));

/** What a person does to a goal as a whole: steer it, pause or resume it, stop it, or try it again once it ended badly. Its evidence is a view, behind its tab. */
export function Controls(props: { task: Task }): JSX.Element {
  const place = usePlace();
  const [steering, setSteering] = createSignal(false);
  /** Whether the person may direct it; anyone who may stop work may pause or stop it. */
  const directs = (): boolean => place.can(directingRole(props.task));
  /** A task of an evaluation is changed by nobody: it can only be stopped. */
  const real = (): boolean => props.task.evaluation === undefined;
  const open = (): boolean => !hasEnded(props.task);
  const paused = (): boolean => props.task.steer.paused;
  const pause = useAction(async (value: boolean) => { await command("task.steer", { workspaceId: place.id(), taskId: props.task.id, paused: value }); done(t(value ? "toast.paused" : "toast.resumed")); });
  const stop = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.stopped")); });
  const retry = useAction(async () => { await command("task.retry", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.retried")); });
  const retriable = (): boolean => real() && (props.task.state === "failed" || (props.task.state === "stopped" && !props.task.supersededBy));
  /** Stopping a goal Brain archived closes it for good, so what it holds can be forgotten. */
  const close = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: props.task.id }); done(t("toast.closed")); });
  /** Whether any button is there: a goal that ended well, or one read by a viewer, has none. */
  const any = (): boolean => place.can("member") && (open() || retriable() || (real() && props.task.proof?.archived === true));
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
        <Show when={place.can("member") && open()}><span class="sm:ms-auto"><ConfirmButton label={t("control.stop")} confirm={t("control.stop.confirm")} busy={stop.busy()} onConfirm={() => void stop.run()} icon="lucide-square" /></span></Show>
        <Show when={place.can("member") && real() && props.task.proof?.archived}><span class="sm:ms-auto"><ConfirmButton label={t("control.close")} confirm={t("control.close.confirm")} busy={close.busy()} onConfirm={() => void close.run()} icon="lucide-archive-x" /></span></Show>
      </div>
      <Failure error={pause.error() ?? stop.error() ?? retry.error() ?? close.error()} />
      <Show when={steering()}><Suspense><SteerDialog task={props.task} open={steering()} onClose={() => setSteering(false)} /></Suspense></Show>
    </div>
    </Show>
  );
}

/** An ended goal is what an evaluation case is drawn from; only an admin saves one, and never of a goal that changes the workspace's own files (set-up, tuning, healing, learning). */
export function KeepCaseButton(props: { task: Task }): JSX.Element {
  const place = usePlace();
  const [keeping, setKeeping] = createSignal(false);
  const ownFiles = (): boolean => props.task.play === "set-up" || props.task.play === OPTIMIZE_PLAY || props.task.heals !== undefined || props.task.learns !== undefined;
  return (
    <Show when={props.task.evaluation === undefined && hasEnded(props.task) && place.can("admin") && !ownFiles()}>
      <div><Button variant="outline" size="md" iconLeft="lucide-flask-conical" disabled={offline()} onClick={() => setKeeping(true)}>{t("eval.keep")}</Button></div>
      <Show when={keeping()}><Suspense><KeepCase task={props.task} onClose={() => setKeeping(false)} /></Suspense></Show>
    </Show>
  );
}
