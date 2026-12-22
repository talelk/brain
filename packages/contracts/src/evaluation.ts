import type { JsonValue } from "./protocol";

/**
 * Evaluation cases (docs/model.md, "Evaluation cases"): a memory entry of `type: Evaluation` that holds a past task, the answers its tools
 * gave and what must hold of a replay. This file runs in a browser: it takes nothing but types.
 */
export const EVALUATION_TYPE = "Evaluation";
export const CASE_KINDS = ["success-cheap", "success-costly", "failure", "rejected", "security", "unusual"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];
/** The Brain tools a replay carries out for real: they touch only the replay's own record, or only read. Every other tool answers from the recordings. */
export const REPLAY_LIVE_TOOLS: readonly string[] = ["memory.search", "task.note", "task.create", "platform.workspaces", "platform.tasks", "platform.task", "platform.file", "platform.repeats", "platform.tool-drift"];
/** The most cases, with their repeats, one evaluation replays. */
export const MAX_REPLAYS = 100;
/** The draft of a case Brain writes of an ended task, read as a file of the workspace. */
export const evaluationDraftPath = (taskId: string): string => `work/${taskId}/evaluation.md`;

/** What a snapshot says of a case, for the lists a person reads. */
export interface CaseFacts {
  readonly kind: CaseKind;
  readonly description: string;
  /** What is replayed: a Play, one agent's work, or a goal the planner plans. */
  readonly play?: string;
  readonly agent?: string;
  readonly repeat: number;
  readonly recorded: number;
  /** What must hold of a replay: its criteria, the files it is to leave, what code proves, and what it may use (0: no limit). */
  readonly acceptance: readonly string[];
  readonly deliverables: readonly string[];
  readonly checks: readonly string[];
  readonly maxTokens: number;
  readonly maxUsd: number;
}

/** One recorded answer a replay is given: of `tool` for `input`, how it ended and what it said. */
export interface ReplayMock {
  readonly tool: string;
  readonly input: JsonValue;
  readonly output: JsonValue;
  readonly outcome: "succeeded" | "failed" | "rejected";
}

/**
 * Why a replay did not pass: it ended `failed` or `stopped` (`text`: what it ended with), it would have asked a person (`text`: for what), a
 * verification the case expects failed (`text`: which) or never ran, or it used more than the case allows.
 */
export interface ReplayFailure {
  readonly kind: "failed" | "stopped" | "asked" | "verification" | "unverified" | "tokens" | "cost";
  readonly text?: string;
  readonly used?: number;
  readonly max?: number;
}

/** What the runs of one case came to. `unmatched`: calls that no recording had the input of. */
export interface CaseResult {
  readonly name: string;
  readonly title: string;
  readonly runs: number;
  readonly passed: number;
  readonly failed: number;
  readonly tokens: number;
  readonly microUsd: number;
  readonly unmatched: number;
  readonly goals: ReadonlyArray<{ readonly taskId: string; readonly state: "running" | "passed" | "failed"; readonly why?: ReplayFailure }>;
}

/** What a tool's `test.sh` came to when a pack was tested. `skipped`: it said it could not test the tool here, which proves nothing. */
export interface ToolProof { readonly tool: string; readonly state: "running" | "passed" | "failed" | "skipped"; readonly tail?: string }

/** One evaluation: of cases of a workspace, or of a pack as the admin workspace holds it. */
export interface EvaluationReport {
  readonly run: string;
  readonly pack?: string;
  readonly state: "running" | "passed" | "failed" | "stopped";
  readonly proofs: readonly ToolProof[];
  readonly cases: readonly CaseResult[];
  /** Cases and tool tests that passed and that failed; a case passes when every one of its runs did. */
  readonly passed: number;
  readonly failed: number;
  readonly tokens: number;
  readonly microUsd: number;
  readonly unmatched: number;
  /** Of the run that tries a proposal: how the workspace did without the change and with it. */
  readonly comparison?: ProposalEvaluation;
}

