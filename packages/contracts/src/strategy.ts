/**
 * Brain proposing its own improvements (docs/model.md, "Improving how work is done"): the base pack's Play and agent that propose them, the
 * minimums, and what is said of one. This file runs in a browser: it takes nothing but types.
 */
export const OPTIMIZE_PLAY = "optimize";
export const OPTIMIZER_AGENT = "optimizer";
/** The fewest verified goals of one kind before anything is proposed from them, and the fewest results a figure stands on. */
export const STRATEGY_MIN_GOALS = 10;
/** The goals worked on the new files before an applied change is judged. */
export const WATCH_GOALS = 20;

/**
 * What Brain found in the record, deterministically. `model`: a cheaper model's results of an agent are accepted enough; `limits`: an agent's
 * limits are far above what its rounds use; `check`: the same finding sends a step back again and again; `reviewer`: a costly reviewer on a
 * step that always passes; `sequence`: the same tools in the same order in every goal of a kind.
 */
export type FindingKind = "model" | "limits" | "check" | "reviewer" | "sequence";
/** A limit of an agent's `[limits]`. */
export type AgentLimit = "turns" | "tokens" | "spend_usd";
export interface StrategyFinding {
  readonly kind: FindingKind;
  /** The `optimizer` may propose a change for it; a person decides about the others. */
  readonly fixable: boolean;
  /** The kind of goal it was found on, as people call it (a Play's title or the goal's words), and how many verified goals of it there were. */
  readonly work: string;
  readonly goals: number;
  /** The results its figures stand on. */
  readonly cases: number;
  readonly agent?: string;
  readonly play?: string;
  readonly step?: string;
  /** `model`: the model in use and the cheaper one, the share each had accepted at the first check, and a completion's median cost with each. */
  readonly current?: string;
  readonly model?: string;
  readonly acceptance?: number;
  readonly beforeMicroUsd?: number;
  readonly afterMicroUsd?: number;
  /** `limits`: each limit far above use, what is set, the most a round used and what is proposed. */
  readonly limits?: ReadonlyArray<{ readonly name: AgentLimit; readonly before: number; readonly used: number; readonly after: number }>;
  /** `check`: the finding, as it was first said, and the goals it sent back. */
  readonly text?: string;
  readonly times?: number;
  /** `reviewer`: who reviews, and what share of the goal's cost it takes. */
  readonly reviewer?: string;
  readonly share?: number;
  /** `sequence`: the tools, in order. */
  readonly tools?: readonly string[];
}

/** How some goals came out: those accepted without a failed check, and the median cost of one (null: not priced). */
export interface StrategyMeasure { readonly goals: number; readonly acceptance: number | null; readonly medianMicroUsd: number | null }

/** A change Brain proposed about how work is done, and what came of it (Insights, "Improvements"). */
export interface Improvement {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly approvalId: string;
  /** The goal that proposed it. */
  readonly taskId: string;
  readonly message: string;
  /** `proposed`: waits for an admin. `watching`: applied, its goals still counted. `kept` or `regressed`: judged after the watched goals. */
  readonly state: "proposed" | "watching" | "kept" | "regressed";
  readonly at: number;
  readonly expected: readonly StrategyFinding[];
  /** For one applied: the goals of before it, and those worked since. */
  readonly before?: StrategyMeasure;
  readonly after?: StrategyMeasure;
  /** For one that made things worse: the goal that proposes to take it back. */
  readonly revertTaskId?: string;
}
