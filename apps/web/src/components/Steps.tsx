import { createEffect, createSignal, For, lazy, Show, Suspense, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import { Dialog } from "@talelk/newui-molecules";
import type { Task } from "@brain/contracts";
import { command, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { costOf, titleOf } from "../lib/format";
import { routeWords } from "../lib/route";
import { hasEnded, judgesResult, partOf, stateShown, stepsOf, type Step } from "../lib/progress";
import { said } from "../lib/said";
import { StepGroups } from "./StepGroups";
import { isVerified, recordVerified } from "../lib/verified";
import { ApprovalView } from "./ApprovalView";
import { formsReady, TaskDecision } from "./Decision";
import { LimitNotice, QueuedNotice } from "./Limits";
import { GoalText } from "./GoalText";
import { HandOverButton } from "./HandOver";
import { ProgressNote } from "./Progress";
import { ProofCard } from "./Proof";
import { CheckList, hasResult, LeftOut, PullList, ResultText, resultTitle, RunsTable, Superseded } from "./Records";
import { SavedProgress } from "./SavedProgress";
import { UnknownCalls } from "./UnknownCalls";
import { Waiting } from "./Waiting";
import { ConfirmButton } from "./bits";
import { Keyed } from "../lib/keyed";
/** What was done, call by call: its code comes when a record has evidence to show, not with the page. */
const Evidence = lazy(async () => ({ default: (await import("./Evidence")).Evidence }));
import { Disclosure } from "./ui/Disclosure";
import { Icon } from "./ui/Icon";
import { Failure, Loading } from "./ui/states";
import { StateWord } from "./ui/StateWord";
import { done } from "./ui/toast";
import { directingRole } from "../lib/model";

/** The record of the steps of a goal: one in a sheet beside the page, or all of them as the evidence of the goal. */

const Part = (props: { title: string; aside?: string | undefined; children: JSX.Element }): JSX.Element => (
  <section class="border-t border-rule pt-4" aria-label={props.title}>
    <div class="mb-2 flex flex-wrap items-baseline justify-between gap-x-3"><h3 class="t-text font-semibold text-ink">{props.title}</h3><Show when={props.aside}><p class="t-meta text-ink-3">{props.aside}</p></Show></div>
    {props.children}
  </section>
);

/** Everything recorded for one task of a goal, read whole. */
function StepRecord(props: { task: Task; onSelect: (id: string) => void }): JSX.Element {
  const place = usePlace();
  const task = (): Task => props.task;
  const stop = useAction(async () => { await command("task.stop", { workspaceId: place.id(), taskId: task().id }); done(t("toast.stopped")); });
  const retry = useAction(async () => { await command("task.retry", { workspaceId: place.id(), taskId: task().id }); done(t("toast.retried")); });
  const decided = () => task().approvals.filter((approval) => { const need = task().needs; return !(need?.kind === "approval" && approval.id === need.approvalId); });
  const children = () => task().subtasks.filter((sub) => sub.parentId === task().id);
  const retriable = (): boolean => task().state === "failed" || (task().state === "stopped" && !task().supersededBy);
  /** What a person is asked to judge stands in the decision, with its files: not again below it. */
  const directs = (): boolean => place.can(directingRole(task()));
  const judged = (): boolean => directs() && judgesResult(task().needs);
  return (
    <div class="flex flex-col gap-4" data-testid="step-record">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StateWord state={stateShown(task(), task())} paused={task().paused} verified={recordVerified(task())} others={!place.can("member")} />
        <Show when={task().agent}><span class="t-text text-ink-2">{t("task.agent", { agent: task().agent ?? "" })}</span></Show>
        <Show when={task().microUsd > 0}><span class="t-text tabular text-ink-3">{costOf(task())}</span></Show>
        <Show when={place.can("member")}>
          <span class="ms-auto flex flex-wrap items-center gap-2">
            <Show when={directs() && retriable()}><Button variant="outline" size="md" iconLeft="lucide-rotate-cw" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("task.retry")}</Button></Show>
            <Show when={directs()}><HandOverButton task={task()} /></Show>
            <Show when={!hasEnded(task())}><ConfirmButton label={t("task.stop")} confirm={t("task.stop.confirm")} busy={stop.busy()} onConfirm={() => void stop.run()} icon="lucide-square" /></Show>
          </span>
        </Show>
      </div>
      <Show when={task().attempts.findLast((attempt) => attempt.route)?.route}>{(route) => <p class="-mt-2 t-text text-ink-2" data-testid="step-route">{routeWords(route())}</p>}</Show>
      <Failure error={stop.error() ?? retry.error()} />
      <Waiting task={task()} />
      <Superseded task={task()} />
      <Show when={task().needs}><TaskDecision workspaceId={place.id()} role={place.summary().role} task={task()} record={task()} onSelect={props.onSelect} /></Show>
      <SavedProgress task={task()} />
      <UnknownCalls task={task()} />
      <QueuedNotice task={task()} />
      <LimitNotice task={task()} />
      <Show when={hasResult(task()) && !judged()}><Part title={resultTitle(task())}><ResultText task={task()} /></Part></Show>
      <Part title={t("task.asked")}>
        <GoalText text={task().goal} />
        <Show when={task().settings.when}><p class="mt-2 t-meta text-ink-3">{t("task.when", { when: task().settings.when ?? "" })}</p></Show>
      </Part>
      <Show when={children().length > 0}>
        <Part title={t("task.subtasks")}>
          <ul><For each={children()}>{(sub) => <li><button type="button" class="flex min-h-11 w-full items-center gap-3 rounded-control px-2 py-2 text-start hover:bg-wash" onClick={() => props.onSelect(sub.id)}><StateWord state={stateShown(task(), sub)} paused={sub.paused} verified={isVerified(task().checks, sub)} /><span class="min-w-0 truncate t-text text-ink" dir="auto">{titleOf(sub)}</span></button></li>}</For></ul>
        </Part>
      </Show>
      <Show when={task().checks.length > 0}>
        <Part title={t("task.check")} aside={task().settings.reviewBy ? tn("task.check.by", task().settings.maxRounds, { agent: task().settings.reviewBy ?? "" }) : undefined}><CheckList checks={task().checks} record={task()} /></Part>
      </Show>
      <Show when={!(task().state === "done" && task().result === "skipped") && (task().attempts.length > 0 || task().toolCalls.length > 0)}>
        <Part title={t("task.evidence")}><Suspense fallback={<Loading shape="lines" />}><Evidence task={task()} withoutFiles={judged()} /></Suspense></Part>
      </Show>
      <Show when={decided().length > 0}>
        <Part title={t("task.approvals")}>
          <ul class="flex flex-col gap-5"><Keyed each={decided()} by={(approval) => approval.id}>{(approval) => <li><ApprovalView approval={approval()} workspaceId={place.id()} canDecide={place.can(approval().tool === "workspace.fix" ? "admin" : "member")} /></li>}</Keyed></ul>
        </Part>
      </Show>
      <Show when={task().pullRequests.length > 0}><Part title={t("task.pullRequests")}><PullList pulls={task().pullRequests} /></Part></Show>
      <Show when={task().attempts.length > 0}>
        <Disclosure summary={t("task.cost.runs", { n: task().attempts.length + (task().omitted?.attempts ?? 0) })}><RunsTable attempts={task().attempts} earlier={task().omitted?.attempts} /></Disclosure>
      </Show>
      <LeftOut record={task()} />
    </div>
  );
}

function Sheet(props: { taskId: string; onSelect: (id: string) => void }): JSX.Element {
  const place = usePlace();
  const record = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: props.taskId }));
  /** A decision stands first in the sheet: the rest is drawn with it, not pushed down when its forms arrive. */
  const [drawn, setDrawn] = createSignal(false);
  createEffect(() => { const read = record.data(); if (read && !drawn()) void (read.needs ? formsReady() : Promise.resolve()).then(() => setDrawn(true)); });
  return (
    <>
      <div class="mb-3 flex items-start gap-3">
        <Dialog.Title class="page-start min-w-0 flex-1 !t-head [overflow-wrap:anywhere]"><bdi>{record.data() ? titleOf(record.data() as Task & { stepId: string | null }) : t("common.loading")}</bdi></Dialog.Title>
        <Dialog.Close class="grid size-9 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-wash"><Icon name="lucide-x" class="size-5" /><span class="sr-only">{t("step.close")}</span></Dialog.Close>
      </div>
      <Show when={drawn() && record.data()} fallback={<Show when={record.error()} fallback={<Loading />}><Failure error={record.error()} retry={record.refetch} /></Show>}>
        {(task) => <StepRecord task={task()} onSelect={props.onSelect} />}
      </Show>
    </>
  );
}

