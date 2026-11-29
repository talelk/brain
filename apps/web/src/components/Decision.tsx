import { createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { Button, Textarea } from "@talelk/newui-atoms";
import type { Approval, Attempt, Role, Task, TaskNeed, TaskSummary } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { t } from "../i18n";
import { roleAtLeast } from "../lib/model";
import { ApprovalView } from "./ApprovalView";
import { Checkpoint } from "./Checkpoint";
import { Markdown } from "./Markdown";
import { OutcomePanel } from "./Outcome";
import { PlanEditor } from "./PlanEditor";
import { Reconcile } from "./Reconcile";
import { needText } from "./bits";
import { Failure } from "./ui/states";
import { Disclosure } from "./ui/Disclosure";
import { NeedsMark } from "./ui/StateWord";
import { done } from "./ui/toast";

/**
 * A decision: what one task waits for from a person, with the control that answers it. The Task page and the Inbox show the same one.
 * `record` is the task's whole record: where it is given, every kind of need is answered in place; a list holds only the summary, so
 * there a call is approved and a question answered in place, and the rest leads to the task.
 */
export interface Deciding {
  readonly workspaceId: string;
  /** What the person is in the workspace: members act, and only an admin decides a change of its files or adds money. */
  readonly role: Role;
  readonly task: TaskSummary;
  readonly need: TaskNeed;
  /** The call to decide, for an approval, when the caller has it apart from the record. */
  readonly approval?: Approval | null | undefined;
  readonly record?: Task | undefined;
  /** Where the task is read in full. */
  readonly href: string;
  readonly onSelect?: (id: string) => void;
  readonly onOrder?: (ids: readonly string[]) => void;
}

/** The question of an agent, answered where it is shown. */
function Answer(props: Deciding & { question: string }): JSX.Element {
  const [answer, setAnswer] = createSignal("");
  const send = useAction(async () => { await command("task.answer", { workspaceId: props.workspaceId, taskId: props.task.id, answer: answer() }); setAnswer(""); done(t("toast.answered")); });
  return (
    <form class="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void send.run(); }}>
      <p class="t-read text-ink" dir="auto">{props.question}</p>
      <Textarea size="md" aria-label={t("need.answer.label")} placeholder={t("need.answer.placeholder")} rows={2} value={answer()} onInput={(event) => setAnswer(event.currentTarget.value)} />
      <Failure error={send.error()} />
      <div><Button type="submit" variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline() || answer().trim() === ""}>{props.task.heals ? t("heal.suggest") : t("need.answer.send")}</Button></div>
    </form>
  );
}

/** A person's own check or sign-off: pass it, or send it back with what to fix. */
function Verdict(props: { workspaceId: string; taskId: string; passLabel: string; /** What sending it back does, where that is not "the agent fixes this". */ back?: { readonly label: string; readonly help: string } }): JSX.Element {
  const [findings, setFindings] = createSignal("");
  const check = useAction(async (pass: boolean) => { await command("task.check", { workspaceId: props.workspaceId, taskId: props.taskId, pass, findings: findings() }); setFindings(""); done(t(pass ? "toast.passed" : "toast.sentBack")); });
  return (
    <div class="flex flex-col gap-3">
      <Textarea size="md" label={t("verdict.findings")} description={props.back?.help ?? t("verdict.findings.help")} rows={3} value={findings()} onInput={(event) => setFindings(event.currentTarget.value)} />
      <Failure error={check.error()} />
      <div class="flex flex-wrap gap-2">
        <Button variant="solid" theme="blue" size="md" loading={check.busy()} disabled={offline()} onClick={() => void check.run(true)}>{props.passLabel}</Button>
        <Button variant="outline" size="md" disabled={offline() || check.busy() || findings().trim() === ""} onClick={() => void check.run(false)}>{props.back?.label ?? t("verdict.sendBack")}</Button>
      </div>
    </div>
  );
}

/** What a need says where it cannot be answered in place, and the way to the task. */
function Elsewhere(props: Deciding): JSX.Element {
  const words = (): string => {
    const need = props.need;
    if (need.kind === "checkpoint") return t(`need.checkpoint.${need.reason}.short`);
    if (need.kind === "check" && need.cause) return t(`need.check.${need.cause}.text`);
    return t(`need.${need.kind as Exclude<TaskNeed["kind"], "approval" | "answer" | "checkpoint">}.text`);
  };
  const open = (): string => { const kind = props.need.kind; return t(`need.${kind === "approval" || kind === "answer" ? "check" : kind}.open`); };
  return <div class="flex flex-col items-start gap-3"><p class="t-text text-ink">{words()}</p><Button variant="solid" theme="blue" size="md" route={props.href}>{open()}</Button></div>;
}

