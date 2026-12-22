import { For, Show, type JSX } from "solid-js";
import { A } from "@solidjs/router";
import type { ProposalCase, ProposalEvaluation, ProposalOutcome, ProposalVerdict } from "@brain/contracts";
import { savingOf } from "@brain/contracts/evaluation";
import { useSession } from "../data/session";
import { t, tn } from "../i18n";
import { count, exactMoney, percent } from "../lib/format";
import { said } from "../lib/said";
import { Proofs, Verdict, whyWords } from "./Evaluation";
import { Table } from "./ui/Table";
import { Icon } from "./ui/Icon";

/**
 * How a proposed change did on past work (docs/model.md, "A proposal is tried before it is approved"): the verdict in words, each case
 * without the change and with it, the tool tests, and the cost of both. Read where the change is decided and on the page of its trial.
 */
const LOOK: Record<ProposalVerdict, { icon: string; tone: string }> = {
  running: { icon: "lucide-circle-dot", tone: "text-accent-text" }, improved: { icon: "lucide-badge-check", tone: "text-ok" }, unchanged: { icon: "lucide-circle-check", tone: "text-ink" },
  regressed: { icon: "lucide-trending-down", tone: "text-bad" }, unverified: { icon: "lucide-circle-dashed", tone: "text-ink-2" },
};

/** The verdict as an icon and a word, as a row of a list says it too. A change that only rewrites its own test did nothing worse: it asks for a reason. */
export function ProposalWord(props: { evaluation: ProposalEvaluation; class?: string }): JSX.Element {
  const verdict = (): ProposalVerdict => props.evaluation.verdict;
  const reason = (): boolean => verdict() === "regressed" && props.evaluation.causes.every((cause) => cause === "test");
  const saving = (): number | undefined => savingOf(props.evaluation);
  const look = () => (reason() ? { icon: "lucide-circle-alert", tone: "text-needs-text" } : LOOK[verdict()]);
  return (
    <span class={`inline-flex items-center gap-1.5 font-semibold ${look().tone} ${props.class ?? "t-text"}`} data-proposal={verdict()}>
      <Icon name={look().icon} class={`size-4 shrink-0 ${verdict() === "running" ? "working" : ""}`} />
      <span>{t(reason() ? "proposal.verdict.reason" : `proposal.verdict.${verdict()}`)}<Show when={saving()}>{(saved) => <>{t("proposal.saves", { share: percent(saved()) })}</>}</Show></span>
    </span>
  );
}

/** What the verdict means, and what it asks of the person who decides. */
function explained(evaluation: ProposalEvaluation, pending: boolean, cases_: boolean): string[] {
  const { verdict, causes, unverified, cases, proofs } = evaluation;
  if (verdict === "running") return [t(pending ? "proposal.running" : "proposal.running.short")];
  if (verdict === "regressed") return causes.map((cause) => (cause === "test" ? t("proposal.cause.test", { tools: (evaluation.retested ?? []).join(", ") }) : t(`proposal.cause.${cause}`)));
  // A change of how work is done is tried on saved cases only: with none, it is said so.
  if (verdict === "unverified") return [t(cases_ && (unverified ?? "nothing") === "nothing" ? "proposal.unverified.cases" : `proposal.unverified.${unverified ?? "nothing"}`)];
  if (verdict === "improved") return [t("proposal.improved")];
  if (cases.length === 0) return [t("proposal.unchanged.tools")];
  return [t(cases.every((one) => one.after?.state === "failed") && proofs.length === 0 ? "proposal.unchanged.failing" : "proposal.unchanged")];
}

