import { createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button, Textarea } from "@talelk/newui-atoms";
import type { Approval, Attempt, MemoryProposal, Role, Task, TaskNeed, TaskSummary } from "@brain/contracts";
import { artifactUrl, command, useAction, useQuery } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t } from "../i18n";
import { titleOf } from "../lib/format";
import { mayDecide, roleAtLeast } from "../lib/model";
import { resultFiles } from "../lib/progress";
import { writtenOut } from "../lib/answer";
import { said } from "../lib/said";
import { ApprovalView } from "./ApprovalView";
import { Checkpoint } from "./Checkpoint";
import { Markdown } from "./Markdown";
import { OutcomePanel } from "./Outcome";
import { Outputs } from "./Outputs";
import { Answered } from "./Shown";
import { PlanEditor } from "./PlanEditor";
import { Reconcile } from "./Reconcile";
import { ReplanDecision } from "./Replan";
import { Verifications } from "./Verifications";
import { askedText, needText } from "./bits";
import { Reply } from "../interaction/answer";
import type { Pause } from "../interaction/pauses";
import { card, Turns, type Draw } from "../interaction/turns";
import { ASK_PLAY } from "@brain/contracts/setup";
import { Failure, Loading } from "./ui/states";
import { Disclosure } from "./ui/Disclosure";
import { NeedsMark } from "./ui/StateWord";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/**
 * A decision: what one task waits for from a person, with everything needed to take it. A goal's page and the Inbox show the same one.
 * `record` is the task's whole record, read for the decision (`TaskDecision`).
 */
interface Deciding {
  readonly workspaceId: string;
  /** What the person is in the workspace: members act, and only an admin decides a change of its files or adds money. */
  readonly role: Role;
  readonly record: Task;
  readonly need: TaskNeed;
  /** Shows a sub-task of the record, as for one that failed. */
  readonly onSelect: (taskId: string) => void;
}

/** The question of an agent, answered where it is shown. */
function Answer(props: Deciding & { question: string }): JSX.Element {
  const [answer, setAnswer] = createSignal("");
  const send = useAction(async () => { await command("task.answer", { workspaceId: props.workspaceId, taskId: props.record.id, answer: answer() }); setAnswer(""); done(t("toast.answered")); });
  return (
    <form class="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void send.run(); }}>
      <p class="whitespace-pre-wrap t-read text-ink" dir="auto">{props.question}</p>
      <Textarea size="md" aria-label={t("need.answer.label")} placeholder={t("need.answer.placeholder")} rows={3} value={answer()} onInput={(event) => setAnswer(event.currentTarget.value)} />
      <Failure error={send.error()} />
      <div><Button type="submit" variant="solid" theme="blue" size="md" loading={send.busy()} disabled={offline() || answer().trim() === ""}>{props.record.heals ? t("heal.suggest") : t("need.answer.send")}</Button></div>
    </form>
  );
}

/** What a person is asked to judge: a result as it reads, and the files kept with it. */
function Judged(props: { result: string | null; files: Task["artifacts"]; /** The step's answer as data, shown as the card it fits. */ record?: Pick<Task, "output" | "play" | "stepId" | "result">; /** What it is called, where it is not a result to judge. */ heading?: string }): JSX.Element {
  const heading = (): string => props.heading ?? t("need.result");
  return (
    <Show when={props.result || props.files.length > 0 || props.record?.output}>
      <section class="mb-4 flex flex-col gap-2 last:mb-0" aria-label={heading()} data-testid="judged">
        <h3 class="t-meta font-semibold text-ink-3">{heading()}</h3>
        <Show when={props.result && !writtenOut(props.result, props.record?.output)}><div class="max-h-80 overflow-auto rounded-card bg-paper px-4 py-3" tabindex="0"><Markdown text={said(props.result ?? "")} /></div></Show>
        <Show when={props.record?.output ?? null}>{(output) => <div data-testid="judged-answer"><Answered value={output()} play={props.record?.play ?? null} step={props.record?.stepId ?? null} /></div>}</Show>
        <Show when={props.files.length > 0}><Outputs files={props.files.map((file) => ({ name: file.name, bytes: file.bytes, url: artifactUrl(file.digest) }))} /></Show>
      </section>
    </Show>
  );
}

/**
 * What the check that left a task to a person found. A check Brain made by code is said from its rows, in the page's language; any other in
 * its own words.
 */
