import type { DataLevel } from "./data";
import type { CriterionState, VerificationRow } from "./outcome";
import type { Digest } from "./protocol";

/**
 * The proof of a goal (docs/model.md, "The proof of a goal"): what Brain writes as `proof.json` and `proof.md` when a goal ends. Types only:
 * the Governor makes it from the record and the web app shows it. Every text in it has had the workspace's secrets taken out.
 */

/** A file the proof lists: its bytes are kept as long as the proof is. */
export interface ProofFile { readonly task: string; readonly name: string; readonly digest: Digest; readonly bytes: number }

/**
 * Why something is still open. `failed-call`: a call with an effect did not go through and was not made again with success; `criterion`: not shown to hold; `waived`: a person accepted the goal without it; `missing-file`: a file the
 * goal was to leave is not there; `checker`: what the goal's check said it is not sure of; `unchecked`: a task counts as done with no
 * independent check; `skipped`: a step was skipped; `verification`: a verification did not pass; `unknown-call`: whether an effect happened
 * was never found out; `unfinished`: a task did not finish; `unpriced`: some of the cost could not be priced.
 */
export const UNCERTAINTY_KINDS = ["unknown-call", "failed-call", "unfinished", "criterion", "missing-file", "verification", "waived", "unchecked", "skipped", "checker", "unpriced"] as const;
export type UncertaintyKind = (typeof UNCERTAINTY_KINDS)[number];
export interface Uncertainty { readonly kind: UncertaintyKind; readonly text: string; /** For a call: why, as the record says it. */ readonly reason?: string; /** For a task done with no check: the percentage of its step's results that are checked (`sample`), and this one was left out. */ readonly sampled?: number }

/** What a task measured before the work, as it saved it in `/out/baseline.md`. */
export interface ProofBaseline { readonly task: string; readonly measured: string }

/** What a person reads first: what happened, why it can be trusted, and what is open. */
export interface ProofSummary {
  readonly state: "done" | "failed" | "stopped";
  /** The goal replayed an evaluation case: no call of it was made. */
  readonly replay?: true;
  /** Done, every task of it that does work passed its last check, and nothing was waived. */
  readonly verified: boolean;
  readonly waived: boolean;
  /** The level of data the goal held, when it is not `internal` (docs/model.md, "What a model may receive"). */
  readonly data?: DataLevel;
  /** The start of the goal's result; empty when it has none. */
  readonly result: string;
  /** The start of what was measured before the work; absent when nothing says. */
  readonly baseline?: ProofBaseline;
  readonly criteria: { readonly met: number; readonly total: number };
  readonly verifications: { readonly passing: number; readonly total: number };
  /** Checks that passed, by who made them. */
  readonly checks: { readonly brain: number; readonly agent: number; readonly person: number };
  /**
   * Calls that were allowed, by a person or a standing approval, and changes Brain accepted by itself (`rule`); `failed` and `unknown` count
   * those among them that were not seen to happen.
   */
  readonly approvals: { readonly person: number; readonly standing: number; readonly rule?: number; readonly personFailed?: number; readonly personUnknown?: number; readonly standingFailed?: number; readonly standingUnknown?: number };
  /** The calls with an effect that the proof leaves open. Absent when there is none. */
  readonly calls?: { readonly failed: number; readonly unknown: number };
  /** The decisions a person was asked for, and the time during which at least one task of the goal waited for a person. */
  readonly people: { readonly asked: number; readonly waitedMs: number };
  /** Runs whose end an enrolled runner signed, of all the runs. */
  readonly receipts: { readonly signed: number; readonly runs: number };
  readonly files: number;
  readonly changes: number;
  readonly pullRequests: number;
  /** The first of what is open, and how much is open in all. */
  readonly open: readonly Uncertainty[];
  readonly openCount: number;
  readonly unpriced: boolean;
}

