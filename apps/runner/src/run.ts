import type { AttemptEventBody, AttemptFailure, BlobRef, CompleteRequest, JobOffer, JsonValue, Yield } from "@brain/contracts";
import type { RunnerConfig } from "./config";
import type { EngineAdapter } from "./engines/port";
import type { SessionResult } from "./engines/run";
import type { Steering } from "./engines/steering";
import type { Yields } from "./engines/yields";
import type { GovernorClient } from "./governor-client";
import type { SavePoints } from "./savepoint";
import type { WorkingCopy } from "./working-copy";
import type { PlacedDocument } from "./workspace-files";

/** One attempt under way, as the parts of the runner that carry it out share it (docs/architecture.md section 8). */
export interface Run {
  readonly cfg: RunnerConfig;
  readonly client: GovernorClient;
  readonly offer: JobOffer;
  /** The attempt's own folder, with `work`, `out` and `state` in it. */
  readonly attemptDir: string;
  /** Adds to the attempt's record, with every secret taken out. */
  readonly emit: (event: AttemptEventBody) => void;
  /** The attempt's model token, its store token and every secret it leased: a command or the model may print one, so it leaves in no event, no result and no saved session. */
  readonly hidden: string[];
  /** Ends the attempt where it is: it was stopped, or its lease is gone. */
  readonly signal: AbortSignal;
  /** The same while the attempt is being set up, and also when it is asked to end: there is nothing to save yet. */
  readonly setting: AbortSignal;
  readonly yields: Yields;
  readonly steering: Steering;
  /** The documents people gave the goal: the names taken, and what was placed. */
  readonly documents: { readonly names: Set<string>; readonly placed: PlacedDocument[] };
  /** What there is of the attempt so far: its end reads it, wherever the attempt was cut off. */
  readonly sofar: { copy?: WorkingCopy | undefined; engine?: EngineAdapter; save?: SavePoints; session?: SessionResult };
}

/** How an attempt ended, before it is reported. */
export interface Ended { readonly outcome: CompleteRequest["outcome"]; readonly result: string; readonly output?: JsonValue; readonly failure?: AttemptFailure; readonly workingCopy?: BlobRef; readonly stateCommits?: Readonly<Record<string, string>>; readonly yield?: Yield }

/** Says something of how the attempt is set up in its record. */
export const say = (run: Pick<Run, "emit">, detail: string, more: Omit<Extract<AttemptEventBody, { kind: "status" }>, "kind" | "phase" | "detail"> = {}): void => run.emit({ kind: "status", phase: "setup", detail, ...more });

/** Where the documents people gave the goal are placed, under `.workspace`. */
export const DOCUMENTS = "documents";
