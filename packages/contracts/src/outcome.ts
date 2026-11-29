import { z } from "zod";
import type { Digest, JsonValue } from "./protocol";

/**
 * The outcome of a goal, what must be true when it is done (docs/model.md, "What done means"), and what Brain records when it proves work with
 * code instead of a model (docs/model.md, "Verification").
 */

/** The most acceptance criteria an outcome has. */
export const MAX_CRITERIA = 12;
const MAX_LINES = 20;
export const OUTCOME_LINE_CHARS = 500;
/** How much of the end of a command's output, or of a tool's answer, a verification keeps. */
export const VERIFY_TAIL_CHARS = 2000;

export interface Criterion { readonly id: string; readonly text: string }
/** What must be true when a goal is done: the criteria it is judged by, what holds while it is worked on, and the files it leaves in `/out`. */
export interface Outcome { readonly acceptance: readonly Criterion[]; readonly constraints: readonly string[]; readonly deliverables: readonly string[] }

const lines = (max: number) => z.array(z.string().trim().min(1).max(OUTCOME_LINE_CHARS)).max(max).default([]);
const shape = { acceptance: lines(MAX_CRITERIA), constraints: lines(MAX_LINES), deliverables: lines(MAX_LINES) };
/** An outcome as a person, a Play or the planner writes it: plain lines. */
export const OutcomeInput = z.strictObject(shape);
export type OutcomeInput = z.infer<typeof OutcomeInput>;
/** The planner's answer is read leniently: a key Brain does not know is left out. */
export const PlannedOutcome = z.object(shape);

/** A deliverable's name among the files an attempt keeps: its path under `/out`, however it was written. */
export const deliverableName = (path: string): string => path.trim().replace(/^(?:\.\/|\/out\/|out\/)+/u, "").replace(/\/+$/u, "");

/** Whether a file, or a folder holding one, is among the names kept. */
export const keptAs = (name: string, kept: Iterable<string>): string | undefined => {
  for (const file of kept) if (file === name || file.startsWith(`${name}/`)) return file;
  return undefined;
};

const once = (values: readonly string[]): string[] => [...new Set(values.map((value) => value.trim()).filter((value) => value !== ""))];

/** An outcome as Brain keeps it: lines said twice once, each criterion with an id, deliverables as names under `/out`. */
export function outcomeOf(input: { readonly acceptance?: readonly string[] | undefined; readonly constraints?: readonly string[] | undefined; readonly deliverables?: readonly string[] | undefined }): Outcome {
  return {
    acceptance: once(input.acceptance ?? []).slice(0, MAX_CRITERIA).map((text, index) => ({ id: `c${index + 1}`, text })),
    constraints: once(input.constraints ?? []).slice(0, MAX_LINES),
    deliverables: once((input.deliverables ?? []).map(deliverableName)).slice(0, MAX_LINES),
  };
}
export const isEmptyOutcome = (outcome: Outcome): boolean => outcome.acceptance.length === 0 && outcome.constraints.length === 0 && outcome.deliverables.length === 0;
/** Whether a goal with this outcome is checked as a whole once its tasks are done: constraints alone give nothing to check at the end. */
export const hasGoalCheck = (outcome: Outcome): boolean => outcome.acceptance.length > 0 || outcome.deliverables.length > 0;

export const CRITERION_STATUSES = ["met", "unmet", "unknown", "na"] as const;
/** What a check found of one criterion; `na`: it does not apply. */
export type CriterionStatus = (typeof CRITERION_STATUSES)[number];
export interface CriterionVerdict { readonly id: string; readonly status: CriterionStatus; readonly evidence: string }

/** A criterion as the Task page shows it. `unchecked`: nobody judged it yet. `waived`: a person accepted the goal although it was not shown to hold. */
export type CriterionState = CriterionStatus | "unchecked" | "waived";
export interface TaskOutcome {
  readonly acceptance: ReadonlyArray<Criterion & { readonly state: CriterionState; readonly evidence: string }>;
  readonly constraints: readonly string[];
  /** Each deliverable, with the file of an accepted attempt that is it, once there is one. */
  readonly deliverables: ReadonlyArray<{ readonly path: string; readonly file: { readonly name: string; readonly digest: Digest; readonly mediaType: string; readonly bytes: number; readonly attemptId: string } | null }>;
  /** What the latest check of the goal said it is not sure of. */
  readonly uncertainty: readonly string[];
  /** True when a person accepted the goal although its check had not passed. */
  readonly waived: boolean;
}

// --- verification ---

/** One thing Brain has a runner run to prove work: a command in the checked state, or a read tool. A step's `file` is checked by the Governor itself. */
export type VerifyItem =
  | { readonly kind: "command"; readonly name: string; readonly command: string; /** The project it runs in; absent: the folder that holds them all. */ readonly project?: string }
  | { readonly kind: "tool"; readonly name: string; readonly tool: string; readonly input: JsonValue; readonly expect?: string };

export const VERIFICATION_KINDS = ["file", "command", "tool"] as const;
/** What one verification came to. `name`: the file, the command or the tool; `exit`: a command's exit code; `tail`: the end of what was printed. */
export interface VerificationRow {
  readonly kind: (typeof VERIFICATION_KINDS)[number];
  readonly name: string;
  readonly pass: boolean;
  readonly exit?: number;
  readonly tail?: string;
}