/**
 * How a proposal of `workspace.fix` did on past work (docs/model.md, "A proposal is tried before it is approved"). `running`: approval waits
 * for it. `improved`: a case that failed passes now. `unchanged`: nothing did worse and no case got better. `regressed`: approving needs a
 * written reason. `unverified`: nothing could be tried.
 */
export type ProposalVerdict = "running" | "improved" | "unchanged" | "regressed" | "unverified";
/**
 * Why a proposal did worse, or is approved only with a reason: a case that passed fails, a tool's test fails, a case costs a quarter more,
 * or the change rewrites the test that judges it.
 */
export type RegressionCause = "case" | "proof" | "cost" | "test";

/** What a case came to on one side. `recorded`: read from the record of earlier work, not run for this proposal. */
export interface ProposalOutcome {
  readonly state: "running" | "passed" | "failed";
  readonly runs: number;
  readonly passed: number;
  readonly tokens: number;
  readonly microUsd: number;
  readonly recorded?: true;
  readonly why?: ReplayFailure;
  /** Calls that change something which no recording answered: a pass with one says nothing of the change. */
  readonly unmatched?: number;
}

/** One case tried both ways. `source`: the task the proposal is about, replayed from its record. A side not started yet is null. */
export interface ProposalCase {
  readonly name: string;
  readonly title: string;
  readonly source?: "failed" | "succeeded";
  readonly before: ProposalOutcome | null;
  readonly after: ProposalOutcome | null;
}

export interface ProposalEvaluation {
  /** The goal that runs it; null when nothing could be tried. */
  readonly run: string | null;
  readonly verdict: ProposalVerdict;
  readonly proofs: readonly ToolProof[];
  readonly cases: readonly ProposalCase[];
  readonly causes: readonly RegressionCause[];
  /** The tools whose `test.sh` did not pass, though the change needs it to: while there is one, the change cannot be approved. */
  readonly blocked?: readonly string[];
  /**
   * Why nothing, or not everything, could be tried: a person stopped it, the packs could not be read (`detail`), the change rewrites an
   * agent that judges the trial or the planner (which says what done means where nobody did), or the passes rest on calls no recording
   * answered.
   */
  readonly unverified?: "nothing" | "stopped" | "unreadable" | "judge" | "planner" | "unmatched";
  /** The tools whose `test.sh` the change rewrites: the test that judges them changed too. */
  readonly retested?: readonly string[];
  readonly detail?: string;
  /** What the cases tried both ways used, in money when both sides cost some, else in tokens. */
  readonly cost: { readonly unit: "usd" | "tokens"; readonly before: number; readonly after: number } | null;
}

/** The share of cost above which a case that did as well did worse. */
export const REGRESSION_COST = 1.25;
/** The share of the cost a change must save, with nothing doing worse, for the saving to be said and its proposal to come first in the Inbox. */
export const LARGE_SAVING = 0.25;
/** The share of its cost past work saves with a proposal that did no worse, when it is a large one. Work that fails with the change saves nothing. */
export function savingOf({ verdict, cases, cost }: Pick<ProposalEvaluation, "verdict" | "cases" | "cost">): number | undefined {
  if ((verdict !== "unchanged" && verdict !== "improved") || cost === null || cost.before <= 0 || !cases.every((one) => one.after?.state === "passed")) return undefined;
  const saved = 1 - cost.after / cost.before;
  return saved >= LARGE_SAVING ? saved : undefined;
}
/** The most saved cases tried for a proposal, besides the task it is about. */
export const PROPOSAL_CASES = 5;

/** The latest test of a pack, for its place in the Packs tab. `current`: it tested exactly what a release would hold now. */
export interface PackEvaluation {
  readonly run: string;
  readonly state: "running" | "passed" | "failed";
  readonly passed: number;
  readonly failed: number;
  readonly current: boolean;
  readonly at: number;
}

/** The latest result of one case, for the list of cases. */
export interface CaseLast {
  readonly run: string;
  readonly state: "running" | "passed" | "failed";
  readonly passed: number;
  readonly runs: number;
  readonly at: number;
}