export interface ProofRecord {
  readonly version: 1;
  readonly summary: ProofSummary;
  readonly goal: { readonly taskId: string; readonly title: string; readonly state: ProofSummary["state"]; readonly startedBy: string; readonly startedAt: number; readonly endedAt: number };
  readonly objective: { readonly text: string; readonly constraints: readonly string[] };
  readonly criteria: ReadonlyArray<{ readonly text: string; readonly state: CriterionState; readonly evidence: string }>;
  /** What was measured before the work. Null: no task saved a `baseline.md`, and the proof says so. */
  readonly baseline: ProofBaseline | null;
  readonly result: string | null;
  readonly verification: ReadonlyArray<{
    readonly task: string; readonly round: number; readonly by: { readonly kind: "brain" | "agent" | "person"; readonly name: string }; readonly pass: boolean; readonly findings: string;
    readonly rows: readonly VerificationRow[];
  }>;
  readonly changes: {
    readonly deliverables: ReadonlyArray<{ readonly path: string; readonly file: ProofFile | null }>;
    readonly diffs: readonly ProofFile[];
    readonly files: readonly ProofFile[];
    readonly pullRequests: ReadonlyArray<{ readonly project: string; readonly number: number; readonly url: string; readonly state: string }>;
    /** Every call with an effect, and how it ended. */
    readonly effects: ReadonlyArray<{ readonly task: string; readonly tool: string; readonly effect: "write" | "privileged"; readonly outcome: "done" | "failed" | "rejected" | "unknown" | "held" }>;
  };
  /** The exact snapshot of the workspace the goal ran on, with each pack's content digest; `release` null: a pack as Brain ships it. */
  readonly configuration: { readonly snapshot: Digest; readonly commit: string; readonly play: string | null; readonly packs: ReadonlyArray<{ readonly name: string; readonly release: number | null; readonly digest?: Digest }> };
  readonly execution: ReadonlyArray<{
    readonly attempt: string; readonly task: string; readonly kind: string; readonly agent: string; readonly state: string; readonly engine: string | null; readonly model: string | null; readonly runner: string | null;
    /** The digest of the receipt the runner signed; null for a run that ended with none. */
    readonly receipt: Digest | null;
  }>;
  readonly approvals: ReadonlyArray<{ readonly task: string; readonly tool: string; readonly effect: string; readonly input: string; readonly state: string; readonly standing: boolean; /** Brain's rule accepted it by itself. */ readonly rule?: true; readonly by: string | null; readonly at: number | null; readonly reason: string | null; readonly subject: Digest; /** How the call it was asked for ended. */ readonly outcome?: "done" | "failed" | "rejected" | "unknown" | "held" }>;
  readonly uncertainty: readonly Uncertainty[];
  readonly cost: { readonly microUsd: number; readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number; readonly unpriced: boolean; readonly activeMs: number; readonly elapsedMs: number };
  readonly failures: ReadonlyArray<{ readonly task: string; readonly attempt: string; readonly reason: string; readonly detail: string }>;
  readonly retries: number;
  /** For a list that holds more than the proof keeps: how many were left out. */
  readonly omitted: Readonly<Record<string, number>>;
}

/** The proof of a goal that ended, as its page shows it. */
export interface TaskProof {
  /** When it was written. */
  readonly at: number;
  /** A person asked to keep it however old it grows. */
  readonly keep: boolean;
  /** Brain archived the goal and nobody has taken it up or closed it since: nothing it holds is forgotten. */
  readonly archived?: true;
  /** Until when the rest of what the goal produced is kept, and the proof with what it lists; null: for good. */
  readonly bytesUntil: number | null;
  readonly proofUntil: number | null;
  /** The proof's files and what it listed were forgotten, as retention says; the audit log keeps their digests. */
  readonly forgotten: boolean;
  readonly files: { readonly json: Digest; readonly markdown: Digest };
  /** Null once forgotten. */
  readonly summary: ProofSummary | null;
}