function Found(props: { record: Task; findings: string }): JSX.Element {
  const rows = () => {
    const last = props.record.checks.filter((check) => check.taskId === props.record.id && check.round === props.record.round).at(-1);
    return last?.by.id === "brain" && !last.pass && last.verification?.length ? last.verification : undefined;
  };
  return <Show when={rows()} fallback={<div class="rounded-card bg-paper px-4 py-3"><Markdown text={props.findings} /></div>}>{(found) => <Verifications rows={found()} />}</Show>;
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

/**
 * A goal that was checked against what done means, left to a person: what was not shown to hold, accepting it as it is (which the record
 * keeps as waived), or saying what is missing for the planner.
 */
function GoalVerdict(props: { workspaceId: string; record: Task; findings: string; repeated: boolean }): JSX.Element {
  /** Its latest check did not pass, or its check was asked and none passed: accepting it waives what was not shown to hold. */
  const failed = (): boolean => {
    const last = props.record.checks.filter((check) => check.taskId === props.record.id).at(-1);
    return last?.pass === false || (last?.pass !== true && props.record.attempts.some((attempt) => attempt.taskId === props.record.id && attempt.kind === "check"));
  };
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
      <Show when={props.findings}><Disclosure class="mb-4" summary={t("need.goal.findings")}><Found record={props.record} findings={props.findings} /></Disclosure></Show>
      <Judged record={props.record} result={props.record.result} files={resultFiles(props.record)} />
      <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t(failed() ? "need.goal.accept" : "verdict.pass")} back={{ label: t("need.goal.more"), help: t("need.goal.more.help") }} />
    </>
  );
}

/** A plan that waits: what the planner understood, the sub-tasks to change, what done means, and the word that starts them. */
function Plan(props: { workspaceId: string; record: Task }): JSX.Element {
  const confirm = useAction(async () => { await command("task.confirm", { workspaceId: props.workspaceId, taskId: props.record.id }); done(t("toast.confirmed")); });
  return (
    <>
      <p class="mb-2 t-text text-ink-2">{t("need.confirm-plan.text")}</p>
      <Show when={props.record.plan?.summary}>{(summary) => <p class="mb-2 rounded-card bg-paper px-4 py-3 t-text text-ink" dir="auto">{summary()}</p>}</Show>
      <PlanEditor root={props.record} />
      <section class="mt-4 border-t border-rule pt-4" aria-label={t("outcome.title")}>
        <h3 class="mb-2 t-text font-semibold text-ink">{t("outcome.title")}</h3>
        <OutcomePanel task={props.record} editable />
      </section>
      <Failure error={confirm.error()} class="mt-3" />
      <div class="mt-4"><Button variant="solid" theme="blue" size="lg" loading={confirm.busy()} disabled={offline()} onClick={() => void confirm.run()}>{t("plan.confirm")}</Button></div>
    </>
  );
}

/** The results several agents gave for one task: the person keeps one. */
function Candidates(props: { workspaceId: string; record: Task; ids: readonly string[] }): JSX.Element {
  const keep = useAction(async (attemptId: string) => { await command("task.check", { workspaceId: props.workspaceId, taskId: props.record.id, pass: true, keep: attemptId }); done(t("toast.kept")); });
  const candidates = (): Attempt[] => props.record.attempts.filter((attempt) => props.ids.includes(attempt.id));
  return (
    <>
      <p class="mb-3 t-text text-ink-2">{t("need.judge.text")}</p>
      <Failure error={keep.error()} class="mb-3" />
      <ul class="flex flex-col gap-3">
        <For each={candidates()}>
          {(attempt, index) => {
            /** Several tries may be by one agent: each result has its number, which names it to a person and to a screen reader. */
            const which = (): string => t("need.judge.result", { n: index() + 1, of: candidates().length });
            return (
              <li class="rounded-card border border-rule p-4">
                <div class="mb-2 flex items-center justify-between gap-3"><p class="t-text font-semibold text-ink"><bdi>{attempt.agent}</bdi></p><Button variant="outline" size="sm" loading={keep.busy()} disabled={offline()} aria-label={t("need.judge.keep.n", { n: index() + 1 })} onClick={() => void keep.run(attempt.id)}>{t("need.judge.keep")}</Button></div>
                <Judged heading={which()} result={attempt.result ?? ""} files={props.record.artifacts.filter((file) => file.kind === "output" && file.attemptId === attempt.id)} />
              </li>
            );
          }}
        </For>
      </ul>
    </>
  );
}