/**
 * A goal that was checked against what done means, left to a person: what was not shown to hold, accepting it as it is (which the record
 * keeps as waived), or saying what is missing for the planner.
 */
function GoalVerdict(props: { workspaceId: string; record: Task; findings: string; repeated: boolean }): JSX.Element {
  /** Its latest check did not pass, so accepting it waives what was not shown to hold. */
  const failed = (): boolean => props.record.checks.filter((check) => check.taskId === props.record.id).at(-1)?.pass === false;
  const waives = (): string[] => [
    ...(props.record.outcome?.acceptance.filter((criterion) => criterion.state !== "met" && criterion.state !== "na").map((criterion) => criterion.text) ?? []),
    ...(props.record.outcome?.deliverables.filter((entry) => !entry.file).map((entry) => t("need.goal.file", { name: entry.path })) ?? []),
  ];
  return (
    <>
      <p class="mb-2 t-text text-ink-2">{t(failed() ? "need.goal.text" : "need.goal.judge")}</p>
      <Show when={props.repeated}><p class="mb-2 t-text text-ink-2" data-testid="check-repeated">{t("need.goal.repeated")}</p></Show>
      <Show when={waives().length > 0}>
        <p class="mb-1.5 t-meta font-semibold text-ink-3">{t(failed() ? "need.goal.open.list" : "need.goal.judge.list")}</p>
        <ul class="mb-4 flex list-disc flex-col gap-1 ps-5 t-text text-ink marker:text-ink-3" data-testid="goal-open"><For each={waives()}>{(line) => <li><bdi>{line}</bdi></li>}</For></ul>
      </Show>
      <Show when={props.findings}><Disclosure class="mb-4" summary={t("need.goal.findings")}><div class="rounded-card bg-paper px-4 py-3"><Markdown text={props.findings} /></div></Disclosure></Show>
      <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t(failed() ? "need.goal.accept" : "verdict.pass")} back={{ label: t("need.goal.more"), help: t("need.goal.more.help") }} />
    </>
  );
}

