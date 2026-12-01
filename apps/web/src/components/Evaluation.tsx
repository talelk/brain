import { For, Show, type JSX } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { Button } from "@talelk/newui-atoms";
import type { CaseLast, CaseResult, EvaluationReport, ReplayFailure, Task, ToolProof } from "@brain/contracts";
import { command, useAction } from "../data/api";
import { offline } from "../data/live";
import { usePlace } from "../data/session";
import { t, tn } from "../i18n";
import { ago, count, exactMoney, money } from "../lib/format";
import { said } from "../lib/said";
import { ProposalEvidence } from "./ProposalEvidence";
import { Disclosure } from "./ui/Disclosure";
import { Failure } from "./ui/states";
import { Icon } from "./ui/Icon";
import { done } from "./ui/toast";

/**
 * Evaluations (docs/model.md, "Evaluation cases"): how a run of cases or a pack's test stands, said where its goal, a replay's goal, the
 * case and the pack are read.
 */
export type RunState = "running" | "passed" | "failed" | "stopped" | "skipped";
/** `never`: nothing says how it goes now (never run, or changed since). */
const LOOK: Record<RunState | "never", { icon: string; tone: string }> = {
  never: { icon: "lucide-circle-dashed", tone: "text-ink-2" },
  running: { icon: "lucide-circle-dot", tone: "text-accent-text" }, passed: { icon: "lucide-badge-check", tone: "text-ok" },
  failed: { icon: "lucide-circle-x", tone: "text-bad" }, stopped: { icon: "lucide-circle-stop", tone: "text-ink-3" }, skipped: { icon: "lucide-circle-slash-2", tone: "text-ink-2" },
};

/** What a run, a case or a tool's test came to: an icon and a word. */
export function Verdict(props: { state: RunState | "never"; words?: string | undefined; class?: string }): JSX.Element {
  return (
    <span class={`inline-flex items-center gap-1.5 t-text font-medium ${LOOK[props.state].tone} ${props.class ?? ""}`} data-verdict={props.state}>
      <Icon name={LOOK[props.state].icon} class={`size-4 shrink-0 ${props.state === "running" ? "working" : ""}`} />
      <span>{props.words ?? (props.state === "never" ? t("eval.never") : t(`eval.state.${props.state}`))}</span>
    </span>
  );
}

/** The latest result of a case, in a line: not run yet, running, or how many of its runs passed and when. */
export function lastWords(last: CaseLast | undefined): string {
  if (!last) return t("eval.never");
  if (last.state === "running") return t("eval.state.running");
  return t(last.state === "passed" ? "eval.last.passed" : "eval.last.failed", { passed: last.passed, runs: last.runs, when: ago(last.at) });
}

export function whyWords(why: ReplayFailure): string {
  if (why.kind === "tokens") return t("eval.why.tokens", { used: count(why.used ?? 0), max: count(why.max ?? 0) });
  if (why.kind === "cost") return t("eval.why.cost", { used: exactMoney(why.used ?? 0), max: exactMoney(why.max ?? 0) });
  if (why.kind === "verification") return t("eval.why.verification", { names: why.text ?? "" });
  return t(`eval.why.${why.kind}`);
}

/** Why one replay did not pass: what kind of thing went wrong, then what was said of it. */
function Why(props: { why: ReplayFailure }): JSX.Element {
  return (
    <div class="min-w-0">
      <p class="t-text text-ink">{whyWords(props.why)}</p>
      <Show when={props.why.text && props.why.kind !== "verification" && !(props.why.kind === "asked" && !props.why.text.includes(" "))}>
        <p class="line-clamp-4 whitespace-pre-wrap break-words t-meta text-ink-2" dir="auto">{said(props.why.text ?? "")}</p>
      </Show>
    </div>
  );
}