/** A task that cannot go on because one under it failed: why, trying it again, or reading it. */
function Failed(props: Deciding & { taskId: string }): JSX.Element {
  const retry = useAction(async () => { await command("task.retry", { workspaceId: props.workspaceId, taskId: props.taskId }); done(t("toast.retried")); });
  const sub = () => props.record.subtasks.find((task) => task.id === props.taskId);
  const why = (): string | undefined => props.record.attempts.filter((attempt) => attempt.taskId === props.taskId && attempt.failure).at(-1)?.failure?.detail;
  const place = usePlace();
  /** What looks into the failed task, if anything: its analysis may already propose a fix, which is more than trying again. */
  const looked = useQuery("task.get", () => ({ workspaceId: props.workspaceId, taskId: props.taskId, view: "summary" }));
  const heal = () => { const found = looked.data()?.heal; return found && found.state !== "failed" && found.state !== "stopped" ? found : undefined; };
  return (
    <>
      <p class="mb-3 t-text text-ink-2">{t("need.failed-subtask.text")}</p>
      <Show when={sub()}>
        {(task) => (
          <div class="mb-3 rounded-card bg-paper px-4 py-3">
            <p class="page-start t-text font-semibold text-ink" dir="auto">{titleOf(task())}</p>
            <Show when={why()}>{(detail) => <p class="mt-1 line-clamp-4 whitespace-pre-wrap break-words t-text text-bad" dir="auto">{said(detail())}</p>}</Show>
          </div>
        )}
      </Show>
      <Show when={heal()}>
        {(found) => (
          <p class="mb-3 flex items-start gap-2 t-text text-ink" data-testid="failed-heal">
            <Icon name="lucide-stethoscope" class="mt-0.5 size-4 shrink-0 text-accent-text" />
            <A class="link" href={place.to(`/tasks/${found().taskId}`)}>{t(found().state === "needs_you" ? "heal.waits" : found().state === "done" ? "heal.open" : "heal.looking")}</A>
          </p>
        )}
      </Show>
      <Failure error={retry.error()} class="mb-3" />
      <div class="flex flex-wrap gap-2">
        <Button variant="solid" theme="blue" size="md" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("need.failed-subtask.retry")}</Button>
        <Button variant="outline" size="md" onClick={() => props.onSelect(props.taskId)}>{t("need.failed-subtask.open")}</Button>
      </div>
    </>
  );
}

/** Whether what code was to prove of this round's work did not pass, or its verification never ran: passing it is recorded as waived. */
const unproven = (task: Task): boolean => {
  const failed = task.checks.filter((check) => check.taskId === task.id && check.round === task.round && check.by.id === "brain").at(-1)?.pass === false;
  const ran = task.attempts.filter((attempt) => attempt.taskId === task.id && attempt.round === task.round && attempt.verify).at(-1);
  return failed || (ran !== undefined && ran.state !== "succeeded");
};

/** What the latest run of a task answered. */
const answerOf = (task: Task): string | null => task.attempts.filter((attempt) => attempt.taskId === task.id && attempt.kind === "work" && attempt.result).at(-1)?.result ?? null;

/** Whether what waits is the check of a whole goal against what done means. */
const ofGoal = (need: TaskNeed, task: Task): boolean => need.kind === "check" && task.parentId === null && task.outcome !== null;