/** The needs that are answered from the task's whole record. */
function FromRecord(props: Deciding & { record: Task }): JSX.Element {
  const confirm = useAction(async () => { await command("task.confirm", { workspaceId: props.workspaceId, taskId: props.record.id }); done(t("toast.confirmed")); });
  const keep = useAction(async (attemptId: string) => { await command("task.check", { workspaceId: props.workspaceId, taskId: props.record.id, pass: true, keep: attemptId }); done(t("toast.kept")); });
  const retry = useAction(async () => { await command("task.retry", { workspaceId: props.workspaceId, taskId: props.need.kind === "failed-subtask" ? props.need.taskId : props.record.id }); done(t("toast.retried")); });
  const candidates = (): Attempt[] => (props.need.kind === "judge" ? props.record.attempts.filter((attempt) => (props.need as { attemptIds: readonly string[] }).attemptIds.includes(attempt.id)) : []);
  return (
    <Switch fallback={<Elsewhere {...props} />}>
      <Match when={props.need.kind === "confirm-plan"}>
        <p class="mb-2 t-text text-ink-2">{t("need.confirm-plan.text")}</p>
        <PlanEditor root={props.record} onOrder={props.onOrder} />
        <section class="mt-4 border-t border-rule pt-4" aria-label={t("outcome.title")}>
          <h3 class="mb-2 t-text font-semibold text-ink">{t("outcome.title")}</h3>
          <OutcomePanel task={props.record} editable />
        </section>
        <Failure error={confirm.error()} class="mt-3" />
        <div class="mt-4"><Button variant="solid" theme="blue" size="lg" loading={confirm.busy()} disabled={offline()} onClick={() => void confirm.run()}>{t("plan.confirm")}</Button></div>
      </Match>
      <Match when={props.need.kind === "reconcile" && props.need}>{(asked) => <Reconcile workspaceId={props.workspaceId} task={props.record} need={asked()} />}</Match>
      <Match when={ofGoal(props) && props.need.kind === "check" && props.need}>
        {(failed) => <GoalVerdict workspaceId={props.workspaceId} record={props.record} findings={failed().findings} repeated={failed().repeated === true} />}
      </Match>
      <Match when={props.need.kind === "check" && props.need}>
        {(failed) => (<>
          <p class="mb-2 t-text text-ink-2">{t(failed().cause ? `need.check.${failed().cause!}.text` : "need.check.text")}</p>
          <Show when={"repeated" in failed() && failed().repeated}><p class="mb-2 t-text text-ink-2" data-testid="check-repeated">{t("need.check.repeated")}</p></Show>
          <Show when={failed().findings}><div class="mb-4 rounded-card bg-paper px-4 py-3"><Markdown text={failed().findings} /></div></Show>
          <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t("verdict.pass")} />
        </>)}
      </Match>
      <Match when={props.need.kind === "sign-off"}>
        <p class="mb-3 t-text text-ink-2">{t("need.sign-off.text")}</p>
        <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t("verdict.signOff")} />
      </Match>
      <Match when={props.need.kind === "judge"}>
        <p class="mb-3 t-text text-ink-2">{t("need.judge.text")}</p>
        <Failure error={keep.error()} class="mb-3" />
        <ul class="flex flex-col gap-3">
          <For each={candidates()}>
            {(attempt) => (
              <li class="rounded-card bg-paper p-4">
                <div class="mb-2 flex items-center justify-between gap-3"><p class="t-text font-semibold text-ink">{attempt.agent}</p><Button variant="outline" size="sm" loading={keep.busy()} disabled={offline()} onClick={() => void keep.run(attempt.id)}>{t("need.judge.keep")}</Button></div>
                <Markdown text={attempt.result ?? ""} />
              </li>
            )}
          </For>
        </ul>
      </Match>
      <Match when={props.need.kind === "checkpoint" && props.need}>{(point) => <Checkpoint workspaceId={props.workspaceId} role={props.role} task={props.record} need={point()} />}</Match>
      <Match when={props.need.kind === "failed-subtask" && props.need}>
        {(failed) => (<>
          <p class="mb-3 t-text text-ink-2">{t("need.failed-subtask.text")}</p>
          <Failure error={retry.error()} class="mb-3" />
          <div class="flex flex-wrap gap-2">
            <Button variant="solid" theme="blue" size="md" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("need.failed-subtask.retry")}</Button>
            <Button variant="outline" size="md" onClick={() => props.onSelect?.(failed().taskId)}>{t("need.failed-subtask.open")}</Button>
          </div>
        </>)}
      </Match>
    </Switch>
  );
}

export function Decision(props: Deciding): JSX.Element {
  const approval = (): Approval | undefined => { const need = props.need; return need.kind === "approval" ? (props.approval ?? props.record?.approvals.find((entry) => entry.id === need.approvalId)) : undefined; };
  return (
    <Show when={roleAtLeast(props.role, "member") || props.need.kind === "approval"} fallback={<p class="t-text text-ink-2">{t("need.viewer")}</p>}>
      <Show when={approval()} fallback={
        <Show when={props.need.kind === "answer" && props.need} fallback={
          <Show when={props.record} fallback={<Elsewhere {...props} />}>{(record) => <FromRecord {...props} record={record()} />}</Show>
        }>
          {(asked) => <Answer {...props} question={asked().question} />}
        </Show>
      }>
        {(entry) => <ApprovalView approval={entry()} workspaceId={props.workspaceId} canDecide={roleAtLeast(props.role, entry().tool === "workspace.fix" ? "admin" : "member")} diff="show" {...(props.record ? {} : { href: props.href })} />}
      </Show>
    </Show>
  );
}

/** Whether what waits is the check of a whole goal against what done means. */
const ofGoal = (props: Deciding): boolean => props.need.kind === "check" && props.record !== undefined && props.record.parentId === null && props.record.outcome !== null;

/** A decision framed as a card of its own, in the orange that means it needs the person. */
export function DecisionCard(props: Deciding): JSX.Element {
  return (
    <section class="enter mb-6 rounded-card border border-(--needs-line) bg-sheet p-4" aria-label={t("state.needs_you")}>
      <p class="mb-3 inline-flex items-center gap-2 t-text font-semibold text-needs-text"><NeedsMark />{ofGoal(props) ? t("need.goal.title") : needText(props.need)}</p>
      <Decision {...props} />
    </section>
  );
}