/** One step of a goal in a sheet beside its page: the whole screen on a phone. */
export function StepSheet(props: { taskId: string | undefined; onSelect: (id: string) => void; onClose: () => void }): JSX.Element {
  return (
    <Dialog.Root open={props.taskId !== undefined} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <Dialog.Content position="end" class="!w-full !max-w-[35rem]">
        <Show when={props.taskId} keyed>{(id) => <Sheet taskId={id} onSelect={props.onSelect} />}</Show>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** The calls and files of one step, read when its card is first opened: the page of the evidence holds no tool call until one is asked for. */
function StepCalls(props: { record: Task; step: Step }): JSX.Element {
  const place = usePlace();
  const read = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: props.step.task.id }));
  return (
    <Show when={read.data()} fallback={<Show when={read.error()} fallback={<Loading shape="lines" />}><Failure error={read.error()} retry={read.refetch} /></Show>}>
      {(full) => <Suspense fallback={<Loading shape="lines" />}><Evidence task={partOf(full(), props.step.task.id)} /></Suspense>}
    </Show>
  );
}

/** What one step of a goal was checked by, left behind and did: its verdict stands in its line, the rest is read when it opens. */
function StepEvidence(props: { record: Task; step: Step; onSelect: (id: string) => void; open: boolean }): JSX.Element {
  const place = usePlace();
  const part = (): Task => partOf(props.record, props.step.task.id);
  const nothing = (): boolean => part().attempts.length === 0 && part().checks.length === 0 && part().approvals.length === 0;
  const name = (): string => (props.step.task.id === props.record.id ? t("graph.goal") : titleOf(props.step.task));
  /** Where the step stands, in a few words: who checked it, or why it failed. */
  const verdict = (): string | undefined => (props.step.state === "verified" ? t("step.checkedBy", { name: props.step.checkedBy?.name ?? "" }) : props.step.state === "failed" && props.step.reason ? said(props.step.reason.split("\n")[0] ?? "") : undefined);
  return (
    <section class="rounded-card border border-rule bg-sheet px-4 py-2" aria-label={name()} data-testid="step-evidence" data-state={props.step.state}>
      <Disclosure lazy open={props.open} row={`step:${props.step.task.id}`} summary={<span class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5"><StateWord state={stateShown(props.record, props.step.task)} paused={props.step.task.paused} verified={props.step.state === "verified"} others={!place.can("member")} /><span class="min-w-0 truncate font-semibold text-ink" dir="auto">{name()}</span><Show when={verdict()}>{(words) => <span class="min-w-0 truncate t-meta font-normal text-ink-3"><bdi>{words()}</bdi></span>}</Show></span>}>
        <div class="flex flex-col gap-4 pb-3">
          <Show when={!nothing()} fallback={<p class="t-meta text-ink-3">{t("evidence.none")}</p>}>
            <Show when={part().checks.length > 0}><Part title={t("evidence.verdicts")}><CheckList checks={part().checks} record={props.record} /></Part></Show>
            <Show when={part().approvals.length > 0}>
              <Part title={t("task.approvals")}>
                <ul class="flex flex-col gap-5"><Keyed each={part().approvals} by={(approval) => approval.id}>{(approval) => <li><ApprovalView approval={approval()} workspaceId={place.id()} canDecide={place.can(approval().tool === "workspace.fix" ? "admin" : "member")} /></li>}</Keyed></ul>
              </Part>
            </Show>
            <Show when={part().pullRequests.length > 0}><Part title={t("task.pullRequests")}><PullList pulls={part().pullRequests} /></Part></Show>
            <Show when={part().attempts.length > 0}>
              <Part title={t("task.evidence")}><StepCalls record={props.record} step={props.step} /></Part>
              <Disclosure summary={t("task.cost.runs", { n: part().attempts.length + (part().omitted?.attempts ?? 0) })}><RunsTable attempts={part().attempts} earlier={part().omitted?.attempts} /></Disclosure>
            </Show>
          </Show>
          <Show when={props.step.task.id !== props.record.id}><div><Button variant="ghost" size="sm" iconLeft="lucide-panel-right-open" onClick={() => props.onSelect(props.step.task.id)}>{t("goal.step.open")}</Button></div></Show>
        </div>
      </Disclosure>
    </section>
  );
}

/** Whether the goal has anything for Where it stands to count: evidence, something new, criteria or verifications. */
const counted = (record: Task): boolean => { const progress = record.progress; return !!progress && (progress.evidence > 0 || progress.fresh > 0 || progress.criteria.total > 0 || progress.verifications.total > 0); };

/** The evidence of a goal: its proof once it has ended (where it stands before), then each step with its verdict, and, when it is opened, its files, approvals and calls. A long goal groups its steps by where they stand. */
export function EvidenceView(props: { record: Task; onSelect: (id: string) => void }): JSX.Element {
  const place = usePlace();
  /** The goal itself first, when it did something of its own (a plan, a check of the whole), then its steps. */
  const own = (): Step[] => {
    const steps = stepsOf(props.record);
    const goal = props.record.attempts.some((attempt) => attempt.taskId === props.record.id) || props.record.checks.some((check) => check.taskId === props.record.id);
    if (!goal || steps.some((step) => step.task.id === props.record.id)) return steps;
    const state = props.record.state === "done" ? (recordVerified(props.record) ? "verified" as const : "done" as const) : "working" as const;
    return [{ task: props.record, state, depth: 0, checkedBy: null, after: [], working: null, reason: null }, ...steps];
  };
  return (
    <div class="mx-auto flex w-full max-w-[47.5rem] flex-col gap-3">
      {/* Where it stands says on this tab what the thread said: a goal with nothing counted has no card here. */}
      <Show when={props.record.proof} fallback={<Show when={counted(props.record)}><ProgressNote task={props.record} /></Show>}>{(proof) => <ProofCard task={props.record} proof={proof()} />}</Show>
      <StepGroups steps={own()} label={t("goal.steps")} class="flex flex-col" estimate={56}>
        {(step) => <li class="pb-3"><StepEvidence record={props.record} step={step()} onSelect={props.onSelect} open={own().length === 1} /></li>}
      </StepGroups>
      <Show when={own().length === 0}><p class="t-text text-ink-3">{t("evidence.none")}</p></Show>
      <LeftOut record={props.record} />
      <p class="t-meta text-ink-3"><A class="link" href={place.to("/settings/files")}>{t("evidence.allFiles")}</A></p>
    </div>
  );
}