function Body(props: Deciding): JSX.Element {
  const approval = (): Approval | undefined => { const need = props.need; return need.kind === "approval" ? props.record.approvals.find((entry) => entry.id === need.approvalId) : undefined; };
  return (
    <Switch>
      <Match when={props.need.kind === "approval"}>
        <Show when={approval()}>{(entry) => <ApprovalView approval={entry()} workspaceId={props.workspaceId} canDecide={roleAtLeast(props.role, entry().tool === "workspace.fix" ? "admin" : "member")} request={props.record.goal} />}</Show>
      </Match>
      <Match when={!mayDecide(props.role, props.need, props.record)}><p class="t-text text-ink-2">{t(roleAtLeast(props.role, "member") ? "need.setup.admin" : "need.viewer")}</p></Match>
      <Match when={props.need.kind === "answer" && props.need}>{(asked) => <Answer {...props} question={asked().question} />}</Match>
      <Match when={props.need.kind === "confirm-plan" && props.need.replan}>{(replan) => <ReplanDecision workspaceId={props.workspaceId} record={props.record} replan={replan()} />}</Match>
      <Match when={props.need.kind === "confirm-plan"}><Plan workspaceId={props.workspaceId} record={props.record} /></Match>
      <Match when={props.need.kind === "reconcile" && props.need}>{(asked) => <Reconcile workspaceId={props.workspaceId} task={props.record} need={asked()} />}</Match>
      <Match when={ofGoal(props.need, props.record) && props.need.kind === "check" && props.need}>
        {(failed) => <GoalVerdict workspaceId={props.workspaceId} record={props.record} findings={failed().findings} repeated={failed().repeated === true} />}
      </Match>
      <Match when={props.need.kind === "check" && props.need.cause === "unchanged"}>
        <p class="mb-3 t-text text-ink-2" data-testid="nothing-changed">{t("need.unchanged.text")}</p>
        <Judged record={props.record} result={props.record.result ?? answerOf(props.record)} files={resultFiles(props.record)} heading={t("need.unchanged.answer")} />
        <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t("need.unchanged.accept")} back={{ label: t("need.unchanged.again"), help: t("need.unchanged.help") }} />
      </Match>
      <Match when={props.need.kind === "check" && props.need}>
        {(failed) => (<>
          <p class="mb-2 t-text text-ink-2">{t(failed().cause ? `need.check.${failed().cause as "bad-answer" | "conflict"}.text` : "need.check.text")}</p>
          <Show when={failed().repeated}><p class="mb-2 t-text text-ink-2" data-testid="check-repeated">{t("need.check.repeated")}</p></Show>
          <Show when={unproven(props.record)}><p class="mb-2 t-text text-ink-2" data-testid="check-waives">{t("need.check.waives")}</p></Show>
          <Show when={failed().findings}><div class="mb-4"><Found record={props.record} findings={failed().findings} /></div></Show>
          {/* A bad answer or a conflict says all there is in its findings. */}
          <Show when={!failed().cause}><Judged record={props.record} result={props.record.result} files={resultFiles(props.record)} /></Show>
          <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t("verdict.pass")} />
        </>)}
      </Match>
      <Match when={props.need.kind === "sign-off"}>
        <p class="mb-3 t-text text-ink-2">{t("need.sign-off.text")}</p>
        <Judged record={props.record} result={props.record.result} files={resultFiles(props.record)} />
        <Verdict workspaceId={props.workspaceId} taskId={props.record.id} passLabel={t("verdict.signOff")} />
      </Match>
      <Match when={props.need.kind === "judge" && props.need}>{(asked) => <Candidates workspaceId={props.workspaceId} record={props.record} ids={asked().attemptIds} />}</Match>
      <Match when={props.need.kind === "checkpoint" && props.need}>{(point) => <Checkpoint workspaceId={props.workspaceId} role={props.role} task={props.record} need={point()} />}</Match>
      <Match when={props.need.kind === "failed-subtask" && props.need}>{(failed) => <Failed {...props} taskId={failed().taskId} />}</Match>
    </Switch>
  );
}

/** The frame of one decision, in the orange that means it needs the person: ink for one who cannot take it. */
export function DecisionFrame(props: { title: string; mine: boolean; /** The task it is asked of. */ task?: string; /** Where it is asked, and the way there. */ where?: JSX.Element; children: JSX.Element }): JSX.Element {
  return (
    <section class={`enter rounded-card border bg-sheet p-4 sm:p-5 ${props.mine ? "border-(--needs-line)" : "border-rule"}`} aria-label={props.title} data-testid="decision" data-task={props.task} tabindex="-1">
      <div class="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p class={`inline-flex items-center gap-2 t-text font-semibold ${props.mine ? "text-needs-text" : "text-ink-2"}`}><Show when={props.mine}><NeedsMark /></Show>{props.title}</p>
        {props.where}
      </div>
      {props.children}
    </section>
  );
}

/**
 * A decision stands in a conversation (docs/architecture.md, "The interaction layer"): what waits for a person is a pause the chat library
 * draws as an interrupt it does not own, with the decision's own form in it, and a person may ask Brain to explain it, which adds a turn to
 * the conversation: a question of the Play ask about the goal, read only, answered below the decision. The library never decides anything: a
 * decision is made by a person's press on the form, which is a command of Brain with the role checks and the digest of what was shown.
 */
