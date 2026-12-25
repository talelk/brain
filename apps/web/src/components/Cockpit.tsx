import { createMemo, createSignal, For, lazy, Match, Show, Suspense, Switch, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { Note, SubtaskSummary, Task, Approval } from "@brain/contracts";
import { cameOf, plainPaths, resultFiles, reviewsOf } from "@brain/contracts/came";
import { artifactUrl, command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { human, t, tn } from "../i18n";
import { useNow } from "../lib/clock";
import { bytes, costOf, count, dateTime, deedText, duration, isolate, money, quoted, sentenceStart, shortHash, spentSentence, titleOf, tokens } from "../lib/format";
import { Ago } from "./ui/Ago";
import { activeMs, hasEnded, headlineOf, judgesResult, lastDeed, leafSteps, needsOf, nowOf, replanning, segmentOf, paintOf, stepsOf, STRIPED_FROM, tally, underWay, type Step } from "../lib/progress";
import { goalName, said } from "../lib/said";
import { CameFiles, Reviewed } from "./Came";
import { Opening } from "./Opening";
import { KeepCaseButton } from "./Controls";
import { TaskDecision } from "./Decision";
import { GoalLimits } from "./GoalLimits";
import { GoalText } from "./GoalText";
import { GoalDocuments } from "./GoalDocuments";
import { DownloadHandoff } from "./HandOver";
import { EvaluationCard, ReplayNote, reportSentence } from "./Evaluation";
import { LimitNotice, QueuedNotice } from "./Limits";
import { OutcomePanel } from "./Outcome";
import { ProgressNote } from "./Progress";
import { ProofCard } from "./Proof";
import { hasResult, LeftOut, PullList, ResultText, resultTitle, RunsTable, Superseded } from "./Records";
import { SavedProgress } from "./SavedProgress";
import { UnknownCalls } from "./UnknownCalls";
import { Waiting } from "./Waiting";
import { askedText } from "./bits";
import { Keyed } from "../lib/keyed";
import { segmentCounts, segmentWords, StepGroups } from "./StepGroups";
import { ChangePreview } from "./ChangePreview";
import { Disclosure } from "./ui/Disclosure";
import { Bubble, Turn } from "./ui/Thread";
import { Failure, Loading } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";
import { directingRole, mayDecide } from "../lib/model";

/**
 * The summary of a goal (docs/model.md, "The page of a goal"): how it stands, what waits for a person, what came of it, what Brain
 * understood, its steps, what was said on the way and the details, with what it costs and holds beside them.
 */

/** A part of the reading column, under its own heading. */
const Part = (props: { title: string; aside?: JSX.Element; children: JSX.Element; testid?: string; /** The turn's role says it: the heading is for a screen reader. */ bare?: boolean }): JSX.Element => (
  <section class="min-w-0" aria-label={props.title} data-testid={props.testid}>
    <div class={props.bare ? "sr-only" : "mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"}><h2 class="t-text font-semibold text-ink">{props.title}</h2><Show when={props.aside}><span class="t-meta text-ink-3">{props.aside}</span></Show></div>
    {props.children}
  </section>
);

/** Whether the person can take one of the decisions that wait anywhere in the goal. */
function useMine(record: () => Task): () => boolean {
  const place = usePlace();
  return () => needsOf(record()).some((task) => task.needs && mayDecide(place.summary().role, task.needs, record()));
}

// --- the head: how the goal stands ---

/** One segment for each step, in the order they run; the words say the same. A long goal's bar is one element painted in stripes, with no shape besides the colour: its words and the counts beside the tabs say the rest. `others`: what waits is not the reader's to decide. */
function Bar(props: { steps: readonly Step[]; others: boolean }): JSX.Element {
  const words = (): string => segmentWords(props.steps);
  const paint = (): JSX.CSSProperties | undefined => { if (props.steps.length < STRIPED_FROM) return undefined; const one = paintOf(props.steps.map((step) => segmentOf(step.state))); return { "background-image": one.image, "background-size": one.size, "background-position": one.position }; };
  return (
    <div class="segments" role="img" aria-label={t("goal.bar", { steps: words() })} title={words()} data-testid="goal-bar" data-others={props.others ? "" : undefined} data-striped={props.steps.length >= STRIPED_FROM ? "" : undefined}
      style={paint()}>
      <Show when={props.steps.length < STRIPED_FROM}><For each={props.steps}>{(step) => <i data-segment={segmentOf(step.state)} class={segmentOf(step.state) === "working" ? "working" : undefined} />}</For></Show>
    </div>
  );
}

/** How many steps stand where, beside the tabs: the words of the bar, the same on every view of a goal. */
export function StepCounts(props: { record: Task }): JSX.Element {
  const steps = createMemo(() => leafSteps(props.record));
  return (
    <Show when={steps().length > 1}>
      <p class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 t-meta text-ink-3" data-testid="step-counts">
        <For each={segmentCounts(steps())}>{(one) => <span class={one.segment === "needs" ? "font-medium text-needs-text" : one.segment === "failed" ? "font-medium text-bad" : ""}>{one.words}</span>}</For>
      </p>
    </Show>
  );
}

/** What the agents under way say and do, whose code comes when a goal has work under way. */
const Transcript = lazy(async () => ({ default: (await import("./Transcript")).Transcript }));

/** One sentence on how the goal stands, the bar of its steps, and what holds it. */
export function GoalStatus(props: { record: Task }): JSX.Element {
  const now = useNow(1000);
  const mine = useMine(() => props.record);
  const steps = createMemo(() => leafSteps(props.record));
  const headline = () => headlineOf(props.record, mine());
  const sentence = (): string => {
    if (props.record.evaluation === "run" && props.record.report) return reportSentence(props.record.report);
    const counted = tally(steps());
    const first = headline() === "finishing" ? tn("goal.status.finishing", underWay(props.record).length) : t(`goal.status.${headline() as Exclude<ReturnType<typeof headline>, "finishing">}`);
    return [
      first,
      ...(counted.total > 0 ? [tn("goal.checked", counted.total, { verified: counted.verified })] : []),
    ].join(" ");
  };
  /** What it cost and how long it worked: beside the headline, not announced anew with every second. */
  const spent = (): string | undefined => {
    if (props.record.evaluation === "run" && props.record.report) return undefined;
    const active = activeMs(props.record, now());
    return spentSentence({ microUsd: props.record.usage.microUsd, unpriced: props.record.unpriced }, active >= 1000 ? duration(active) : undefined);
  };
  const tone = (): string => ({ needs: "text-needs-text", failed: "text-bad", verified: "text-ok" } as Partial<Record<ReturnType<typeof headline>, string>>)[headline()] ?? "text-ink";
  const doingNow = (): string | undefined => {
    const doing = nowOf(props.record);
    if (!doing) return undefined;
    const what = [...(doing.step ? [isolate(titleOf(doing.step))] : []), isolate(doing.verify ? t("attempt.kind.verify") : doing.agent), ...(doing.deed ? [deedText(doing.deed)] : [])].join(" · ");
    return [t("goal.now", { what }), ...(doing.more > 0 ? [tn("goal.now.more", doing.more)] : [])].join(" ");
  };
  return (
    <div class="flex flex-col gap-3">
      <p class={`t-read font-medium ${tone()}`} data-testid="goal-status" data-headline={headline()}><span role="status">{sentence()}</span><Show when={spent()}>{(line) => <> <span>{line()}</span></>}</Show></p>
      <Show when={steps().length > 0}><Bar steps={steps()} others={!mine()} /></Show>
      <Show when={doingNow()}>{(line) => <p class="flex items-start gap-2 t-text text-ink-2" data-testid="goal-now"><Icon name="lucide-circle-dot" class="working mt-0.5 size-4 shrink-0 text-accent-text" /><span class="min-w-0 break-words">{line()}</span></p>}</Show>
      <Waiting task={props.record} />
      <Superseded task={props.record} />
    </div>
  );
}

/** What the agents said and did, as a turn of the thread: their words as they are written, their calls as panels, read from the record. */
function AsItWorks(props: { record: Task }): JSX.Element {
  /** Whether work has run under this goal: its words are read from the record, collapsed to the result once the run ended. */
  const worked = (): boolean => props.record.attempts.some((attempt) => attempt.kind === "work" || attempt.kind === "plan");
  const running = (): boolean => props.record.attempts.some((attempt) => (attempt.kind === "work" || attempt.kind === "plan") && attempt.state === "running");
  return (
    <Show when={worked()}>
      <Turn role="tool">
        <Disclosure id="said" initial={running()} summary={t("said.title")} class="goal-live w-full">
          <Suspense fallback={<Loading shape="lines" />}><Transcript record={props.record} /></Suspense>
        </Disclosure>
      </Turn>
    </Show>
  );
}

// --- the side: what it costs and holds ---

const Cell = (props: { label: string; value: string; note?: string | undefined }): JSX.Element => (
  <div class="min-w-0 rounded-card border border-rule bg-sheet px-4 py-3 max-sm:flex max-sm:items-baseline max-sm:gap-1.5 max-sm:rounded-none max-sm:border-0 max-sm:bg-transparent max-sm:p-0">
    <p class="t-meta font-medium text-ink-3">{props.label}</p>
    <p class="t-head tabular text-ink max-sm:t-text max-sm:font-semibold">{sentenceStart(props.value)}</p>
    <Show when={props.note}>{(note) => <p class="t-meta text-ink-3 max-sm:hidden">{sentenceStart(note())}</p>}</Show>
  </div>
);

/**
 * Cost and time, on every view of a goal; and with `more`, its limits, what it leaves behind and when its progress was last saved: in a rail
 * beside the column where there is room, else cost and time above it and the rest after it.
 */
export function GoalRail(props: { record: Task; more: boolean; /** The proof stands in the side panel of the thread; the evidence view holds it itself. */ proof: boolean }): JSX.Element {
  const now = useNow(1000);
  const mine = useMine(() => props.record);
  /** What work under way has left so far: once it has ended, or waits for this person's verdict, this leads the page. */
  const files = () => (hasEnded(props.record) || (mine() && needsOf(props.record).some((need) => need.needs?.kind === "check")) ? [] : (() => { const came = cameOf(props.record); return [...came.asked, ...came.more, ...came.working]; })());
  /** What a run used is what its replays did; its own goal does no work. */
  const run = () => (props.record.evaluation === "run" ? props.record.report : null);
  const since = (): number => (props.record.finishedAt ?? now()) - props.record.createdAt;
  /** "< 1 s" where a card is too narrow for a phrase; a caption that would say the same as the value is left out. */
  const brief = (ms: number): string => (ms > 0 && ms < 1000 ? t("time.underSecond.short") : duration(ms));
  const elapsed = (): string | undefined => (since() < 1000 && activeMs(props.record, now()) < 1000 ? undefined : t(props.record.finishedAt === null ? "goal.time.elapsed" : "goal.time.took", { time: duration(since()) }));
  /** What the goal cost, of work that says nothing of a price: how much it used instead. */
  const cost = (): { label?: string; value: string; note: string | undefined } => {
    const { unpriced, usage } = props.record;
    if (!unpriced) return { value: money(usage.microUsd), note: undefined };
    if (usage.microUsd <= 0) return { label: t("goal.limit.goal.tokens"), value: count(usage.inputTokens + usage.outputTokens), note: undefined };
    // Under a cent the note alone says that not all of it is priced: "at least under" would say nothing.
    return { value: usage.microUsd < 10_000 ? money(usage.microUsd) : costOf({ microUsd: usage.microUsd, unpriced }), note: t("goal.cost.unpriced") };
  };
  return (
    <>
      <div class="goal-stats grid grid-cols-2 gap-3 max-sm:flex max-sm:flex-wrap max-sm:gap-x-5 max-sm:gap-y-0">
        <Show when={run()} fallback={<>
          <Cell label={cost().label ?? t("task.cost")} value={cost().value} note={cost().note} />
          <Cell label={t("goal.time")} value={brief(activeMs(props.record, now()))} note={elapsed()} />
        </>}>
          {(report) => <>
            <Cell label={t("task.cost")} value={report().microUsd === 0 && report().tokens > 0 ? t("cost.unpriced.head") : money(report().microUsd)} note={t("goal.cost.replays", { tokens: count(report().tokens) })} />
            <Cell label={t("goal.time.run")} value={brief(since())} note={since() < 1000 ? undefined : t(props.record.finishedAt === null ? "goal.time.run.since" : "goal.time.run.took")} />
          </>}
        </Show>
      </div>
      <Show when={props.more && !run()}>
      <div class="goal-more flex flex-col gap-4">
      {/* The proof is a side panel: a summary beside the thread, whole when asked for. */}
      <Show when={props.proof ? props.record.proof : undefined}>{(proof) => <div class="@container"><ProofCard task={props.record} proof={proof()} /></div>}</Show>
      <GoalLimits task={props.record} />
      <Show when={files().length > 0 || (!hasEnded(props.record) && props.record.pullRequests.length > 0)}>
        <section aria-label={t("goal.deliverables")} class="rounded-card border border-rule bg-sheet px-4 py-3" data-testid="goal-deliverables">
          <h2 class="mb-1.5 t-text font-semibold text-ink-2">{t("goal.deliverables")}</h2>
          <ul class="flex flex-col gap-1">
            {/* A long goal shows the files asked for first. */}
            <For each={files().slice(0, 8)}>
              {(file) => (
                <li class="flex items-center gap-2 t-text">
                  <Icon name="lucide-file-down" class="size-4 shrink-0 text-ink-3" />
                  {/* The folder is cut before the name: `pages/a-long-report/page-1.png` and `…/page-2.png` stay two files. */}
                  <a class="link t-code code-ltr flex min-w-0" dir="ltr" title={file.name} href={artifactUrl(file.digest)} download={file.name.split("/").at(-1)}><span class="min-w-0 shrink-[999] truncate">{file.name.slice(0, file.name.lastIndexOf("/") + 1)}</span><span class="min-w-0 truncate">{file.name.slice(file.name.lastIndexOf("/") + 1)}</span></a>
                  <span class="ms-auto whitespace-nowrap t-meta text-ink-3">{bytes(file.bytes)}</span>
                </li>
              )}
            </For>
          </ul>
          <Show when={files().length > 8}><p class="mt-1 t-meta text-ink-3">{tn("goal.deliverables.more", files().length - 8)}</p></Show>
          <Show when={props.record.pullRequests.length > 0}><div class={files().length > 0 ? "mt-2" : ""}><PullList pulls={props.record.pullRequests} /></div></Show>
        </section>
      </Show>
      <Show when={!hasEnded(props.record)}><SavedProgress task={props.record} /></Show>
      </div>
      </Show>
    </>
  );
}

// --- the reading column ---

/** What waits for a person anywhere in the goal, the longest waiting first, each decided here. */
function Needs(props: { record: Task; onSelect: (id: string) => void }): JSX.Element {
  const place = usePlace();
  const mine = useMine(() => props.record);
  return (
      <Part title={t(mine() ? "goal.needs" : "goal.needs.others")} testid="goal-needs" bare>
        <ul class="flex flex-col gap-4">
          <Keyed each={needsOf(props.record)} by={(task) => task.id}>
            {(task) => (
              <li>
                <TaskDecision workspaceId={place.id()} role={place.summary().role} task={task()} onSelect={props.onSelect}
                  where={<Show when={task().id !== props.record.id}>
                    <span class="ms-auto flex min-w-0 items-baseline gap-1.5 t-meta text-ink-2">
                      <Show when={task().title !== props.record.title} fallback={<button type="button" class="link t-text" onClick={() => props.onSelect(task().id)}>{t("goal.needs.step")}</button>}>
                        <span class="shrink-0">{t("goal.needs.at")}</span>
                        <button type="button" class="link min-w-0 truncate t-text" dir="auto" onClick={() => props.onSelect(task().id)}>{titleOf(task() as SubtaskSummary)}</button>
                      </Show>
                    </span>
                  </Show>} />
              </li>
            )}
          </Keyed>
        </ul>
      </Part>
  );
}

/** The changes of the workspace's files a person approved and Brain made in this goal, oldest first. */
const madeOf = (record: Task): Approval[] => record.approvals.filter((approval) => approval.tool === "workspace.fix" && approval.applied !== undefined);

/** What was changed: the preview the person approved, each thing with the way to it. */
function Changes(props: { record: Task }): JSX.Element {
  return (
    <Show when={madeOf(props.record).length > 0}>
      <Part title={t("goal.changes")} testid="goal-changes">
        <Keyed each={madeOf(props.record)} by={(approval) => approval.id}>
          {(approval) => (
            <div class="flex flex-col gap-3">
              <p class="flex items-start gap-2 t-text text-ink-2">
                <Icon name="lucide-circle-check" class="mt-0.5 size-4 shrink-0 text-ok" />
                <span>{approval().rule ? t("goal.changes.rule", { when: dateTime(approval().applied?.at ?? 0) }) : approval().decidedBy ? t("goal.changes.by", { name: isolate(approval().decidedBy?.name ?? ""), when: dateTime(approval().applied?.at ?? 0) }) : t("goal.changes.standing", { when: dateTime(approval().applied?.at ?? 0) })}</span>
              </p>
              <ChangePreview approval={approval()} made />
            </div>
          )}
        </Keyed>
      </Part>
    </Show>
  );
}

/** What came of a goal: the file that was asked for, the verdict of its last review, and what the agent says of it. A result that is being judged is shown in the decision. */
function Result(props: { record: Task }): JSX.Element {
  const place = usePlace();
  const kept = (): boolean => resultFiles(props.record).length > 0;
  const judged = (): boolean => place.can(directingRole(props.record)) && judgesResult(props.record.needs);
  const part = "border-t border-rule pt-4 first:border-t-0 first:pt-0";
  const words = (): JSX.Element => <Show when={hasResult(props.record)}><div class={part}><ResultText task={props.record} brief /></div></Show>;
  return (
    <Show when={(hasResult(props.record) || kept() || props.record.pullRequests.length > 0) && !judged()}>
      {/* Where a change was made, what the agent wrote before it was approved is its proposal, no result of the change. */}
      <Part title={props.record.state === "done" && madeOf(props.record).length > 0 ? t("goal.proposal") : hasResult(props.record) ? resultTitle(props.record) : t("task.result")} testid="goal-result" bare={props.record.state === "done" && madeOf(props.record).length === 0}>
        <div class="flex flex-col gap-4 rounded-card border border-rule bg-sheet p-4 sm:p-5">
          {/* Why it failed is the first thing to know of a goal that did. */}
          <Show when={props.record.state === "failed"}>{words()}</Show>
          <Show when={kept()}><div class={part}><CameFiles record={props.record} open /></div></Show>
          <Show when={reviewsOf(props.record).length > 0}><div class={part}><Reviewed record={props.record} /></div></Show>
          <Show when={props.record.state !== "failed"}>{words()}</Show>
          <Show when={props.record.pullRequests.length > 0}><div class={part}><PullList pulls={props.record.pullRequests} /></div></Show>
        </div>
      </Part>
    </Show>
  );
}

/** For a goal that succeeded and that Brain writes down as a skill: where that stands, and the way to it. */
function Learned(props: { record: Task }): JSX.Element {
  const place = usePlace();
  /** Nothing is said of a learning goal that ended without coming to anything. */
  const learned = () => { const found = props.record.learned; return found && found.state !== "failed" && found.state !== "stopped" ? found : undefined; };
  return (
    <Show when={learned()}>
      {(found) => (
        <Turn role="brain">
          <p class="flex items-start gap-3 rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink" data-testid="goal-learned">
            <Icon name="lucide-graduation-cap" class="mt-0.5 size-4 shrink-0 text-accent-text" />
            <A class="link" href={place.to(`/tasks/${found().taskId}`)}>{t(found().state === "needs_you" ? "learn.proposes" : found().state === "done" ? "learn.done" : "learn.looking")}</A>
          </p>
        </Turn>
      )}
    </Show>
  );
}

/** The goal in the words it was given, what the planner made of it, and what must be true when it is done. */
function Understood(props: { record: Task }): JSX.Element {
  const place = usePlace();
  const record = (): Task => props.record;
  /** A plan that waits to be confirmed is read, with what done means, where it is confirmed: by those who can confirm it. A change of a plan shows only what changes, so these stay here. */
  const waiting = (): boolean => { const need = record().needs; return need?.kind === "confirm-plan" && !need.replan && place.can(directingRole(record())); };
  /** What done means is said of a goal whose work is that of its sub-tasks. */
  const editable = (): boolean => !hasEnded(record()) && record().agent === null && place.can(directingRole(record()));
  const outcomeShown = (): boolean => !waiting() && (record().outcome !== null || (editable() && record().heals === undefined && record().learns === undefined));
  /** The words asked. Of a Play nobody gave other words: what the person gave it, each named when there are several, and without any the Play's own description in the page's language. */
  const asked = (): string => {
    const spec = record().play === null ? undefined : place.brief.data()?.snapshot.plays[record().play as string];
    if (!spec || (spec.description || spec.title) !== record().goal) return record().goal;
    const given = Object.entries(record().inputs ?? {}).filter(([, value]) => typeof value !== "string" || value.trim() !== "").map(([name, value]) => [human(spec.translations, ["inputs", name, "description"], spec.inputs[name]?.description || name), typeof value === "string" ? value : JSON.stringify(value)] as const);
    return given.length === 0 ? human(spec.translations, ["description"], record().goal) : given.length === 1 ? given[0]?.[1] ?? "" : given.map(([name, value]) => `${name}\n${value}`).join("\n\n");
  };
  /** Whether the planner made anything of the words that is not the words themselves. */
  const reading = (): boolean => record().heals !== undefined || record().learns !== undefined || !!record().settings.when || (!waiting() && !!record().plan?.summary) || (record().plan?.moved.length ?? 0) > 0 || outcomeShown();
  return (
    <>
    <Turn role="you" aside={<>{record().createdByName ? isolate(record().createdByName ?? "") : ""} <Ago at={record().createdAt} /></>}>
      <Bubble testid="goal-asked"><GoalText text={asked()} breaks plain /></Bubble>
    </Turn>
    <GoalDocuments record={record()} />
    <Show when={reading()}>
    <Turn role="brain">
    <Part title={t("goal.understood")} testid="goal-understood">
      <div class="flex flex-col gap-4 rounded-card border border-rule bg-sheet p-4 sm:p-5">
        <Show when={record().heals}>{(failed) => <p class="t-text text-ink-2">{t("heal.for")} <A href={`${place.to(`/tasks/${failed().rootId}`)}?link=${failed().id}`} class="link"><bdi>{failed().title}</bdi></A></p>}</Show>
        <Show when={record().learns}>{(source) => <p class="t-text text-ink-2">{t("learn.from")} <A href={place.to(`/tasks/${source().id}`)} class="link"><bdi>{source().title}</bdi></A></p>}</Show>
        <Show when={record().settings.when}><p class="t-meta text-ink-3">{t("task.when", { when: record().settings.when ?? "" })}</p></Show>
        <Show when={!waiting() && record().plan?.summary}>
          <div data-testid="goal-plan">
            <h3 class="mb-1 t-meta font-semibold text-ink-3">{t("goal.plan")}</h3>
            <p class="t-read text-ink" dir="auto">{record().plan?.summary}</p>
          </div>
        </Show>
        <Show when={(record().plan?.moved.length ?? 0) > 0}>
          <div class="flex gap-2 t-text text-ink-2" data-testid="goal-moved">
            <Icon name="lucide-replace" class="mt-0.5 size-4 shrink-0 text-ink-3" />
            <div><p>{t("goal.plan.moved")}</p><ul class="list-disc ps-5"><For each={record().plan?.moved ?? []}>{(line) => <li><bdi>{said(line)}</bdi></li>}</For></ul></div>
          </div>
        </Show>
        <Show when={outcomeShown()}>
          <section aria-label={t("outcome.title")} class="border-t border-rule pt-4 first:border-t-0 first:pt-0">
            <h3 class="mb-2 t-text font-semibold text-ink">{t("outcome.title")}</h3>
            <Show when={record().outcome} fallback={<Disclosure summary={t("outcome.open")}><OutcomePanel task={record()} editable={editable()} /></Disclosure>}><OutcomePanel task={record()} editable={editable()} /></Show>
          </section>
        </Show>
      </div>
    </Part>
    </Turn>
    </Show>
    </>
  );
}

const STEP_ICON: Record<Step["state"], { icon: string; tone: string }> = {
  verified: { icon: "lucide-badge-check", tone: "text-ok" }, done: { icon: "lucide-circle-check", tone: "text-ink" }, skipped: { icon: "lucide-circle-slash-2", tone: "text-ink-3" },
  working: { icon: "lucide-circle-dot", tone: "text-accent-text" }, queued: { icon: "lucide-circle-dot-dashed", tone: "text-ink-2" }, waiting: { icon: "lucide-circle-dashed", tone: "text-ink-3" }, outside: { icon: "lucide-moon", tone: "text-ink-2" },
  paused: { icon: "lucide-circle-pause", tone: "text-ink-3" }, needs: { icon: "lucide-circle-alert", tone: "text-needs-text" }, failed: { icon: "lucide-circle-x", tone: "text-bad" }, stopped: { icon: "lucide-circle-stop", tone: "text-ink-3" },
};

/** The word of a step's state and what says more of it: who checked it, who works on it and at what, what it waits for or why it failed. */
function stepWords(step: Step, now: number, mine: boolean, approvals: readonly Approval[]): { word: string; more: string } {
  const task = step.task;
  const agent = task.agent ?? "";
  if (step.state === "verified") return { word: t("step.verified"), more: t("step.checkedBy", { name: step.checkedBy?.name ?? "" }) };
  if (step.state === "working") {
    const working = step.working;
    if (!working) return { word: t("step.working"), more: agent };
    const word = t(working.kind === "check" ? "step.checking" : "step.working");
    return { word, more: [working.verify ? t("attempt.kind.verify") : working.agent, ...(working.doing ? [deedText(working.doing)] : []), duration(now - working.since)].join(" · ") };
  }
  if (step.state === "waiting") return { word: t("step.waiting"), more: step.after.length > 0 ? t("step.waitingFor", { names: step.after.map((other) => titleOf(other as SubtaskSummary)).join(", ") }) : agent };
  if (step.state === "outside" && step.outside) return { word: t("step.waiting"), more: t("step.outside.for", { why: isolate(quoted(step.outside.why)), until: dateTime(step.outside.until) }) };
  if (step.state === "needs") return { word: t(mine ? "step.needs" : "state.others"), more: askedText(task, approvals.find((entry) => task.needs?.kind === "approval" && entry.id === task.needs.approvalId)) };
  if (step.state === "failed") return { word: t("step.failed"), more: step.reason ? said(step.reason.split("\n")[0] ?? "") : agent };
  return { word: t(`step.${step.state === "outside" ? "waiting" : step.state}`), more: agent };
}

function Row(props: { step: Step; /** The step is the goal itself, which is named as the goal is. */ goal: string | undefined; now: number; approvals: readonly Approval[]; onSelect: (id: string) => void }): JSX.Element {
  const place = usePlace();
  const step = (): Step => props.step;
  const directs = (): boolean => place.can(directingRole(step().task));
  const words = () => stepWords(step(), props.now, directs(), props.approvals);
  const look = () => (step().state === "needs" && !directs() ? { icon: "lucide-hourglass", tone: "text-ink-2" } : STEP_ICON[step().state]);
  const retry = useAction(async () => { await command("task.retry", { workspaceId: place.id(), taskId: step().task.id }); done(t("toast.retried")); });
  return (
    <li class="border-b border-rule last:border-b-0" data-testid="step" data-state={step().state}>
      <div class="flex items-center gap-2" style={{ "padding-inline-start": `${Math.min(step().depth, 3) * 1.25}rem` }}>
        <button type="button" class="flex min-h-14 min-w-0 flex-1 items-start gap-3 rounded-control px-2 py-2.5 text-start hover:bg-wash" onClick={() => props.onSelect(step().task.id)}>
          <Icon name={look().icon} class={`mt-0.5 size-[1.125rem] shrink-0 ${look().tone} ${step().state === "working" ? "working" : ""}`} />
          <span class="min-w-0 flex-1">
            <span class="page-start block t-read font-medium text-ink [overflow-wrap:anywhere]" dir="auto">{props.goal ?? titleOf(step().task as SubtaskSummary)}</span>
            <span class="flex min-w-0 flex-wrap items-baseline gap-x-2 t-meta">
              <span class={`font-semibold ${look().tone}`}>{words().word}</span>
              <Show when={words().more}><span class={`min-w-0 ${step().state === "failed" ? "line-clamp-2 text-ink-2" : "truncate text-ink-3"}`}><bdi>{words().more}</bdi></span></Show>
              <Show when={step().task.round > 1}><span class="text-ink-3">{t("graph.round", { round: step().task.round })}</span></Show>
            </span>
          </span>
          <Show when={step().task.microUsd > 0}><span class="mt-0.5 shrink-0 t-meta tabular text-ink-3">{costOf(step().task)}</span></Show>
        </button>
        <Show when={step().state === "failed" && directs()}><Button variant="outline" size="sm" iconLeft="lucide-rotate-cw" loading={retry.busy()} disabled={offline()} onClick={() => void retry.run()}>{t("task.retry")}</Button></Show>
      </div>
      <Failure error={retry.error()} class="mb-2" />
    </li>
  );
}

/** The steps of a goal in the order they run, as rows. The goal's own row has no sheet: what it did is its evidence. */
export function StepList(props: { record: Task; onSelect: (id: string) => void; onEvidence: () => void }): JSX.Element {
  const now = useNow(1000);
  const steps = createMemo(() => stepsOf(props.record));
  return (
    <StepGroups steps={steps()} label={t("goal.steps")} class="rounded-card border border-rule bg-sheet px-2" estimate={64}>
      {(step) => <Row approvals={props.record.approvals} step={step()} goal={step().task.id === props.record.id ? goalName(props.record) : undefined} now={now()} onSelect={(id) => (id === props.record.id ? props.onEvidence() : props.onSelect(id))} />}
    </StepGroups>
  );
}

/** Where the steps stand, with what holds work back above them. */
function Progress(props: { record: Task; onSelect: (id: string) => void; onEvidence: () => void }): JSX.Element {
  const steps = createMemo(() => stepsOf(props.record));
  const place = usePlace();
  /** A scheduled checkpoint the reader decides already says where the goal stands, above. */
  const saidAbove = (): boolean => place.can("member") && needsOf(props.record).some((task) => task.needs?.kind === "checkpoint" && task.needs.reason === "scheduled");
  /** The plan being made now: one that waits for a runner says why above, and no planner is at work. */
  const planning = () => (props.record.subtasks.length === 0 && props.record.agent === null && !hasEnded(props.record) ? props.record.attempts.find((attempt) => attempt.kind === "plan" && attempt.state === "running") : undefined);
  return (
    <Turn role="brain">
    <Part title={t("goal.progress")} testid="goal-progress">
      <div class="flex flex-col gap-3">
        <Show when={replanning(props.record)}>
          {(plan) => (
            <p class="flex items-start gap-2 rounded-card border border-accent bg-accent-soft px-4 py-3 t-text text-ink" data-testid="replanning">
              <Icon name="lucide-map" class={`mt-0.5 size-4 shrink-0 text-accent-text ${plan().state === "running" ? "working" : ""}`} />
              <span>{t("replan.working")}<Show when={lastDeed(plan())}>{(action) => <span class="block t-meta text-ink-3"><bdi>{deedText(action())}</bdi></span>}</Show></span>
            </p>
          )}
        </Show>
        <Show when={!hasEnded(props.record) && !saidAbove()}><ProgressNote task={props.record} /></Show>
        <QueuedNotice task={props.record} />
        <LimitNotice task={props.record} />
        <UnknownCalls task={props.record} />
        <Switch>
          <Match when={planning()}>
            {(plan) => (
              <p class="flex items-start gap-2 rounded-card border border-rule bg-sheet px-4 py-3 t-text text-ink-2">
                <Icon name="lucide-map" class={`mt-0.5 size-4 shrink-0 text-accent-text ${plan().state === "running" ? "working" : ""}`} />
                <span>{t("task.planning")}<Show when={lastDeed(plan())}>{(action) => <span class="block t-meta text-ink-3"><bdi>{deedText(action())}</bdi></span>}</Show></span>
              </p>
            )}
          </Match>
          <Match when={steps().length > 0}>
            <StepList record={props.record} onSelect={props.onSelect} onEvidence={props.onEvidence} />
          </Match>
          <Match when={!props.record.queued}><p class="t-text text-ink-3">{t("goal.steps.none")}</p></Match>
        </Switch>
      </div>
    </Part>
    </Turn>
  );
}

const SHOWN = 5;

/** What people told the goal and what its agents noted on the way, the newest first. */
function Activity(props: { notes: readonly Note[] }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const newest = () => [...props.notes].reverse();
  return (
    <Show when={props.notes.length > 0}>
      <Turn role="brain" label={t("thread.notes")}>
      <Part title={t("goal.activity")} aside={t("goal.activity.help")} testid="goal-activity">
        <ul class="flex flex-col gap-3">
          <Keyed each={all() ? newest() : newest().slice(0, SHOWN)} by={(note) => note.id}>
            {(note) => (
              <li class={`t-text ${note().discarded ? "rounded-card border border-dashed border-rule-2 px-3 py-2" : note().direction ? "rounded-card border border-accent bg-accent-soft px-3 py-2" : "px-3"}`}>
                <p class="flex flex-wrap items-center gap-x-2 t-meta text-ink-3">
                  <span class="font-semibold text-ink-2"><bdi>{note().author}</bdi></span>
                  <Show when={note().direction && !note().discarded}><span class="inline-flex items-center gap-1 font-semibold text-accent-text"><Icon name="lucide-navigation" class="size-3" />{t("goal.activity.direction")}</span></Show>
                  <Show when={note().discarded}><span class="inline-flex items-center gap-1 font-semibold text-ink-3"><Icon name="lucide-circle-slash-2" class="size-3" />{t("goal.activity.setAside")}</span></Show>
                  <Ago at={note().at} />
                </p>
                <Opening><p class={`whitespace-pre-wrap break-words ${note().discarded ? "text-ink-3 line-through" : "text-ink"}`} dir="auto">{note().direction ? note().text : plainPaths(said(note().text))}</p></Opening>
              </li>
            )}
          </Keyed>
        </ul>
        <Show when={props.notes.length > SHOWN}><Button variant="ghost" size="sm" class="mt-2" onClick={() => setAll(!all())}>{all() ? t("goal.activity.fewer") : t("goal.activity.all", { n: props.notes.length })}</Button></Show>
      </Part>
      </Turn>
    </Show>
  );
}

/** The second level of a goal: what it ran on, each attempt, and its plan drawn as a graph. */
function Details(props: { record: Task; onPlan: () => void }): JSX.Element {
  return (
    <Disclosure id="goal-details" class="border-t border-rule pt-3">
      <p class="t-meta text-ink-3">{t("task.files", { hash: shortHash(props.record.snapshotDigest) })}</p>
      <Show when={props.record.usage.inputTokens + props.record.usage.outputTokens > 0}><p class="t-meta text-ink-3" data-testid="goal-tokens">{tokens(props.record.usage)}</p></Show>
      <Show when={props.record.attempts.length > 0}><RunsTable attempts={props.record.attempts} earlier={props.record.omitted?.attempts} /></Show>
      <LeftOut record={props.record} />
      <Show when={props.record.subtasks.length > 0}><div><Button variant="outline" size="md" iconLeft="lucide-workflow" onClick={props.onPlan}>{t("goal.openPlan")}</Button></div></Show>
      <Show when={props.record.parentId === null && !props.record.evaluation}><DownloadHandoff task={props.record} /></Show>
      <KeepCaseButton task={props.record} />
    </Disclosure>
  );
}

/** The changes that were made and what came of the work. */
const Came = (props: { record: Task }): JSX.Element => <div class="flex min-w-0 flex-col gap-6"><Changes record={props.record} /><Result record={props.record} /></div>;

/** The reading column of a goal, in the order a person asks: what came of one that ended, what needs them, and how it was done. */
export function GoalReading(props: { record: Task; onSelect: (id: string) => void; onPlan: () => void; onEvidence: () => void }): JSX.Element {
  const ended = (): boolean => hasEnded(props.record);
  const mine = useMine(() => props.record);
  const waits = (): boolean => needsOf(props.record).length > 0;
  return (
    // The goal of an evaluation has no work of its own to read: its report is what there is.
    <Show when={props.record.evaluation !== "run"} fallback={
      <div class="flex min-w-0 flex-col gap-8">
        <Show when={props.record.report}>{(report) => <EvaluationCard report={report()} workspaceId={props.record.workspaceId} />}</Show>
        <Details record={props.record} onPlan={props.onPlan} />
      </div>
    }>
    <div class="flex min-w-0 flex-col gap-8">
      <Show when={props.record.evaluation === "case"}><ReplayNote task={props.record} /></Show>
      {/* What came of a goal that ended is what a person opens it for: it stands before the thread of how it was done. */}
      <Show when={ended()}><Came record={props.record} /></Show>
      {/* A decision that waits for this person is what they came for: it stands first too. One that waits for someone else has its place in the thread. */}
      <Show when={waits() && mine()}><Needs record={props.record} onSelect={props.onSelect} /></Show>
      {/* The thread of the goal, in the order it happened: what was asked, what Brain made of it, its plan and its work, what was said on the way, what waits for the person. */}
      <Part title={t("goal.how")} bare={!ended()}>
      <ol class="thread" aria-label={t("thread.label")} data-testid="goal-thread">
        <Understood record={props.record} />
        <Show when={waits() && !mine()}><Turn role="decision" label={t("thread.decision.others")}><Needs record={props.record} onSelect={props.onSelect} /></Turn></Show>
        <Progress record={props.record} onSelect={props.onSelect} onEvidence={props.onEvidence} />
        <AsItWorks record={props.record} />
        <Activity notes={props.record.notes} />
        <Show when={!ended() && (madeOf(props.record).length > 0 || hasResult(props.record))}><Turn role="result"><Came record={props.record} /></Turn></Show>
        <Learned record={props.record} />
      </ol>
      </Part>
      <Details record={props.record} onPlan={props.onPlan} />
    </div>
    </Show>
  );
}