/** Starts a run of cases, or a pack's test, and goes to it. */
export function useEvaluate(): { start: (evaluate: { cases: string[] } | { pack: string }) => void; busy: () => boolean; error: ReturnType<typeof useAction>["error"] } {
  const place = usePlace();
  const navigate = useNavigate();
  const run = useAction(async (evaluate: { cases: string[] } | { pack: string }) => {
    const { taskId } = await command("task.create", { workspaceId: place.id(), evaluate });
    done(t("eval.started"));
    navigate(place.to(`/tasks/${taskId}`));
  });
  return { start: (evaluate) => void run.run(evaluate), busy: run.busy, error: run.error };
}

export function Proofs(props: { proofs: readonly ToolProof[] }): JSX.Element {
  return (
    <div data-testid="eval-proofs">
      <h3 class="mb-2 t-text font-semibold text-ink-2">{t("eval.tools")}</h3>
      <ul class="flex flex-col rounded-card border border-rule">
        <For each={props.proofs}>
          {(proof) => (
            <li class="flex flex-col gap-1 border-b border-rule px-3 py-2 last:border-b-0">
              <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <code class="t-code code-ltr min-w-0 break-all text-ink" dir="ltr">{proof.tool}</code>
                <Verdict state={proof.state} />
              </div>
              <Show when={(proof.state === "failed" || proof.state === "skipped") && proof.tail}>
                {(tail) => <Disclosure open summary={<span class="t-meta font-medium">{t("verification.output")}</span>}><pre class="t-code code-ltr max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-wash px-3 py-2 text-ink" dir="ltr" tabindex="0">{tail()}</pre></Disclosure>}
              </Show>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

/** What a case's replays used: runs, tokens, cost, and the calls no recording had. */
const used = (one: Pick<CaseResult, "tokens" | "microUsd" | "unmatched">): string =>
  [t("eval.used.tokens", { n: count(one.tokens) }), one.microUsd === 0 && one.tokens > 0 ? t("cost.unpriced") : money(one.microUsd), ...(one.unmatched > 0 ? [tn("eval.unmatched", one.unmatched)] : [])].join(" · ");

function Cases(props: { cases: readonly CaseResult[] }): JSX.Element {
  const place = usePlace();
  const state = (one: CaseResult): RunState => (one.goals.some((goal) => goal.state === "running") ? "running" : one.runs > 0 && one.passed === one.runs ? "passed" : "failed");
  return (
    <div data-testid="eval-cases">
      <h3 class="mb-2 t-text font-semibold text-ink-2">{t("eval.cases")}</h3>
      <ul class="flex flex-col gap-3">
        <For each={props.cases}>
          {(one) => (
            <li class="rounded-card border border-rule px-3 py-3" data-testid="eval-case">
              <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <p class="min-w-0 t-read font-medium text-ink [overflow-wrap:anywhere]" dir="auto">{one.title}</p>
                <Verdict state={state(one)} words={state(one) === "running" ? undefined : t("eval.runs.passed", { passed: one.passed, runs: one.runs })} />
              </div>
              <p class="t-meta text-ink-3 tabular-nums">{used(one)}</p>
              <ol class="mt-2 flex flex-col gap-2">
                <For each={one.goals}>
                  {(goal, index) => (
                    <li class="flex gap-3 border-t border-rule pt-2">
                      <Icon name={LOOK[goal.state].icon} class={`mt-0.5 size-4 shrink-0 ${LOOK[goal.state].tone} ${goal.state === "running" ? "working" : ""}`} />
                      <div class="min-w-0 flex-1">
                        <A class="link t-text font-medium" href={place.to(`/tasks/${goal.taskId}`)}>{t("eval.run.n", { n: index() + 1 })}<span class="sr-only">: {t(`eval.state.${goal.state}`)}</span></A>
                        <Show when={goal.why}>{(why) => <Why why={why()} />}</Show>
                      </div>
                    </li>
                  )}
                </For>
              </ol>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

/** How a run stands, in a sentence: how many passed of how many, of what it has to run. */
export function reportSentence(report: EvaluationReport): string {
  if (report.comparison) return t(`proposal.sentence.${report.comparison.verdict}`);
  const total = report.proofs.length + report.cases.length;
  if (report.state === "running") return t("eval.sentence.running", { passed: report.passed, failed: report.failed, total });
  if (report.state === "stopped") return t("eval.sentence.stopped");
  return report.failed === 0 ? tn("eval.sentence.passed", total) : t("eval.sentence.failed", { failed: report.failed, total });
}

/** The report of a run, on the page of its goal: of a proposal, how it did without the change and with it. */
export function EvaluationCard(props: { report: EvaluationReport; workspaceId: string }): JSX.Element {
  return (
    <Show when={props.report.comparison} fallback={<Report report={props.report} />}>
      {(comparison) => (
        <section class="flex flex-col gap-3" data-testid="evaluation">
          <p class="t-meta text-ink-3">{t("eval.nothingReal")}</p>
          <ProposalEvidence evaluation={comparison()} workspaceId={props.workspaceId} pending={false} here />
        </section>
      )}
    </Show>
  );
}

function Report(props: { report: EvaluationReport }): JSX.Element {
  return (
    <section class="flex flex-col gap-5 rounded-card border border-rule bg-sheet p-4 sm:p-6" aria-labelledby="eval-title" data-testid="evaluation">
      <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div class="min-w-0">
          <h2 id="eval-title" class="t-head text-ink">{props.report.pack === undefined ? t("eval.title") : t("eval.title.pack", { pack: props.report.pack })}</h2>
          <p class="t-meta text-ink-3">{t(props.report.pack === undefined ? "eval.nothingReal" : "eval.nothingReal.pack")}</p>
        </div>
        <Verdict state={props.report.state} />
      </div>
      <Show when={props.report.proofs.length > 0}><Proofs proofs={props.report.proofs} /></Show>
      <Show when={props.report.cases.length > 0} fallback={<Show when={props.report.pack !== undefined}><p class="t-text text-ink-2">{t("eval.noCases")}</p></Show>}><Cases cases={props.report.cases} /></Show>
    </section>
  );
}

/** Above the page of a replay's goal: what it is, why it did not pass, and the way to its evaluation. */
export function ReplayNote(props: { task: Task }): JSX.Element {
  const place = usePlace();
  const mine = () => props.task.report?.cases.flatMap((one) => one.goals).find((goal) => goal.taskId === props.task.rootId);
  return (
    <section class="flex gap-3 rounded-card border border-rule-2 bg-wash px-4 py-3" data-testid="replay-note">
      <Icon name="lucide-flask-conical" class="mt-0.5 size-4 shrink-0 text-ink-2" />
      <div class="flex min-w-0 flex-col gap-1">
        <p class="t-text text-ink">{t("eval.replay")}</p>
        <Show when={mine()?.state === "passed"}><Verdict state="passed" /></Show>
        <Show when={mine()?.why}>{(why) => <div class="flex flex-col gap-1"><Verdict state="failed" /><Why why={why()} /></div>}</Show>
        <Show when={props.task.report}>{(report) => <A class="link w-fit t-text" href={place.to(`/tasks/${report().run}`)}>{t("eval.see")}</A>}</Show>
      </div>
    </section>
  );
}

/** Runs cases at once, for who may; why it was refused stays beside it. */
export function RunCases(props: { cases: string[]; label: string; variant?: "solid" | "outline" }): JSX.Element {
  const evaluate = useEvaluate();
  return (
    <div class="flex flex-col items-start gap-2">
      <Button variant={props.variant ?? "outline"} theme={props.variant === "solid" ? "blue" : "gray"} size="md" iconLeft="lucide-play" loading={evaluate.busy()} disabled={offline()} onClick={() => evaluate.start({ cases: props.cases })}>{props.label}</Button>
      <Failure error={evaluate.error()} />
    </div>
  );
}
