import { createSignal, For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Attempt, Check, PullRequest, Task } from "@brain/contracts";
import { plainPaths } from "@brain/contracts/came";
import { useQuery } from "../data/api";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { ago, count, dateTime, duration, listed, money, tokens } from "../lib/format";
import { writtenOut } from "../lib/answer";
import { said } from "../lib/said";
import { TaskDecision } from "./Decision";
import { Markdown } from "./Markdown";
import { Answered, Shown } from "./Shown";
import { Verifications } from "./Verifications";
import { Opening } from "./Opening";
import { Keyed } from "../lib/keyed";
import { Failure, Loading } from "./ui/states";
import { Icon } from "./ui/Icon";
import { routeWords } from "../lib/route";

/** The parts of a task's record that its page, its steps and its evidence show alike. */

/** A check in one line: whether it passed, who made it, in which round and with what score. */
export function CheckLine(props: { check: Check; children?: JSX.Element }): JSX.Element {
  return (
    <p class="flex flex-wrap items-center gap-x-2 t-text">
      <span class={`inline-flex items-center gap-1.5 font-semibold ${props.check.pass ? "text-ok" : "text-bad"}`}><Icon name={props.check.pass ? "lucide-badge-check" : "lucide-undo-2"} />{props.check.pass ? t("check.passed") : t("check.sentBack")}</span>
      <span class="text-ink-2">{t(props.check.by.id === "brain" ? "check.byBrain" : props.check.by.kind === "agent" ? "check.byAgent" : "check.byPerson", { name: props.check.by.name, round: props.check.round })}</span>
      <Show when={props.check.score !== null && props.check.by.id !== "brain"}><span class="text-ink-2">{t("check.score", { score: Math.round((props.check.score ?? 0) * 100) })}</span></Show>
      {props.children}
    </p>
  );
}

/** One check: whether it passed, who made it and what they found. */
function CheckRow(props: { check: Check; /** It judged the goal as a whole against what done means. */ whole: boolean }): JSX.Element {
  return (
    <li class="border-b border-rule py-3 last:border-b-0">
      <CheckLine check={props.check}>
        <Show when={props.whole}><span class="rounded-full border border-rule-2 px-2 t-meta font-medium text-ink-2">{t("check.whole")}</span></Show>
        <span class="ms-auto t-meta text-ink-3">{dateTime(props.check.at)}</span>
      </CheckLine>
      {/* The findings of a check that ran something say what its rows say. */}
      <Show when={props.check.verification} fallback={<Show when={props.check.findings}><Markdown text={props.check.findings} breaks={props.check.by.kind === "person"} class="mt-2" /></Show>}>{(rows) => <Verifications rows={rows()} />}</Show>
    </li>
  );
}

/** The checks of some tasks of a record, oldest first; `taskId` is the goal, whose own checks judge all of it. */
export function CheckList(props: { checks: readonly Check[]; record: Task }): JSX.Element {
  return <ul><Keyed each={props.checks} by={(check) => check.id}>{(check) => <CheckRow check={check()} whole={props.record.outcome !== null && check().taskId === props.record.id} />}</Keyed></ul>;
}

/** How many rows a long table shows before the person asks for the rest. */
const RUNS_SHOWN = 20;

/** What a record too long to be listed whole leaves out, in words; nothing for any other. */
export function LeftOut(props: { record: Pick<Task, "omitted">; class?: string }): JSX.Element {
  const left = (): string[] => {
    const omitted = props.record.omitted;
    if (!omitted) return [];
    return LEFT_OUT.flatMap(([part, words]) => (omitted[part] > 0 ? [tn(words, omitted[part], { n: count(omitted[part]) })] : []));
  };
  return <Show when={left().length > 0}><p class={`t-meta text-ink-3 ${props.class ?? ""}`} data-testid="left-out">{t("record.leftOut", { what: listed(left()) })}</p></Show>;
}
const LEFT_OUT = [["attempts", "record.runs"], ["toolCalls", "record.calls"], ["checks", "record.checks"], ["approvals", "record.approvals"], ["artifacts", "record.files"], ["notes", "record.notes"]] as const;