/** One side of a case: how it came out, what it used, and why it did not pass. */
function Side(props: { side: ProposalOutcome | null; running: boolean }): JSX.Element {
  const used = (side: ProposalOutcome): string => {
    const runs = Math.max(1, side.runs);
    return [side.microUsd > 0 ? exactMoney(side.microUsd / runs) : t("eval.used.tokens", { n: count(Math.round(side.tokens / runs)) }), ...(side.recorded ? [t("proposal.recorded")] : []), ...(side.unmatched ? [tn("proposal.unmatched", side.unmatched)] : [])].join(" · ");
  };
  return (
    <Show when={props.side} fallback={<span class="t-text text-ink-3">{t(props.running ? "proposal.waiting" : "proposal.notTried")}</span>}>
      {(side) => (
        <div class="flex flex-col gap-0.5">
          <Verdict state={side().state} words={side().runs > 1 && side().state !== "running" ? t("eval.runs.passed", { passed: side().passed, runs: side().runs }) : undefined} />
          <Show when={side().state !== "running"}><span class="t-meta text-ink-3 tabular">{used(side())}</span></Show>
          <Show when={side().why && side().why!.kind !== "failed" ? side().why : undefined}>{(why) => <span class="t-meta text-ink-2" dir="auto">{whyWords(why())}</span>}</Show>
        </div>
      )}
    </Show>
  );
}

/** The cases tried, each without the change and with it, then the tool tests. */
function Tried(props: { evaluation: ProposalEvaluation }): JSX.Element {
  const running = (): boolean => props.evaluation.verdict === "running";
  return (
    <>
      <Show when={props.evaluation.cases.length > 0}>
        <div data-testid="proposal-cases">
          <Table<ProposalCase> label={t("proposal.table")} rows={props.evaluation.cases} by={(one) => one.name} columns={[
            {
              id: "case", header: t("proposal.col.case"), phone: "title",
              cell: (one) => (
                <div class="flex flex-col">
                  <span class="page-start t-text font-medium text-ink [overflow-wrap:anywhere]" dir="auto">{one.title}</span>
                  <span class="t-meta text-ink-3">{t(one.source ? `proposal.source.${one.source}` : "proposal.source.case")}</span>
                </div>
              ),
            },
            { id: "before", header: t("proposal.col.before"), cell: (one) => <Side side={one.before} running={running()} /> },
            { id: "after", header: t("proposal.col.after"), cell: (one) => <Side side={one.after} running={running()} /> },
          ]} />
        </div>
      </Show>
      <Show when={props.evaluation.proofs.length > 0}><Proofs proofs={props.evaluation.proofs} /></Show>
      <Show when={props.evaluation.cost}>
        {(cost) => {
          const shown = (value: number): string => (cost().unit === "usd" ? exactMoney(value) : t("eval.used.tokens", { n: count(value) }));
          return <p class="t-meta text-ink-2 tabular">{t("proposal.cost", { before: shown(cost().before), after: shown(cost().after) })}</p>;
        }}
      </Show>
    </>
  );
}

export function ProposalEvidence(props: { evaluation: ProposalEvaluation; workspaceId: string; /** The change waits for a decision. */ pending: boolean; /** Said on the page of the trial itself: no link to it. */ here?: boolean; /** What stands above it already says the verdict. */ titled?: boolean; /** A change that only saved cases try (the optimizer's). */ cases?: boolean }): JSX.Element {
  const session = useSession();
  const slug = (): string => session.workspaces().find((workspace) => workspace.id === props.workspaceId)?.slug ?? "";
  return (
    <section class="flex flex-col gap-3 rounded-card border border-rule bg-sheet p-3.5" aria-label={t("proposal.title")} data-testid="proposal-evidence">
      <div class="flex flex-col gap-1" role="status">
        <Show when={!props.titled}>
          <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <p class="t-meta font-semibold text-ink-3">{t("proposal.title")}</p>
            <ProposalWord evaluation={props.evaluation} />
          </div>
        </Show>
        <For each={explained(props.evaluation, props.pending, props.cases === true)}>{(line) => <p class="t-text text-ink">{line}</p>}</For>
        <Show when={props.evaluation.detail}>{(detail) => <p class="break-words t-meta text-ink-2" dir="auto">{said(detail())}</p>}</Show>
      </div>
      <Tried evaluation={props.evaluation} />
      <Show when={!props.here && props.evaluation.run}>
        {(run) => <A class="link w-fit t-text" href={`/w/${slug()}/tasks/${run()}`}>{t("proposal.open")}</A>}
      </Show>
    </section>
  );
}