export function Decided(props: { id: string; pause: Pause; /** The goal the decision is asked in, and what is asked in words: a person may ask Brain to explain it. */ explain?: { readonly goal: string; readonly need: string } | undefined; children: JSX.Element }): JSX.Element {
  const place = usePlace();
  const [explaining, setExplaining] = createSignal(false);
  const may = (): boolean => props.explain !== undefined && place.can("member") && place.brief.data()?.snapshot.plays[ASK_PLAY] !== undefined;
  const draw: Draw = {
    pause: () => props.children,
    part: (data) => <Reply about={(data as { goal: string }).goal} explain={(data as { need: string }).need} />,
  };
  return (
    <div class="flex flex-col gap-3" data-testid="decided">
      <Turns id={`decision:${props.id}`} pausesFirst messages={explaining() && props.explain ? [card("explain", props.explain)] : []} pauses={[props.pause]} draw={draw} />
      <Show when={may() && !explaining()}>
        <div><Button type="button" variant="ghost" size="md" iconLeft="lucide-message-circle" data-testid="explain" onClick={() => setExplaining(true)}>{t("decision.explain")}</Button></div>
      </Show>
    </div>
  );
}

/**
 * The decision one task waits for, read from its record: the call to approve, the question, the plan, the result to judge. Nothing once it
 * waits for nothing.
 */
export function TaskDecision(props: { workspaceId: string; role: Role; task: Pick<TaskSummary, "id">; onSelect: (taskId: string) => void; where?: JSX.Element }): JSX.Element {
  /** Everything a decision reads is in the summary, the call whose outcome is asked about included: never the calls of the whole tree. */
  const record = useQuery("task.get", () => ({ workspaceId: props.workspaceId, taskId: props.task.id, view: "summary" }));
  /** Names what is asked, so what a person typed for one need is not kept for the next. */
  const asked = (): string | undefined => { const read = record.data(); return read?.needs ? `${read.id}:${JSON.stringify(read.needs)}` : undefined; };
  return (
    <Show when={record.data()} fallback={<Show when={record.error()} fallback={<Loading />}><Failure error={record.error()} retry={record.refetch} /></Show>}>
      {(read) => (
        <Show when={asked()} keyed>
          {(key) => {
            const need = (): TaskNeed => read().needs as TaskNeed;
            return (
              <Decided id={props.task.id} pause={{ id: key, reason: need().kind, message: needText(need()) }} explain={{ goal: read().rootId, need: needText(need()) }}>
                <DecisionFrame task={props.task.id} title={ofGoal(need(), read()) ? t("need.goal.title") : askedText(read(), read().approvals.find((entry) => { const waits = read().needs; return waits?.kind === "approval" && entry.id === waits.approvalId; }))} mine={mayDecide(props.role, need(), read())} where={props.where}>
                  <Body workspaceId={props.workspaceId} role={props.role} record={read()} need={need()} onSelect={props.onSelect} />
                </DecisionFrame>
              </Decided>
            );
          }}
        </Show>
      )}
    </Show>
  );
}

/** A change an agent proposes to the memory, read as the text it will be, for an admin to accept or reject. */
export function MemoryDecision(props: { workspaceId: string; role: Role; proposal: MemoryProposal; /** The goal it was proposed in. */ taskHref?: string | undefined }): JSX.Element {
  const decide = useAction(async (decision: "accept" | "reject") => { await command("memory.decide", { workspaceId: props.workspaceId, proposalId: props.proposal.id, decision }); done(t(decision === "accept" ? "memory.accepted" : "memory.rejected")); });
  return (
    <>
      <h3 class="t-head text-ink" dir="auto">{props.proposal.title}</h3>
      <p class="t-meta text-ink-3" dir="auto">{props.proposal.type}</p>
      <div class="mt-3 max-h-80 overflow-auto rounded-card bg-paper px-4 py-3" tabindex="0" role="region" aria-label={props.proposal.title}><Markdown page text={props.proposal.body} /></div>
      <Failure error={decide.error()} class="mt-3" />
      <Show when={roleAtLeast(props.role, "admin")} fallback={<p class="mt-3 t-text text-ink-2">{t("memory.proposal.admin")}</p>}>
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="solid" theme="blue" size="md" loading={decide.busy()} disabled={offline()} onClick={() => void decide.run("accept")}>{t("memory.accept")}</Button>
          <Button variant="outline" size="md" disabled={offline() || decide.busy()} onClick={() => void decide.run("reject")}>{t("memory.reject")}</Button>
          <Show when={props.taskHref}>{(href) => <A class="link ms-auto t-text" href={href()}>{t("memory.proposal.task")}</A>}</Show>
        </div>
      </Show>
    </>
  );
}