/** Every attempt, as a table: what it was, on what, how it ended, what it read and wrote, and what it cost. `earlier` counts those before them. */
export function RunsTable(props: { attempts: readonly Attempt[]; earlier?: number | undefined }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const shown = (): readonly Attempt[] => (all() ? props.attempts : props.attempts.slice(-RUNS_SHOWN));
  const first = (): number => props.attempts.length - shown().length;
  return (
    <div class="flex flex-col items-start gap-2">
      <Show when={props.attempts.some((attempt) => !attempt.priced)}><p class="t-text text-ink-2">{t("task.cost.unpriced")}</p></Show>
      {/* Where the place is narrow (a phone, a step's sheet) each run is a block, so nothing is cut and nothing scrolls sideways; the roles keep it a table. */}
      <div class="runs w-full">
        <table class="w-full t-text" role="table" aria-label={t("task.cost.runs", { n: props.attempts.length })}>
          <tbody role="rowgroup">
            <For each={shown()}>
              {(attempt, index) => (
                <tr class="border-b border-rule last:border-b-0" role="row">
                  <td role="cell" class="py-1.5 pe-3 font-medium text-ink">{t("task.run", { n: (props.earlier ?? 0) + first() + index() + 1 })}</td>
                  <td role="cell" class="py-1.5 pe-3 text-ink-2">{t(`attempt.kind.${attempt.verify ? "verify" : attempt.replan ? "replan" : attempt.kind}`)}<Show when={!attempt.verify}>, <bdi>{attempt.agent}</bdi></Show></td>
                  <td role="cell" class="py-1.5 pe-3 text-ink-3">{attempt.verify ? t("attempt.noModel") : <bdi>{[attempt.engine, attempt.model].filter(Boolean).join(", ")}</bdi>}</td>
                  <td role="cell" class="py-1.5 pe-3 text-ink-3">{attempt.yield ? t(`yield.${attempt.yield}`) : t(`attempt.state.${attempt.state}`)}<Show when={attempt.startedAt && attempt.finishedAt}> ({duration((attempt.finishedAt ?? 0) - (attempt.startedAt ?? 0))})</Show></td>
                  <td role="cell" class="py-1.5 pe-3 text-ink-3">{tokens(attempt.usage)}</td>
                  <td role="cell" class="py-1.5 text-end tabular text-ink">{attempt.priced ? money(attempt.usage.microUsd) : t("cost.unpriced")}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <Show when={first() > 0}><Button variant="ghost" size="sm" onClick={() => setAll(true)}>{t("evidence.more", { n: first() })}</Button></Show>
      {/* Why each routed run was given its model: under the table, where a sentence can wrap. */}
      <Show when={shown().some((attempt) => attempt.route)}>
        <ul class="flex flex-col gap-1">
          <For each={shown()}>{(attempt, index) => <Show when={attempt.route}>{(route) => <li class="t-meta text-ink-2" data-testid="route-why"><span class="font-medium text-ink">{t("task.run", { n: (props.earlier ?? 0) + first() + index() + 1 })}</span> · {routeWords(route())}</li>}</Show>}</For>
        </ul>
      </Show>
    </div>
  );
}

export function PullList(props: { pulls: readonly PullRequest[] }): JSX.Element {
  return (
    <ul class="flex flex-col gap-1">
      <For each={props.pulls}>{(pull) => <li class="flex flex-wrap items-center gap-x-3 gap-y-1 t-text"><Icon name="lucide-git-pull-request" class="size-4 text-ink-3" /><a class="link" href={pull.url} target="_blank" rel="noreferrer noopener">{t("task.pullRequest", { number: pull.number, project: pull.project })}</a><span class="t-meta text-ink-3">{pull.state}, {ago(pull.at)}</span></li>}</For>
    </ul>
  );
}

/** What looks into a failed task: its heal task's progress and analysis, and the fix or the question that waits for a person, decided where it is shown. */
function Healing(props: { heal: NonNullable<Task["heal"]> }): JSX.Element {
  const place = usePlace();
  const heal = useQuery("task.get", () => ({ workspaceId: place.id(), taskId: props.heal.taskId, view: "summary" }));
  return (
    <div class="mt-4 flex flex-col gap-3" role="group" aria-label={t("heal.title")}>
      <p class="t-text font-semibold text-ink-2">{t("heal.title")}</p>
      <Show when={heal.data()} fallback={<Show when={heal.error()} fallback={<Loading />}><Failure error={heal.error()} retry={heal.refetch} /></Show>}>
        {(healing) => (<>
          <Show when={["waiting", "ready", "running"].includes(healing().state)}><p class="t-text text-ink-2">{t("heal.running")}</p></Show>
          <Show when={healing().needs}><TaskDecision workspaceId={place.id()} role={place.summary().role} task={healing()} onSelect={() => undefined} /></Show>
          <Show when={healing().state === "done" && healing().result}><div class="rounded-card bg-paper px-4 py-3"><Markdown text={healing().result ?? ""} /></div></Show>
          <Show when={healing().state === "failed" || healing().state === "stopped"}><p class="t-text text-ink-2">{t("heal.ended")}</p></Show>
          <p class="t-text"><A href={place.to(`/tasks/${healing().id}`)} class="link">{t("heal.open")}</A></p>
        </>)}
      </Show>
    </div>
  );
}

/** The heading of what a task came to, by how it ended. */
export const resultTitle = (task: Pick<Task, "state">): string => (task.state === "failed" ? t("task.failed") : task.state === "stopped" ? t("task.stopped.why") : t("task.result"));

/** Whether there is anything to say of what a task came to. */
export const hasResult = (task: Pick<Task, "state" | "result" | "output">): boolean => task.result !== null || task.output !== null || task.state === "failed";

/** What a task came to: its result, that it was skipped, or why it failed with what looks into that. */
export function ResultText(props: { task: Task; /** Long words are cut after their opening; a card, a proposed fix and its decision never are. */ brief?: boolean }): JSX.Element {
  const task = (): Task => props.task;
  const skipped = (): boolean => task().state === "done" && task().result === "skipped";
  /** The result is only the step's answer written out: the card shows it, and the words would repeat it. */
  const answerOnly = (): boolean => task().state === "done" && writtenOut(task().result, task().output);
  /** A result that may be the data of a card (the answer of a step, passed up to its goal): the cards decide, and the words are shown if it fits none. */
  const looksLikeData = (): boolean => task().state === "done" && task().output === null && typeof task().result === "string" && /^\s*[[{]/u.test(task().result as string);
  const cut = (text: JSX.Element): JSX.Element => (props.brief ? <Opening>{text}</Opening> : text);
  const words = (): JSX.Element => cut(<Markdown page titled={[resultTitle(task()), "Result"]} text={plainPaths(task().state === "stopped" ? said(task().result ?? "") : task().result ?? "")} />);
  const why = (): string => task().result ?? task().attempts.filter((attempt) => attempt.taskId === task().id && attempt.failure).at(-1)?.failure?.detail ?? task().attempts.at(-1)?.failure?.detail ?? t("task.failed.unknown");
  return (
    <Show when={!skipped()} fallback={<p class="t-text text-ink-2">{t("task.skipped")}</p>}>
      <Show when={task().state === "failed"} fallback={
        <>
          <Show when={task().state === "done" && task().sampledOut !== undefined}>
            <p class="rounded-card bg-sheet px-4 py-2 t-text text-ink-2" data-testid="sampled-out">{t("task.sampled", { percent: task().sampledOut ?? 0 })}</p>
          </Show>
          <Show when={!answerOnly()}>
            <Show when={looksLikeData()} fallback={words()}><Shown text={task().result ?? ""} otherwise={words()} /></Show>
          </Show>
          <Show when={task().output !== null && task().state === "done" ? task().output : null}>
            {(output) => <section class="flex flex-col gap-2" aria-label={t("cards.answer")} data-testid="step-answer"><Show when={!answerOnly()}><h3 class="t-meta font-semibold text-ink-3">{t("cards.answer")}</h3></Show><Answered value={output()} play={task().play} step={task().stepId} /></section>}
          </Show>
        </>}>
        {cut(<p class="whitespace-pre-wrap break-words rounded-card bg-bad-soft px-4 py-3 t-text text-bad" dir="auto">{said(why())}</p>)}
        <Show when={task().heal}>{(heal) => <Healing heal={heal()} />}</Show>
      </Show>
    </Show>
  );
}

/** Said where a task was closed because a newer identical one made it useless, with the way to that one. */
export function Superseded(props: { task: Task }): JSX.Element {
  const place = usePlace();
  return (
    <Show when={props.task.supersededBy}>
      {(newer) => (
        <p class="rounded-card bg-paper px-4 py-3 t-text text-ink-2" role="note" data-superseded>
          {tn(`task.superseded.${newer().state}`, newer().hours, { when: dateTime(newer().at) })}{" "}
          <A href={`${place.to(`/tasks/${newer().rootId}`)}${newer().taskId === newer().rootId ? "" : `?link=${newer().taskId}`}`} class="link">{t("task.superseded.open")}</A>
        </p>
      )}
    </Show>
  );
}
