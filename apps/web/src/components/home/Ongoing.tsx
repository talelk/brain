import { Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { OverviewGoal, OverviewNeed, WorkspaceSummary } from "@brain/contracts";
import { t, tn } from "../../i18n";
import { costOf, dateTime, isolate, quoted, titleOf } from "../../lib/format";
import { allVerified } from "../../lib/progress";
import { waitText } from "../../lib/queue";
import { needText } from "../bits";
import { Keyed } from "../../lib/keyed";
import { ChainProgress } from "../ui/ChainProgress";
import { StateWord } from "../ui/StateWord";
import { said, goalName } from "../../lib/said";

const open = (goal: OverviewGoal): boolean => goal.state === "waiting" || goal.state === "ready" || goal.state === "running";

/** Whether the call a goal waits on is a change of the workspace's files, proposed by Brain's own agents. */
const changesFiles = (goal: OverviewGoal, needs: readonly OverviewNeed[]): boolean => goal.doing?.kind === "needs" && needs.find((one) => one.id === (goal.doing as { taskId: string }).taskId)?.tool === "workspace.fix";

/** One line: what the goal needs from a person, what it is doing now, or what came of it. */
function line(goal: OverviewGoal, needs: readonly OverviewNeed[]): string {
  const doing = goal.doing;
  if (doing?.kind === "needs") {
    const need = doing.need;
    // It waits for someone else: the person is told what waits, not what to do.
    if (need.kind === "checkpoint") return needText(need);
    // A change of the workspace's own files is said as what it is, not as the tool that makes it.
    if (changesFiles(goal, needs)) return t("home.goal.change");
    const asked = need.kind === "answer" ? need.question : need.kind === "approval" ? needs.find((one) => one.id === doing.taskId)?.tool : need.kind === "reconcile" ? need.tool : undefined;
    return asked ? t("home.goal.needs", { need: needText(need), what: asked.split("\n")[0] ?? "" }) : needText(need);
  }
  if (doing?.kind === "running") {
    const step = titleOf({ title: doing.title, stepId: doing.stepId });
    const kind = doing.verify ? "verify" : doing.attempt;
    return t(step === goal.title ? `home.doing.${kind}` : `home.doing.${kind}.step`, { agent: doing.agent, step });
  }
  if (doing?.kind === "outside") return t("queue.wait.external.time", { why: isolate(quoted(doing.why)), until: dateTime(doing.until) });
  if (doing?.kind === "queued") return waitText(doing.wait);
  // What the proof leaves open is said before what came back.
  if (goal.unmade) return t("home.goal.unmade");
  // What an agent wrote before its change was approved reads as if nothing had happened yet.
  if (goal.changed) return t("home.goal.changed");
  // A result Brain itself wrote (an archived goal) is said in the page's language.
  if (doing) return said(doing.text);
  if (goal.paused) return t("home.goal.paused");
  return open(goal) ? t("home.goal.waiting") : goal.state === "stopped" ? t("home.goal.stopped") : "";
}

/** One goal as a card: its state, its title, its chain with how much of it is checked, what it cost and one line. */
function Card(props: { goal: OverviewGoal; workspace: WorkspaceSummary | undefined; where: boolean; needs: readonly OverviewNeed[] }): JSX.Element {
  const goal = (): OverviewGoal => props.goal;
  const href = (): string => `/w/${props.workspace?.slug ?? ""}/tasks/${goal().taskId}`;
  /** What waits is for someone else: a goal that waits for the person is no card. */
  const others = (): boolean => goal().doing?.kind === "needs";
  const checked = (): string => tn("home.checked", goal().steps.total, { verified: goal().steps.verified });
  return (
    <li class="relative flex flex-col gap-2 rounded-card border border-rule bg-sheet p-4 transition-colors hover:border-accent" data-testid="goal-card">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <StateWord state={goal().state} paused={goal().paused} others={others()} verified={allVerified(goal())} unmade={goal().unmade} />
        <span class="t-meta tabular text-ink-3"><Show when={props.where && props.workspace}><bdi>{props.workspace?.name}</bdi> · </Show><span class="text-ink-2">{costOf(goal())}</span></span>
      </div>
      <h3 class="t-head text-ink">
        <A href={href()} class="page-start line-clamp-2 after:absolute after:inset-0 after:rounded-card focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-accent" dir="auto">{goalName(goal())}</A>
      </h3>
      <Show when={goal().links.length > 0}>
        <p class="flex flex-wrap items-center gap-x-3 gap-y-1"><ChainProgress links={goal().links} others={others()} class="max-w-full" /><span class="t-meta tabular text-ink-3">{checked()}</span></p>
      </Show>
      <Show when={line(goal(), props.needs)}>{(text) => <p class={`line-clamp-2 t-text ${goal().state === "needs_you" ? "text-ink" : "text-ink-2"}`} dir="auto">{text()}</p>}</Show>
    </li>
  );
}

/** The goals as cards, at most as many as given. */
export function GoalCards(props: { label: string; goals: readonly OverviewGoal[]; workspaces: readonly WorkspaceSummary[]; where: boolean; needs: readonly OverviewNeed[] }): JSX.Element {
  return (
    <ul class="grid gap-3 sm:grid-cols-2" aria-label={props.label}>
      <Keyed each={props.goals} by={(goal) => goal.taskId}>
        {(goal) => <Card goal={goal()} workspace={props.workspaces.find((workspace) => workspace.id === goal().workspaceId)} where={props.where} needs={props.needs} />}
      </Keyed>
    </ul>
  );
}

/** A heading over goals; the first one also says the queue's line and leads to every goal. */
export function GoalsHead(props: { id: string; title: string; queue?: { readonly running: number; readonly waiting: number; readonly href: string } | undefined; workHref?: string | undefined }): JSX.Element {
  return (
    <div class="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
      <h2 id={props.id} class="t-head text-ink">{props.title}</h2>
      <Show when={props.queue && props.queue.running + props.queue.waiting > 0 ? props.queue : undefined}>
        {(queue) => <A href={queue().href} class="link t-meta" aria-label={t("queue.chip.open")} data-testid="queue-chip">{t("queue.chip", { running: queue().running, waiting: queue().waiting })}</A>}
      </Show>
      <Show when={props.workHref}>{(href) => <A href={href()} class="link ms-auto t-text">{t("home.all")}</A>}</Show>
    </div>
  );
}
