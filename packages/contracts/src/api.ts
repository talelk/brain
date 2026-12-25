import { z } from "zod";
import type { AuditVerifyResult } from "./audit-chain";
import type { DataLevel } from "./data";
import type { Improvement, StrategyFinding } from "./strategy";
import { MAX_REPLAYS, type CaseFacts, type CaseLast, type EvaluationReport, type PackEvaluation, type ProposalEvaluation } from "./evaluation";
import { MAX_FILE_BYTES, networkHost, PLATFORM_KINDS, type PlatformKind, type Language, type PlayFile, type Problem, type SnapshotManifest, packRef, isRemoteAddress, OutcomeInput, CommitPins } from "./files";
import { isSlug } from "./slug";
import type { TaskOutcome, VerificationRow } from "./outcome";
import type { PackExtension } from "./plugin";
import type { TaskProof } from "./proof";
import { PRIORITIES, type GoalLimitName, type LimitName, type Priority } from "./limits";
import type { RunnerResources, Size } from "./resources";
import type { ApprovalState, AttemptContext, AttemptDraft, AttemptEvent, AttemptFailure, AttemptKind, Digest, Effect, FailureCause, JsonValue, RunnerCapability, ToolOutcome, YieldReason, WaitOn } from "./protocol";
import type { ConceptFacts } from "./okf";
import { MAX_DOCUMENTS, type DocumentKind, type DocumentRef } from "./documents";

/**
 * The Governor's API (docs/architecture.md section 4): `POST /v1/command {type, input, idempotencyKey}` and `POST /v1/query {type, input}`.
 * A success answers `{output}`; a refusal answers `{error}` with the HTTP status of its code. Every entry that is not `public` or
 * `instance-admin` takes `workspaceId` and needs at least the named role there. Times are milliseconds since 1970; money is micro-USD.
 */

// --- roles and errors ---

export const ROLES = ["viewer", "member", "admin"] as const;
export type Role = (typeof ROLES)[number];
export type ApiRole = "public" | Role | "instance-admin";
/** The roles an API token may have (docs/model.md, "API tokens"): never one that edits files, secrets or members. */
export const TOKEN_ROLES = ["viewer", "member"] as const;
export type TokenRole = (typeof TOKEN_ROLES)[number];
/** A workspace's API token as its admins see it: never the token itself, which is shown once when it is made. */
export interface ApiToken {
  readonly id: string;
  readonly name: string;
  readonly role: TokenRole;
  readonly createdByName: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}
/** True when `have` may do what `need` may do. */
export const roleAtLeast = (have: Role, need: Role): boolean => ROLES.indexOf(have) >= ROLES.indexOf(need);

export const ERROR_STATUS = {
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_VERSION: 409,
  IDEMPOTENCY_CONFLICT: 409,
  LEASE_LOST: 409,
  /** An upload a goal's storage limit has no room for. */
  STORAGE_LIMIT: 409,
  INVALID_WORKSPACE: 422,
  NOT_IMPLEMENTED: 501,
  INTERNAL: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;
/** `problems` names each thing to fix: a field of the input, or a file of the workspace folder. */
export interface ApiError { readonly code: ErrorCode; readonly message: string; readonly problems?: readonly Problem[] }
export type ApiResponse<O> = { readonly output: O } | { readonly error: ApiError };
export class BrainError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly problems?: readonly Problem[]) {
    super(message);
  }
}

// --- views ---

/** `sessionId` is the session this request came with (not a secret: the token is). */
export interface User { readonly id: string; readonly name: string; readonly email: string; readonly instanceAdmin: boolean; readonly sessionId: string }
export interface WorkspaceSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly status: "active" | "archived";
  readonly role: Role;
  readonly visibility: "private" | "public";
  /** The kind of platform workspace it is (only a platform administrator sees one); null for any other. */
  readonly platform: PlatformKind | null;
  /** True when the person is not a member and sees the workspace only because it is public (always `viewer`). */
  readonly viaPublic: boolean;
}
/** A pack the workspace uses that has a newer release than the one it is pinned to (0: the shipped baseline). */
export interface PackUpdate { readonly pack: string; readonly pinned: number; readonly latest: number }
/** The last push of the workspace folder to its git remote; null when it has none or has not pushed yet. A failure's message holds no secret. */
export interface FolderPush { readonly ok: boolean; readonly atMs: number; readonly commit: string; readonly message: string }
/**
 * The parts of a snapshot no screen reads whole: the memory entries (`memory.list` pages them), the documents and the definition files.
 * `workspace.get` never sends them.
 */
export const APART = ["memory", "documents", "definitions"] as const;
/** What a tool is as most screens need it: what it may do, where it runs, and where it comes from. */
export type ToolBrief = Pick<SnapshotManifest["tools"][string], "effect" | "runs" | "source">;
/** A workspace as `workspace.get` answers it: the snapshot without what `APART` names. */
export interface Workspace extends WorkspaceSummary { readonly snapshotDigest: Digest; readonly commit: string; readonly snapshot: Omit<SnapshotManifest, (typeof APART)[number]>; /** The models it calls when it has none of its own: those of the admin workspace. */ readonly inheritedModels: ReadonlyArray<{ readonly name: string; readonly model: string; readonly workspace: string }>; readonly updates: readonly PackUpdate[]; /** The packs used as Brain ships them whose content changed with a version of Brain, and when. */ readonly baselines: ReadonlyArray<{ readonly pack: string; readonly at: number }>; readonly folderPush: FolderPush | null; /** Standing approvals Brain offers to fill in. */ readonly suggested: readonly StandingSuggestion[]; /** What Brain accepted by itself in 30 days, newest first. */ readonly learned: readonly LearnedChange[] }
/** A workspace as every screen but the tools of Settings reads it (`view: "brief"`): each tool only as far as `ToolBrief`, a fifth of the size. */
export type WorkspaceBrief = Omit<Workspace, "snapshot"> & { readonly snapshot: Omit<Workspace["snapshot"], "tools"> & { readonly tools: Readonly<Record<string, ToolBrief>> } };
/** The snapshot as the screens that read a brief hold it; a full one is one too. */
export type Snapshot = WorkspaceBrief["snapshot"];
export interface FileEntry {
  readonly path: string;
  readonly bytes: number;
  /** `workspace`, or the pack that supplies the file. */
  readonly source: string;
  /** For a workspace file: the pack whose file of the same path it replaces. */
  readonly replaces?: string;
  /** For a workspace file with history: the last commit that changed it. */
  readonly lastCommit?: { readonly message: string; readonly atMs: number };
}
/** A folder in a listing of `workspace.files`: how many files are under it (not counting `.gitkeep`), the pack when all of them are one pack's, and the last change among them. */
export interface FolderEntry { readonly path: string; readonly files: number; readonly source: string; readonly lastCommit?: { readonly message: string; readonly atMs: number } }
/** A file's text, or `binary` and no content when it is not text. */
export interface FileContent extends FileEntry {
  readonly content: string;
  readonly binary: boolean;
  /** `content` is only the start of the file's text, of a result larger than any file of the folder may be (5 MB); `bytes` counts the whole file, which is downloaded whole. */
  readonly cut?: true;
}
export interface PackSummary {
  readonly name: string;
  readonly description: string;
  readonly translations: PackExtension["translations"];
  readonly requires: readonly string[];
  /** Whether Brain ships this pack; one the admin workspace wrote or imported is used by one of its releases only. */
  readonly shipped: boolean;
  readonly agents: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description: string; readonly effect: Effect }>;
  readonly plays: ReadonlyArray<{ readonly name: string; readonly title: string; readonly description: string; readonly translations: PlayFile["translations"] }>;
}
/** What an imported pack holds, for the admin to read before releasing it: what each tool may do, where it may reach and which secrets it gets. */
export interface PackImport {
  readonly name: string;
  /** The commit of the repository the files were read from. */
  readonly commit: string;
  readonly requires: readonly string[];
  /** The files of packs it requires that its own replace. */
  readonly replaces: ReadonlyArray<{ readonly path: string; readonly pack: string }>;
  /** `effect` is the one Brain applies; `raisedFrom` is the lower one the file declares, when Brain does not take it. */
  readonly tools: ReadonlyArray<{ readonly name: string; readonly effect: Effect; readonly network: readonly string[]; readonly secrets: readonly string[]; readonly raisedFrom?: Effect; /** What the file says of a call whose outcome is unknown. */ readonly idempotent?: boolean; readonly check?: string; readonly compensate?: string }>;
  /** The commands the pack's Plays run to verify work. */
  readonly commands: ReadonlyArray<{ readonly play: string; readonly command: string }>;
  readonly agents: readonly string[];
  readonly plays: readonly string[];
  /** Its skills: files agents read, whose scripts run inside the sandbox of whoever lists them. */
  readonly skills: readonly string[];
}
/**
 * How the work of one release of a pack went over the last 30 days (docs/model.md, "Scorecards"). A goal counts once the tasks its agents
 * did in it have ended; `enough` is false under five of them, where shares say too little.
 */
export interface PackScore {
  /** 0: the pack as Brain ships it. */
  readonly release: number;
  /** Of a shipped version: whether it is what this Brain ships now, and the digest of its content. */
  readonly current?: boolean;
  readonly digest?: Digest;
  readonly goals: number;
  readonly enough: boolean;
  /** Goals whose tasks of this pack are done, each passed by its check and none accepted although it had not. */
  readonly verified: number;
  /** Of those, the goals where no check failed and nothing was done again. */
  readonly firstPass: number;
  /** Goals in which a task of the pack failed. */
  readonly failed: number;
  /** Goals counted although open: they wait for a person after a check that failed, and count as not checked. */
  readonly waiting: number;
  /** Goals started to look into a failed task of the pack. */
  readonly heals: number;
  /** Times a person had to decide, answer, check or change something of these goals. */
  readonly interventions: number;
  /** Medians over the goals, of the tasks of the pack alone. */
  readonly microUsd: number;
  readonly tokens: number;
  readonly activeMs: number;
  readonly calls: number;
  /** The release before it with enough goals that was checked more than 10 points more often: what holds this one back from a rollout. */
  readonly behind?: number;
  /** The latest test of exactly what the release holds. */
  readonly evaluation?: { readonly run: string; readonly passed: number; readonly failed: number; readonly at: number };
}
/** One pack a rollout moved, from a release to another (0: the shipped version). */
export interface PackMove { readonly pack: string; readonly from: number; readonly to: number }
/** A release a rollout held back: it did more than 10 points worse than the one before, each over five goals or more. */
export interface PackHeld {
  readonly pack: string;
  readonly release: number;
  readonly goals: number;
  readonly verified: number;
  readonly previous: number;
  readonly previousGoals: number;
  readonly previousVerified: number;
}
/** A pack as the platform workspace manages it. */
export interface PackInfo extends PackSummary {
  /** One scorecard per release that did work in the last 30 days, is in use or is the latest; the newest first, shipped versions last. */
  readonly scores: readonly PackScore[];
  /** The last release of the pack, of the admin workspace; 0 when none. */
  readonly version: number;
  /** Present when the platform workspace holds a copy: whether it differs from its last release, and what a test of it runs. */
  readonly working?: { readonly changed: boolean; readonly cases: number; readonly tests: number };
  /** The latest test of the pack; absent when it was never tested. */
  readonly evaluation?: PackEvaluation;
  readonly released: readonly number[];
  readonly usedBy: ReadonlyArray<{ readonly slug: string; readonly name: string; readonly pin: number }>;
}
/** `active` is false for a deactivated person: their role stays and works again when they are reactivated. */
export interface Member { readonly userId: string; readonly name: string; readonly email: string; readonly role: Role; readonly active: boolean }
/** A group with a role in the workspace, and the people who get it through the group. */
export interface MemberGroup { readonly groupId: string; readonly name: string; readonly role: Role; /** How many people the group has; `members` are the first six by name. */ readonly people: number; readonly members: ReadonlyArray<{ readonly userId: string; readonly name: string; readonly email: string }> }

// Users (docs/model.md, Users, invitations and groups).
export const USER_STATES = ["active", "invited", "deactivated"] as const;
export type UserState = (typeof USER_STATES)[number];
/** What an invitation gives: the instance role, workspace roles and groups. */
export interface Grants { readonly instanceAdmin: boolean; readonly workspaces: ReadonlyArray<{ readonly workspaceId: string; readonly role: Role }>; readonly groups: readonly string[] }
/** One row of the people table. An invited row is an invitation: `id` is the invitation's, and `invitationId` says so. */
export interface UserRow {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly status: UserState;
  readonly instanceAdmin: boolean;
  readonly groups: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The workspaces the person has a role in, directly or through a group. */
  readonly workspaces: number;
  readonly lastSignInAt: number | null;
  readonly createdAt: number;
  readonly invitationId?: string;
  readonly expiresAt?: number;
  /** For an invited row: what the mail server said to the email of the invitation, once it said it; absent while it is not known (or no mail is set up). It says the server took the message, never that it arrived. */
  readonly mail?: "accepted" | "failed";
  readonly grants?: Grants;
}
export interface GroupRow {
  readonly id: string;
  readonly name: string;
  /** How many people the group has; `members` are the first six by name (`users.list` with `group` reads them all). */
  readonly people: number;
  readonly members: ReadonlyArray<{ readonly userId: string; readonly name: string; readonly email: string }>;
  readonly grants: ReadonlyArray<{ readonly workspaceId: string; readonly name: string; readonly role: Role }>;
}
export interface SessionRow { readonly id: string; readonly createdAt: number; readonly expiresAt: number; readonly ipAddress: string | null; readonly userAgent: string | null; readonly current: boolean }
export interface SignInRow { readonly at: number; readonly ok: boolean; readonly ipAddress: string | null; readonly userAgent: string | null }
/** One workspace a person can reach: the role they have, and where it comes from. */
export interface AccessRow { readonly workspaceId: string; readonly slug: string; readonly name: string; readonly role: Role; readonly direct: Role | null; readonly groups: ReadonlyArray<{ readonly id: string; readonly name: string; readonly role: Role }> }
export interface UserDetail {
  readonly user: { readonly id: string; readonly name: string; readonly email: string; readonly status: Exclude<UserState, "invited">; readonly instanceAdmin: boolean; readonly createdAt: number; readonly lastSignInAt: number | null };
  readonly groups: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly sessions: readonly SessionRow[];
  readonly signIns: readonly SignInRow[];
  readonly access: readonly AccessRow[];
}
/** What `user.invite` and `user.resetLink` answer: the one-use link, shown once. */
export interface LinkOutput { readonly link: string; readonly expiresAt: number }
export interface SecretName { readonly name: string; readonly updatedAt: number }

export const TASK_STATES = ["waiting", "ready", "running", "needs_you", "done", "failed", "stopped"] as const;
/** What a list of goals is counted and grouped by (`tasks.list`): their state, their Play and the agent of their first step. */
export const GOAL_DIMENSIONS = ["state", "play", "agent"] as const;
export type GoalDimension = (typeof GOAL_DIMENSIONS)[number];
export type TaskState = (typeof TASK_STATES)[number];
/** One step of a goal as its chain shows it: the task's state, or `verified` when it is done and the last check of its round passed. */
export type ChainLink = TaskState | "verified";
/** Why a task needs a person, and what answers it. */
export type TaskNeed =
  | { readonly kind: "confirm-plan"; readonly replan?: Replan; /** The digest of `replan`: confirming or setting aside names it, so that only what was read is decided. */ readonly proposal?: Digest }
  | { readonly kind: "approval"; readonly approvalId: string }
  | { readonly kind: "answer"; readonly question: string }
  | { readonly kind: "check"; readonly findings: string; /** The reviewer asked for the same thing as the round before, so no further round was started. */ readonly repeated?: boolean;
      /** The work failed in a way another run would not mend: its answer was not the JSON asked for three times, or what it starts from does not merge. `unchanged`: a set-up changed nothing, and its answer is for the admin to read. */
      readonly cause?: "bad-answer" | "conflict" | "unchanged" }
  /** Whether a call with an effect happened is not known, and neither its tool nor a check can tell: a person says (`task.check`, pass = it happened). */
  | { readonly kind: "reconcile"; readonly callId: string; readonly tool: string; readonly since: number }
  | { readonly kind: "sign-off" }
  | { readonly kind: "judge"; readonly attemptIds: readonly string[] }
  | { readonly kind: "failed-subtask"; readonly taskId: string }
  /**
   * The goal paused for a person to continue it, change it or stop it. `scheduled`: it ran as long as its checkpoint says, and is stopped at
   * `until` when nobody answers. `budget`: one of its limits is used up (`limit`, its `value` and what is `used`; dollars, tokens,
   * milliseconds, tasks or, for `storage`, bytes). `stalled`: the work of a task moved nothing on for two slices, or (with `value`, the
   * workspace's `stagnation_tokens`, and `used`, the tokens) the goal found nothing new for that many tokens. Neither of the last two ever
   * stops by itself (`until` null).
   */
  | { readonly kind: "checkpoint"; readonly reason: "scheduled" | "budget" | "stalled"; readonly summary: string; readonly until: number | null; readonly limit?: LimitName | undefined; readonly value?: number | undefined; readonly used?: number | undefined; /** `scheduled`: since the goal started or last paused, how long it has run and how many runs of work it made. */ readonly since?: { readonly at: number; readonly runs: number; readonly ms: number } | undefined };
export interface TaskSummary {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentId: string | null;
  readonly rootId: string;
  readonly title: string;
  /** The title of the goal this task belongs to (its own title for a goal). */
  readonly goalTitle: string;
  readonly agent: string | null;
  readonly state: TaskState;
  readonly needs: TaskNeed | null;
  readonly play: string | null;
  readonly stepId: string | null;
  readonly round: number;
  /** What its runs cost, as far as it is priced: of a goal, its whole tree's; of another task, its own. */
  readonly microUsd: number;
  /** Some of it used a model that has no price and reported no cost: `microUsd` is then the least it cost, and 0 says nothing of it. */
  readonly unpriced?: true;
  /** Where none of it is priced: the tokens it read and wrote, shown in the place of money. */
  readonly tokens?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt: number | null;
  /** The name of the person who started the goal; absent for a goal a trigger started. */
  readonly createdByName?: string;
  /** How many tasks of this task's tree (itself included) wait for a person; a goal is shown as needing you when this is above zero. */
  readonly waitingForYou: number;
  /** For a task closed automatically because a newer identical one had a result: that task, its state, and when and after how many hours it was closed. */
  readonly supersededBy?: { readonly taskId: string; readonly rootId: string; readonly state: "done" | "check"; readonly hours: number; readonly at: number };
  /** For a heal task: the failed task it looks into. */
  readonly heals?: { readonly id: string; readonly rootId: string; readonly title: string };
  /** For a question put to a goal in its conversation (a goal of the Play `ask` with that goal as its `about`): that goal. */
  readonly asked?: { readonly id: string; readonly title: string };
  /** For the goal that writes down how a goal that succeeded was done: that goal. */
  readonly learns?: { readonly id: string; readonly title: string };
  /** For a goal listed by `tasks.list`: one link per task of it that does the work (a goal with no sub-task is one link), in the order they were made. */
  readonly links?: readonly ChainLink[];
  /** A goal that is done because a person accepted it although its check had not passed: it is never shown as verified. */
  readonly waived?: true;
  /** A goal that is done although a call with an effect did not go through, or is not known to have: never shown as checked, as its proof says. */
  readonly unmade?: true;
  /** A task that is done although no model checked it: its step's `sample` left it out, at this percentage (docs/model.md, "Sampling"). */
  readonly sampledOut?: number;
  /** A person paused it, or a task it is under, and it has not ended: nothing more of it starts until it is resumed. */
  readonly paused: boolean;
  /** Running, with no run of it at a runner now: its work waits, so it is shown as waiting. */
  readonly idle?: true;
  /** A task of an evaluation: the goal that holds its report (`run`), or one that replays a case (`case`). Nothing of it is real. */
  readonly evaluation?: "run" | "case";
}
/** A sub-task as the plan lists it: what it was asked and what it waits for. */
export interface SubtaskSummary extends TaskSummary { readonly goal: string; readonly waitsFor: readonly string[] }
export interface Usage { readonly microUsd: number; readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number }
export type AttemptState = "queued" | "offered" | "running" | "succeeded" | "failed" | "held" | "stopped";
/**
 * Why an agent with `[routing]` was given a model (docs/model.md, "Choosing a model by results"). `proven`: the cheapest that enough results
 * were accepted with; `unproven`: none has enough, so the trusted one; `exploring`: this task tries the least tried one; `escalated`: a later
 * round or a try after a failure goes to the trusted one; `only`: one model may be chosen.
 */
export type RouteWhy = "proven" | "unproven" | "exploring" | "escalated" | "only";
export interface AttemptRoute {
  readonly model: string;
  readonly why: RouteWhy;
  /** The model the route trusts: the last of the agent's list that may be sent the goal's data. */
  readonly trusted: string;
  /** The results of the chosen model that were judged, how many of them were accepted at the first check, and what one cost (null: not priced, or none yet). */
  readonly samples: number;
  readonly accepted: number;
  readonly acceptance: number | null;
  readonly medianMicroUsd: number | null;
  /** The figures are of work of the same kind: a Play's step, or the same words. */
  readonly similar: boolean;
  /** A candidate has no price, so the order of the agent's list said which is cheapest. */
  readonly unpriced?: true;
}
/** What came of some tasks, as ratios between 0 and 1 (null where nothing says). */
export interface RouteMeasures {
  /** Tasks that ended, and those among them a check judged. */
  readonly tasks: number;
  readonly samples: number;
  readonly accepted: number;
  /** Accepted at the first check, of those judged. */
  readonly acceptance: number | null;
  /** Done and checked, of those that ended. */
  readonly verified: number | null;
  /** What a verified one cost, and how long its runs ran: the median. */
  readonly medianMicroUsd: number | null;
  readonly medianActiveMs: number | null;
  /** A person was asked or stepped in. */
  readonly asked: number | null;
  /** Of those with a failed check or run, how many were done in the end; and how many failed more than once. */
  readonly recovered: number | null;
  readonly failedAgain: number | null;
}
export interface Attempt {
  readonly id: string;
  readonly taskId: string;
  readonly kind: AttemptKind;
  readonly agent: string;
  readonly state: AttemptState;
  readonly round: number;
  readonly runner: string | null;
  readonly engine: string | null;
  readonly model: string | null;
  /** Why it was given that model, for the work of an agent with `[routing]`. */
  readonly route?: AttemptRoute;
  readonly result: string | null;
  readonly failure: AttemptFailure | null;
  readonly usage: Usage;
  /** False when the attempt used tokens nothing put a price on: its model has no prices in `brain.toml` and the model server reported no cost. */
  readonly priced: boolean;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  /** When its latest save point was recorded: a lost runner loses nothing saved by then. */
  readonly savepointAt: number | null;
  /** What it was given, once offered, for an attempt that reads a task; left out of the summary view. */
  readonly context?: AttemptContext;
  /** What its runner held for it, once it was given to one that runs a sandbox for it. */
  readonly reserve?: Size;
  /** A check attempt that runs a step's or a project's verifications, with no model. */
  readonly verify?: true;
  /** Why it ended on purpose before its work did, when it did: the work went on, or waits to, in a later attempt. */
  readonly yield: YieldReason | null;
  /** While it runs: the last few things it did, oldest first (at most five). */
  readonly doing?: readonly QueueAction[];
  /** A plan attempt that changes the goal's plan. */
  readonly replan?: true;
  /** While it is queued for a wait for something outside Brain that has not ended: what it waits for. */
  readonly wait?: Extract<Wait, { kind: "external" }>;
}
export interface Check {
  readonly id: number;
  readonly taskId: string;
  readonly round: number;
  readonly by: { readonly kind: "agent" | "person"; readonly id: string; readonly name: string };
  readonly pass: boolean;
  readonly score: number | null;
  readonly findings: string;
  readonly at: number;
  /** For a check Brain made by running something: what each verification came to. */
  readonly verification?: readonly VerificationRow[];
}
/** Whether a proposed change of a workspace's files adds, changes or removes a thing. */
export type PreviewChange = "added" | "changed" | "removed";
/** One thing a change proposes, with what an approver weighs. `fields` names what differs in a changed one. */
interface Previewed<K extends string, F> { readonly kind: K; readonly name: string; readonly change: PreviewChange; readonly fields: readonly string[]; readonly facts: F }
export interface PreviewAgent {
  readonly description: string; readonly tools: ReadonlyArray<{ readonly name: string; readonly effect: Effect }>; readonly native: "none" | "read" | "all";
  readonly limits: { readonly turns: number; readonly tokens: number; readonly spendUsd: number }; readonly engines: readonly string[]; readonly model?: string; /** `[routing]`: the models it chooses among, cheapest first, and what it asks of a cheaper one. */ readonly routing?: { readonly models: readonly string[]; readonly minAcceptance: number; readonly minSamples: number }; readonly skills: readonly string[]; readonly commandsCallModel?: true;
  /** Who may hand it work, as it would be (empty: anyone), and as it was when that changed. */
  readonly startedBy: readonly string[]; readonly startedByWas?: readonly string[];
}
export interface PreviewTool {
  readonly description: string; readonly effect: Effect; readonly hosts: readonly string[];
  /** The secrets the tool is given; `set` says whether one was set when the change was proposed (left out for a pack's tool, which runs elsewhere). */
  readonly secrets: ReadonlyArray<{ readonly name: string; readonly set?: boolean }>;
  /** What carries it out: a script in a sandbox, Brain itself, an MCP server or a command of the runner's host. */
  readonly runs: "script" | "brain" | "mcp" | "host";
}
export interface PreviewPlay {
  readonly title: string; readonly description: string; readonly inputs: readonly string[];
  readonly steps: ReadonlyArray<{ readonly id: string; readonly agent: string; readonly approve?: true; readonly reviewBy?: string; /** The share of its results a reviewer judges, when the step names one. */ readonly sample?: number; readonly judge?: string; readonly targetScore?: number }>;
  /** Commands the Play's steps run to prove the work. */
  readonly commands: readonly string[];
  readonly webhook?: string;
}
export interface PreviewSchedule { readonly title: string; readonly cron: string; readonly timezone: string; /** The next three times, worked out when the change was proposed. */ readonly next: readonly number[]; readonly paused: boolean }
export interface PreviewLimit { readonly before: JsonValue; readonly after: JsonValue }
export interface PreviewText { readonly title: string }
/** What a proposed change adds, changes or removes, read from the manifest as it is and as it would be (docs/model.md, "Setting up in plain words"). */
export type PreviewItem =
  | Previewed<"agent", PreviewAgent>
  | Previewed<"tool", PreviewTool>
  | Previewed<"play", PreviewPlay>
  | Previewed<"schedule", PreviewSchedule>
  | Previewed<"limit", PreviewLimit>
  | Previewed<"skill" | "memory" | "document", PreviewText>;
export type PreviewKind = PreviewItem["kind"];
/** Exactly what an approver is shown and what their decision is bound to, through `subjectDigest`. */
export interface ApprovalSubject {
  readonly tool: string;
  readonly toolDigest: Digest;
  readonly input: JsonValue;
  readonly inputDigest: Digest;
  readonly taskId: string;
  readonly snapshotDigest: Digest;
  /** For a pull request: the diff the approver reads, the state commit that would be opened (its tree becomes the branch), and the commit of the project it is made on (absent: the branch head). */
  readonly patchDigest?: Digest;
  readonly stateCommit?: string;
  readonly baseCommit?: string;
  /** For a change of a workspace's files: what it adds, changes and removes, and the files it changes that no item accounts for. */
  readonly preview?: readonly PreviewItem[];
  /** For a change the `optimizer` proposes: what it is expected to do, as Brain found it in the record. */
  readonly expected?: readonly StrategyFinding[];
  /** For one, the files as they were before it: what a revert writes back. */
  readonly replaces?: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly unexplained?: readonly string[];
  /**
   * For a heal's or a learning task's change: it touches only what Brain may accept by itself where the workspace allows it (docs/model.md,
   * "What Brain accepts by itself"), and the folder's own files it writes as they were (null: the folder did not hold it), which Undo writes back.
   */
  readonly safe?: true;
  readonly before?: ReadonlyArray<{ readonly path: string; readonly content: string | null }>;
}
/** A standing approval Brain offers to fill in, from calls people approved again and again (docs/model.md, "A tool"). */
export interface StandingSuggestion {
  readonly tool: string;
  /** What the standing approval would list: these targets, with those the tool's standing approval already has. */
  readonly targets: readonly string[];
  readonly per_day: number;
  /** `YYYY-MM-DD`, 90 days ahead. */
  readonly until: string;
  /** How many such calls people approved in 30 days. */
  readonly approved: number;
}
/** A change Brain accepted by itself (docs/model.md, "What Brain accepts by itself"), for the list in Settings. */
export interface LearnedChange {
  readonly approvalId: string;
  readonly taskId: string;
  readonly message: string;
  readonly verdict: "improved" | "unchanged";
  readonly at: number;
  /** The files as they were: what Undo writes back (null: remove it). */
  readonly before: ReadonlyArray<{ readonly path: string; readonly content: string | null }>;
  /** Undo still fits: every file the change wrote is as it wrote it. */
  readonly undoable: boolean;
  /** The files are as they were before it again: it was undone. */
  readonly undone: boolean;
}
/** What came of the day before, for a person (docs/model.md, "The daily digest"). */
export interface DailyDigest {
  /** The UTC day, `YYYY-MM-DD`. */
  readonly day: string;
  readonly finished: number;
  readonly failed: number;
  readonly learned: number;
  readonly microUsd: number;
  /** What waits for the person now. */
  readonly waiting: number;
}
export interface Approval {
  readonly id: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly taskTitle: string;
  /** The goal the task belongs to. */
  readonly rootTaskId: string;
  readonly goalTitle: string;
  readonly attemptId: string;
  readonly agent: string;
  readonly tool: string;
  readonly effect: Effect;
  readonly subject: ApprovalSubject;
  readonly subjectDigest: Digest;
  readonly state: ApprovalState;
  /** True when a standing approval of `brain.toml` covered the call. */
  readonly standing: boolean;
  readonly requestedAt: number;
  readonly expiresAt: number | null;
  readonly decidedBy: { readonly id: string; readonly name: string } | null;
  readonly decidedAt: number | null;
  readonly reason: string | null;
  readonly version: number;
  /** Of a change of the workspace's files (`workspace.fix`): how it did on past work. Approval waits while it runs. */
  readonly evaluation?: ProposalEvaluation;
  /** Of a change proposed to how work is done: by the optimizer, or taking one back. Approving it runs no task again. */
  readonly tuning?: "optimize" | "revert";
  /** Of a change proposed by a set-up goal: how often the admin may still ask for changes. */
  readonly setup?: { readonly revisionsLeft: number };
  /** Of an applied fix of a failed task: how that task ended when it ran again. */
  readonly fixed?: { readonly outcome: "verified" | "failed"; readonly at: number };
  /** For a `workspace.fix` that was approved and then made: when it was made. */
  readonly applied?: { readonly at: number };
  /** Approved by Brain's rule, not a person (docs/model.md, "What Brain accepts by itself"), on this verdict of its trial. */
  readonly rule?: { readonly verdict: "improved" | "unchanged" };
  /** Of `approval.get`, for a pending call of a kind people approved again and again: the standing approval Brain would fill in. */
  readonly suggested?: StandingSuggestion;
}
export interface ToolCall {
  readonly id: string;
  readonly attemptId: string;
  readonly tool: string;
  readonly effect: Effect;
  readonly input: JsonValue;
  readonly output: JsonValue | null;
  readonly outcome: ToolOutcome | "pending";
  readonly approvalId: string | null;
  readonly at: number;
  /** It was started and whether it happened is not known: its outcome is `failed` until Brain or a person finds out. */
  readonly unknown?: true;
  /** For a call that was unknown: whether it happened, and who found out. */
  readonly reconciled?: Reconciled;
  /** The tool that undoes this call, as its tool file names it; Brain never runs it. */
  readonly compensate?: string;
  /** Not made again: an earlier run of the work had done it, and this one was answered from the record. */
  readonly replayed?: true;
  /** A call of a replay: answered from the recordings of its evaluation case, and never made. */
  readonly mocked?: true;
  /** Not run: the tool's answers are reused, and this is the answer a run gave at this time. */
  readonly reusedFrom?: number;
}
/** How an unknown call was settled: by making it again (`repeat`), by the tool's `check`, by looking at the other side (`brain`) or by a person. */
export interface Reconciled { readonly happened: boolean; readonly by: "repeat" | "check" | "brain" | "person"; readonly name?: string; readonly findings?: string; readonly at: number }
export interface Note { readonly id: number; readonly taskId: string; readonly author: string; readonly text: string; readonly at: number; /** A person said it to the goal: every later run reads it as a direction. */ readonly direction?: true; /** A direction a person set aside with the change it asked for: no run reads it. */ readonly discarded?: true }
export interface ArtifactLink { readonly digest: Digest; readonly name: string; readonly kind: string; readonly mediaType: string; readonly bytes: number; readonly attemptId: string | null }
export interface PullRequest { readonly taskId: string; readonly project: string; readonly branch: string; readonly url: string; readonly number: number; readonly state: string; readonly at: number }
/**
 * What a task's lists leave out, for a task with more than they hold: how many earlier entries of each, and for the runs left out how long
 * they worked, whether one of them used a model with no price, and per task how many they are, and how many of those worked or planned. The
 * record keeps them all.
 */
export interface Omitted {
  readonly attempts: number; readonly checks: number; readonly toolCalls: number; readonly approvals: number; readonly notes: number; readonly artifacts: number; readonly activeMs: number;
  readonly runsOf: Readonly<Record<string, { readonly all: number; readonly work: number }>>;
  /** With `toolCalls` above 0: the call to give `task.calls` as `before`, to read the calls older than the oldest the list holds. */
  readonly callsBefore?: string;
}
/**
 * Everything a goal's page shows of a task and of what is under it. `task.get` with `view: "summary"` leaves out the tool calls, whose
 * inputs and outputs grow with the work, and answers `toolCalls` empty; `toolCallCount` and `unknownCalls` are the same in both views.
 * Each list is bounded: it holds the newest entries and what is needed to read the task as it stands (`Omitted` counts the rest).
 */
export interface Task extends TaskSummary {
  /** For the goal of an evaluation and for the goals that replay its cases: the evaluation as it stands. */
  readonly report: EvaluationReport | null;
  readonly goal: string;
  /** For a goal started from a Play: what the person gave it, by the name of the input. Null for any other task. */
  readonly inputs: Readonly<Record<string, JsonValue>> | null;
  readonly result: string | null;
  readonly output: JsonValue | null;
  readonly snapshotDigest: Digest;
  /** What the task holds (docs/model.md, "What a model may receive"): only a model that may be sent it works on it. */
  readonly data: DataLevel;
  readonly createdBy: string;
  readonly waitsFor: readonly string[];
  /** The task's priority and pause (its own, else its goal's), and for a task that is queued why it is not running: see `Wait`. */
  readonly steer: { readonly priority: Priority; readonly paused: boolean };
  readonly queued: { readonly taskId: string; readonly title: string; readonly stepId: string | null; readonly wait: Wait; readonly rank: number | null; readonly startsAt: number | null } | null;
  readonly settings: { readonly reviewBy: string | null; readonly maxRounds: number; readonly targetScore: number | null; readonly approve: boolean; readonly when: string | null; readonly candidates: number | readonly string[] | null; readonly judge: string | null };
  readonly subtasks: readonly SubtaskSummary[];
  readonly attempts: readonly Attempt[];
  readonly checks: readonly Check[];
  readonly approvals: readonly Approval[];
  readonly toolCalls: readonly ToolCall[];
  /** How many calls were recorded for the task and what is under it. */
  readonly toolCallCount: number;
  /** For a task with more than the lists hold: what each leaves out. */
  readonly omitted?: Omitted;
  /** The calls of them whose outcome is not known yet. */
  readonly unknownCalls: readonly ToolCall[];
  /** What the planner made of the goal, from its latest plan that was used; null for a task nothing planned. */
  readonly plan: TaskPlan | null;
  readonly notes: readonly Note[];
  readonly artifacts: readonly ArtifactLink[];
  readonly pullRequests: readonly PullRequest[];
  readonly usage: Usage;
  /** What the goal it belongs to may use and has used; null when no limit of a goal applies to it. */
  readonly budget: GoalBudget | null;
  /** For a goal: what must be true when it is done, with what its checks found. Null when it has none. */
  readonly outcome: TaskOutcome | null;
  /** For a goal: what the record shows it has achieved, counted from facts. Null for a sub-task. */
  readonly progress: GoalProgress | null;
  /** For a goal that ended: its proof of work, as long as it is kept, and until when. Null for a sub-task and for a goal that has not ended. */
  readonly proof: TaskProof | null;
  /** For a goal, in the full view: its whole state as one text that another agent, or another goal, can go on from (docs/model.md, "Handing work to another agent"). */
  readonly handoff: string | null;
  /** For a task that may be handed to another agent: the other agents of its snapshot, each with what it lacks of what the task needs. */
  readonly handover: { readonly agents: ReadonlyArray<{ readonly name: string; readonly lacks: readonly string[] }> } | null;
  /** For a failed task: the heal task that looks into it, once there is one. */
  readonly heal: { readonly taskId: string; readonly state: TaskState } | null;
  /** For a goal that succeeded: the goal that writes down how it was done, as a skill. */
  readonly learned: { readonly taskId: string; readonly state: TaskState } | null;
  /** For a goal: the documents it was given, with its directions, oldest first; empty for a goal given none and for a sub-task. */
  readonly documents: readonly TaskDocument[];
  readonly version: number;
}
/** A document a goal was given: where it is kept in Files, whether it still is, who attached it and when, and whether it came with a direction. */
export interface TaskDocument extends DocumentRef { readonly by: string; readonly at: number; readonly direction: boolean; readonly present: boolean }
export type { DocumentKind, DocumentRef };
/** What the planner said it understood and will do (`summary`), and the agents it was given other than it asked for. */
export interface TaskPlan { readonly summary: string; readonly moved: readonly string[] }
/** A task of a goal in a proposed change of its plan. */
export interface ReplanStep {
  readonly id: string; readonly title: string; readonly stepId: string | null; readonly agent: string | null; readonly started: boolean;
  /** Why it is done again or dropped. */
  readonly why?: string;
  /** Its new words, when the change rewrites them. */
  readonly goal?: string;
  /** The agent it goes to, when the change gives it to another. */
  readonly to?: string;
  /** Done again because it builds on this task, which the change does again or drops. */
  readonly because?: string;
  /** What it already did that changes something outside its sandbox: nothing undoes it. */
  readonly effects: readonly OutsideEffect[];
}
/**
 * Something a task did outside its sandbox: calls of a tool on what they were made on (`unsure`: whether they happened is not known), a pull
 * request it opened, or how many more calls there are than are listed.
 */
export type OutsideEffect = { readonly tool: string; readonly on: string; readonly times: number; readonly unsure?: true } | { readonly pull: string } | { readonly more: number };
/**
 * A change of a goal's plan after a direction, or when the goal stopped finding anything new (docs/model.md, "Steering a goal"): what is
 * kept, done again, dropped and added. For a goal that is one agent's work with a direction a person must allow, all four are empty.
 */
export interface Replan {
  readonly reason: "direction" | "stalled";
  /** What the planner says the change comes to; empty when no planner was asked. */
  readonly summary: string;
  /** The notes of the directions it answers: kept from the work until confirmed when an API token gave one, set aside when discarded. */
  readonly directions: readonly number[];
  readonly byToken?: true;
  /** The goal's first plan was not confirmed yet: confirming this confirms the goal. */
  readonly initial?: true;
  readonly keep: readonly ReplanStep[];
  readonly redo: readonly ReplanStep[];
  readonly drop: readonly ReplanStep[];
  readonly add: ReadonlyArray<{ readonly title: string; readonly goal: string; readonly agent: string; readonly after: readonly string[] }>;
  /** Agents the change names that were replaced by one that can do the task. */
  readonly moved: readonly string[];
}
/**
 * One limit of a goal: its `value` (the file's and what was added to it) and what its tasks have `used`, heals included. Dollars, tokens or
 * milliseconds.
 */
export interface GoalLimit { readonly name: GoalLimitName; readonly value: number; readonly used: number }
export interface GoalBudget { readonly limits: readonly GoalLimit[] }
/**
 * The progress of a goal (docs/model.md, "Progress"), counted from the record and never asked of a model: criteria met, verifications that
 * pass, pieces of evidence, how many of them the latest run added, the tokens used since the last one, and the bytes its files take of its
 * storage limit (null: no limit).
 */
export interface GoalProgress {
  readonly criteria: { readonly met: number; readonly total: number };
  readonly verifications: { readonly passing: number; readonly total: number };
  readonly evidence: number;
  readonly fresh: number;
  readonly tokensSinceEvidence: number;
  readonly storage: { readonly bytes: number; readonly limitBytes: number | null };
}
/** `unpriced`: a model of the workspace has no price, so a cap cannot count what it costs (docs/model.md, "Cost"). */
export interface Spend { readonly todayMicroUsd: number; readonly capMicroUsd: number; readonly unpriced: boolean }
export interface UsageSummary {
  readonly spend: Spend;
  readonly total: Usage;
  readonly byDay: ReadonlyArray<Usage & { readonly day: string }>;
  readonly byAgent: ReadonlyArray<Usage & { readonly agent: string }>;
  readonly byModel: ReadonlyArray<Usage & { readonly model: string }>;
}
/** Why a queued task is not running yet, in the order the Governor checks (docs/model.md, The queue). */
export type Wait =
  | { readonly kind: "slot"; readonly ahead: number }
  /** A slot is free, and no runner that can take it has the memory or the CPU it needs: `needMb` of them, `freeMb` the most one has free. */
  /** `over`: its sandbox ran out of that much memory and no runner online gives one more. */
  | { readonly kind: "resources"; readonly needMb: number; readonly freeMb: number; readonly needMillicores: number; readonly freeMillicores: number; readonly over?: number }
  | { readonly kind: "running-tasks"; readonly used: number; readonly limit: number }
  /** `until` is the start of the next UTC day, when the cap's count starts again. */
  | { readonly kind: "daily-cap"; readonly spentMicroUsd: number; readonly capMicroUsd: number; readonly until: number }
  /** A call of the task has an effect whose outcome is not known yet: nothing more of it runs until it is. */
  | { readonly kind: "reconcile"; readonly tool: string }
  /** A limit of its goal leaves nothing for another attempt: used up, or held by the attempts that run. */
  | { readonly kind: "goal-budget"; readonly limit: GoalLimitName | "storage"; readonly value: number; readonly used: number }
  /** It waits for a person, with no runner in use. `change`: what waits for approval is a change of the workspace's files. */
  | { readonly kind: "person"; readonly need: TaskNeed["kind"]; readonly change?: true }
  | { readonly kind: "capability"; readonly what: "agent" | "engine" | "capability"; readonly missing: string }
  | { readonly kind: "no-runner" }
  /** No online runner serves the workspace's trust domain; `domain` is null when the workspace names none and every online runner is kept for one. */
  | { readonly kind: "domain"; readonly domain: string | null }
  | { readonly kind: "task"; readonly taskId: string; readonly title: string; readonly stepId: string | null }
  | { readonly kind: "paused-workspace" }
  | { readonly kind: "paused-task" }
  | { readonly kind: "unready"; readonly problem: "no-model" | "data-class" | "model-key" | "engine-model" | "credential" | "prompt"; readonly name: string }
  | { readonly kind: "backoff"; readonly until: number; readonly tries: number; readonly cause?: FailureCause; /** No model could be reached: it waits for one, and no try is used. */ readonly outage?: true }
  /**
   * It waits for something outside Brain (`task.wait`), with no runner in use: `why` is the agent's words, `until` when it is woken at the
   * latest, `name` the check's tool or the event, and `next` when its check runs next.
   */
  /** Its goal's plan is being changed: nothing new of the goal starts until the change is made or set aside. */
  | { readonly kind: "replan" }
  | { readonly kind: "external"; readonly on: WaitOn; readonly why: string; readonly until: number; readonly name?: string; readonly next?: number };
/** One task waiting to start. `rank` is its place in dispatch order (from 1); null for one that waits for another task or is held. */
export interface QueueItem {
  readonly taskId: string;
  readonly rootId: string;
  readonly title: string;
  /** The Play step the task runs: a title equal to it is one nobody wrote, and is shown as words. */
  readonly stepId: string | null;
  readonly goalTitle: string;
  /** The goal belongs to an evaluation, so its name is one Brain gave it. */
  readonly evaluation?: true;
  /** The goal looks into or learns from another, so its name is one Brain gave it. */
  readonly made?: true;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  readonly agent: string | null;
  readonly kind: AttemptKind;
  /** A check that runs verifications, with no model. */
  readonly verify?: true;
  readonly priority: Priority;
  readonly paused: boolean;
  readonly rank: number | null;
  readonly since: number;
  readonly wait: Wait;
  /** When it will probably start, from the median duration of recent attempts of its kind; null when that cannot be known. */
  readonly startsAt: number | null;
  /** The caller may steer it (a member of its workspace). */
  readonly canSteer: boolean;
}
/** An attempt in a runner's slot. */
export interface QueueRun {
  readonly attemptId: string;
  readonly taskId: string;
  readonly rootId: string;
  readonly title: string;
  readonly stepId: string | null;
  readonly goalTitle: string;
  /** The goal belongs to an evaluation, so its name is one Brain gave it. */
  readonly evaluation?: true;
  /** The goal looks into or learns from another, so its name is one Brain gave it. */
  readonly made?: true;
  readonly agent: string;
  readonly kind: AttemptKind;
  readonly verify?: true;
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  readonly startedAt: number | null;
  readonly tokens: number;
  readonly microUsd: number;
  /** What the attempt did last, oldest first (at most five): a call of a tool, a native call, a line of its own words, a phase. */
  readonly doing: readonly QueueAction[];
}
/** One thing an attempt did, as a short label: the tool or native call named, or the first words it said. */
export interface QueueAction { readonly kind: "tool" | "native" | "text" | "status"; readonly label: string; readonly at: number }
export interface QueueRunner {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly domains: readonly string[];
  readonly slots: number;
  readonly freeSlots: number;
  /** What it may hold and what its attempts hold of it now; null until it has said. */
  readonly resources: RunnerUse | null;
  /** Only for an instance admin; empty for anyone else. */
  readonly engines: readonly string[];
  readonly capabilities: readonly string[];
  readonly occupied: readonly QueueRun[];
  /** Slots held by a workspace the caller does not see. */
  readonly hiddenOccupied: number;
}
export interface Queue {
  readonly now: number;
  readonly runners: readonly QueueRunner[];
  /** Ready tasks in the order the Governor will start them, then those held (paused, backoff). Only workspaces the caller sees. */
  readonly waiting: readonly QueueItem[];
  /** How many tasks that wait for their next try are not listed in `waiting`: only the soonest 100 are. */
  readonly later: number;
  /** Tasks that wait for another task, oldest first (at most 100). */
  readonly blocked: readonly QueueItem[];
  /** How many waiting tasks are in workspaces the caller does not see. */
  readonly hidden: number;
  readonly running: number;
  /** Workspaces whose queue is paused, among those the caller sees. */
  readonly paused: ReadonlyArray<{ readonly id: string; readonly slug: string; readonly name: string }>;
  readonly admin: boolean;
  /**
   * How many there are, always: the screens that draw no rows (the Work tabs' badge, Live) ask `view: "counts"`, which leaves `waiting` and `blocked`
   * empty and costs a few hundred bytes where the lists are 150 KB at a thousand goals.
   */
  readonly counts: QueueCounts;
}
/** `waiting`: every task in the list; `due`: those a runner could take now (not waiting for a next try or for something outside Brain); `byTask`: those listed as waiting for another task; `dueByWorkspace`: `due` by workspace slug. */
export interface QueueCounts { readonly waiting: number; readonly due: number; readonly byTask: number; readonly dueByWorkspace: Readonly<Record<string, number>> }
/** The windows Insights can look over, in days. */
export type InsightDays = 7 | 30 | 90;
/** One thing time or money went to, over the window. `msPerDay` and `microPerDay` have one entry per day of `Insights.days`. */
export interface InsightRank {
  readonly key: string;
  /** The name to show: a workspace's name, an agent, a Play's title; empty for goals typed in words (no Play). */
  readonly label: string;
  readonly attempts: number;
  /** Time attempts ran, in ms. */
  readonly ms: number;
  readonly microUsd: number;
  readonly tokens: number;
  readonly msPerDay: readonly number[];
  readonly microPerDay: readonly number[];
}
/** `failed` counts calls that failed or were refused; `unknown`, those of them whose outcome is not known yet. */
export interface InsightTool { readonly tool: string; readonly calls: number; readonly failed: number; readonly unknown: number; readonly ms: number; readonly perDay: readonly number[] }
/** p50 and p90 by nearest rank (the value at place ceil(p x n) of the n sorted values), in ms. */
export interface InsightPercentiles { readonly key: string; readonly label: string; readonly n: number; readonly p50: number; readonly p90: number }
export type FailureBucket = "limits" | "stalled" | "setup" | "engine" | "checks" | "other";
export interface InsightFailure {
  readonly bucket: FailureBucket;
  readonly count: number;
  /** The five most recent. */
  readonly tasks: ReadonlyArray<{ readonly id: string; readonly rootId: string; readonly title: string; readonly goalTitle: string; readonly workspaceSlug: string; readonly at: number }>;
}
/** How an agent's work came out with one model on one engine, over the 90 days routing reads (docs/model.md, "Choosing a model by results"). */
export interface InsightRoute extends RouteMeasures {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly workspace: string;
  readonly agent: string;
  readonly model: string;
  readonly engine: string | null;
  /** For an agent with `[routing]`: the model it trusts, another it may choose, or neither. */
  readonly routing: "trusted" | "candidate" | null;
  /** The model the route gives the next task of no particular kind, outside its exploring tenth. */
  readonly chosen?: true;
}
/** The eleven outcome measures of docs/model.md, "Outcome measures", in the order Insights shows them. */
export type KpiName = "verified-success" | "cost-per-verified" | "attention" | "recovery" | "wasted" | "intervention" | "autonomous" | "capitalization" | "learning" | "resource" | "evidence";
/** Why a measure has no value: what it is worked out from does not exist in the window. It is then not measured, never zero. */
export type KpiMissing = "no-goals" | "no-verified" | "no-interrupted" | "no-usage" | "no-price" | "no-patterns" | "no-trials" | "no-reservations" | "no-criteria" | "no-wait";
/**
 * One measure over one window. `value` is a share from 0 to 1 (`verified-success`, `recovery`, `wasted`, `autonomous`, `evidence`), micro-USD
 * (`cost-per-verified`), a ratio (`intervention`: decisions per verified goal; `capitalization`: capabilities per recurring pattern;
 * `attention`: verified goals per minute the goals waited for a person, `part` verified goals over `of` minutes), the
 * change of the pass share a tried change made, from -1 to 1 (`learning`), or verified goals per reserved CPU-hour (`resource`). Null exactly
 * when `missing` says why.
 */
export interface KpiFigure {
  readonly value: number | null;
  readonly missing?: KpiMissing;
  /** What was divided by what, for the measures that are a count over a count. */
  readonly part?: number;
  readonly of?: number;
  /** `resource`: verified goals per reserved GB-hour. */
  readonly perGbHour?: number;
  /** `verified-success`: the share of the goals in which a person sent work back, which says how lenient the other checks were. */
  readonly sentBack?: number;
  /** `intervention`: the decisions the work was set up to ask for (approvals, plan confirmations, sign-offs, scheduled pauses), not counted in it. */
  readonly planned?: number;
  /** `cost-per-verified`: some of the work used a model with no price, so the real cost is higher. */
  readonly unpriced?: true;
}
/** A measure over the window asked for (`now`) and the window of the same length before it. */
export interface Kpi { readonly name: KpiName; readonly now: KpiFigure; readonly before: KpiFigure }
/** What a person who steers asks of the past: see docs/model.md, "The timeline and Insights". Days are the caller's own (`timeZone`, an IANA name). */
export interface Insights {
  readonly now: number;
  /** Local days (`YYYY-MM-DD`), oldest first, the last one today. */
  readonly days: readonly string[];
  /** The outcome measures of the window and of the one before it, always eleven. */
  readonly kpis: readonly Kpi[];
  readonly totals: { readonly goals: number; readonly done: number; readonly failed: number; readonly stopped: number; readonly asked: number; readonly attempts: number; readonly microUsd: number; readonly tokens: number; readonly runMs: number };
  /** Goals started per day. */
  readonly calendar: readonly number[];
  /** Attempts started by weekday (0 is Monday) and hour: index `weekday * 24 + hour`. */
  readonly load: readonly number[];
  /** Per day: goals finished done, goals failed, and times a person was asked (approvals requested and questions asked). */
  readonly outcomes: ReadonlyArray<{ readonly done: number; readonly failed: number; readonly asked: number }>;
  readonly byWorkspace: readonly InsightRank[];
  readonly byAgent: readonly InsightRank[];
  readonly byPlay: readonly InsightRank[];
  readonly byTool: readonly InsightTool[];
  /** Goals of each Play, start to finish. */
  readonly playDurations: readonly InsightPercentiles[];
  /** Attempts of each agent, run time. */
  readonly agentDurations: readonly InsightPercentiles[];
  /** Per day: how long attempts waited between being queued and starting (n is 0 on a day with none). */
  readonly queueWait: ReadonlyArray<{ readonly n: number; readonly p50: number; readonly p90: number }>;
  readonly failures: readonly InsightFailure[];
  /** Goals started more than once with the same Play and inputs, or the same words. */
  readonly repeats: ReadonlyArray<{ readonly label: string; readonly play: string | null; readonly count: number; readonly microUsd: number; readonly lastTaskId: string; readonly workspaceSlug: string; readonly lastAt: number }>;
  /** The routes table: the agents' results by model, of the last 90 days whatever the window; at most 60 rows, the most used first. */
  readonly routes: readonly InsightRoute[];
  /** The changes Brain proposed about how work is done, the newest first, 20 at most. */
  readonly improvements: readonly Improvement[];
}
/** One day of a workspace's work, UTC: goals finished (done) and what the day cost. */
export interface OverviewDay { readonly day: string; readonly done: number; readonly microUsd: number }
/** One thing that happened to a task, as the Live feed tells it: a task finished, failed, started or needs a person, a check, an approved call. `id` is the audit event's position, so the same event is never told twice. */
export interface OverviewEvent {
  readonly id: number;
  readonly at: number;
  readonly type: "task.done" | "task.failed" | "task.stopped" | "task.running" | "task.needs_you" | "task.checked" | "approval.approved";
  readonly workspaceId: string;
  readonly taskId: string;
  readonly rootId: string;
  readonly goalTitle: string;
  readonly title: string;
  readonly stepId: string | null;
  readonly agent: string | null;
  readonly goal: boolean;
  /** For `task.needs_you`, what the task waits for. */
  readonly need: TaskNeed["kind"] | null;
  /** For `task.checked`, whether the check passed. */
  readonly pass: boolean | null;
  /** For the `task.done` of a goal: done in part (`TaskSummary.unmade`). */
  readonly unmade?: true;
}
/** What one of the caller's workspaces is doing: counts of today, last two weeks, projects. */
export interface OverviewWorkspace {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: Role;
  readonly visibility: "private" | "public";
  readonly platform: PlatformKind | null;
  /** Packs with a newer release than the one used. */
  readonly updates: number;
  readonly viaPublic: boolean;
  readonly projects: readonly string[];
  /** The decisions the caller can take there, as `inbox` counts them. */
  readonly needsYou: number;
  /** Goals started or running that wait for nothing from a person. */
  readonly running: number;
  /** Attempts in a runner now, and queued attempts waiting for one. */
  readonly attemptsRunning: number;
  readonly attemptsWaiting: number;
  readonly doneToday: number;
  readonly failedToday: number;
  /** Tasks under a goal that ended in the last hour, counted whatever the number of tasks; `goals` are the goals themselves that ended in it (a goal is not a task: a goal of ten steps is one goal and ten tasks). */
  readonly lastHour: { readonly done: number; readonly failed: number; readonly goals: { readonly done: number; readonly failed: number } };
  readonly spend: Spend;
  readonly lastActivityAt: number | null;
  /** The last 14 days, oldest first, every day present; the last one is today. */
  readonly days: readonly OverviewDay[];
}
/**
 * What a decision that waits for a person is: a call to approve, a question to answer, a plan to confirm, a result to check, to sign off or
 * to choose, a checkpoint, a call whose outcome only a person can tell, a sub-task that failed, or a memory entry an agent proposes.
 */
export const INBOX_KINDS = ["approval", "answer", "plan", "check", "sign-off", "judge", "checkpoint", "reconcile", "failed", "memory"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
/** How the Inbox lists what waits when it is grouped: the decisions of one workspace, of one goal or of one kind stand together. */
export const INBOX_GROUPS = ["workspace", "goal", "kind"] as const;
export type InboxGroup = (typeof INBOX_GROUPS)[number];
/** One thing that waits for the caller (docs/model.md, "The inbox"). `key` names it as long as it waits. */
export interface InboxItem {
  readonly key: string;
  readonly kind: InboxKind;
  readonly workspace: { readonly id: string; readonly slug: string; readonly name: string; readonly role: Role };
  /** The task that waits; for a memory entry the task that proposed it, when it is still kept. */
  readonly task?: TaskSummary;
  /** For `approval`: the call, as the approver is shown it. */
  readonly approval?: Approval;
  /** For `memory`: the entry. */
  readonly proposal?: MemoryProposal;
  readonly since: number;
  /** When it ends by itself with no answer (an approval expires, a scheduled checkpoint stops the goal); null when it never does. */
  readonly dueAt: number | null;
}
export interface Inbox {
  /** One page: what ends within a day first, then by priority, then what has waited longest. */
  readonly items: readonly InboxItem[];
  /** Everything the caller can decide, whatever `kind` and `cursor` ask for. */
  readonly total: number;
  /** How many of them match the `kind` and `search` asked for. */
  readonly found: number;
  /** How many of them match the `search` asked for, of each kind that has any (so a kind's number is the number of rows `kind` leaves). */
  readonly counts: Readonly<Partial<Record<InboxKind, number>>>;
  /** With `group`: how many of what matches each group of this page holds in all, by the group's id (a workspace's, a goal's or a kind). */
  readonly groups?: Readonly<Record<string, number>>;
  /** Decisions that wait in the workspaces the caller sees for someone else: a member, or an admin. */
  readonly forOthers: number;
  /** Send it as `cursor` for the next page; null when this one is the last. */
  readonly next: string | null;
  /** The caller's daily digest; left out when they turned it off or the day had nothing. */
  readonly digest?: DailyDigest;
}
/** A task that waits for a person, with the workspace it is in and, for a call to approve, its tool: the call itself, which may hold whole files, is the inbox's and the task's to show. */
export interface OverviewNeed extends TaskSummary { readonly workspaceName: string; readonly workspaceSlug: string; readonly tool: string | null }
/** One attempt running now. */
export interface OverviewRun {
  readonly attemptId: string;
  readonly kind: AttemptKind;
  readonly agent: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workspaceSlug: string;
  readonly rootId: string;
  readonly taskId: string;
  readonly goalTitle: string;
  /** The goal belongs to an evaluation, so its name is one Brain gave it. */
  readonly evaluation?: true;
  /** The goal looks into or learns from another, so its name is one Brain gave it. */
  readonly made?: true;
  readonly title: string;
  readonly stepId: string | null;
  readonly startedAt: number | null;
  readonly microUsd: number;
}
/** The state of this Brain as a whole; only for an instance admin. Models are those whose answer is known (probes are kept a minute). */
export interface OverviewHealth {
  readonly runnersOnline: number;
  readonly runnersTotal: number;
  readonly modelsReachable: number;
  readonly modelsTotal: number;
  readonly auditProblem: string | null;
}
/** What a goal on Home is doing, needs or came to; null when it waits for what comes before, or was stopped. */
export type OverviewDoing =
  /** The task of it that has waited longest for a person, what it waits for, and whether the caller can decide that (as the inbox says). */
  | { readonly kind: "needs"; readonly taskId: string; readonly need: TaskNeed; readonly mine: boolean }
  /** The attempt of it that started last and still runs. */
  | { readonly kind: "running"; readonly agent: string; readonly attempt: AttemptKind; /** The check runs verifications, with no model. */ readonly verify?: true; readonly title: string; readonly stepId: string | null }
  /** Nothing of it runs: it waits for something outside Brain, in the agent's words, until then at the latest. */
  | { readonly kind: "outside"; readonly why: string; readonly until: number }
  /** Nothing of it runs: why its work that is next in line has not started, as the queue says it. */
  | { readonly kind: "queued"; readonly wait: Wait }
  /** The first line of what came back, or of why it failed (200 characters at most). */
  | { readonly kind: "result" | "failure"; readonly text: string };
/** A goal as Home shows it: one that waits for a person, one under way, or one that ended in the last 48 hours. */
export interface OverviewGoal {
  readonly taskId: string;
  readonly workspaceId: string;
  readonly title: string;
  /** Brain started the goal to look into or learn from another, or it runs Brain's own Optimize, so its name is one Brain gave it. */
  readonly made?: true;
  /** The goal's state; `needs_you` while any task of it waits for a person. */
  readonly state: TaskState;
  /** A person paused it: nothing more of it starts until it is resumed. */
  readonly paused: boolean;
  /** The tasks of it that do work of their own (the goal itself when it has no sub-task), those that ended well, and those of them a check of their current round passed. */
  readonly steps: { readonly total: number; readonly done: number; readonly verified: number };
  /** One link per step, as its chain is drawn (`TaskSummary.links`). */
  readonly links: readonly ChainLink[];
  /** A person accepted the goal although its check had not passed (`TaskSummary.waived`). */
  readonly waived?: true;
  /** A call with an effect of the done goal is not known to have gone through (`TaskSummary.unmade`). */
  readonly unmade?: true;
  /** The goal is done and a change of the workspace's files it proposed was approved and made: what came of it is that change. */
  readonly changed?: true;
  readonly doing: OverviewDoing | null;
  /** As `TaskSummary.microUsd`, `TaskSummary.unpriced` and `TaskSummary.tokens`. */
  readonly microUsd: number;
  readonly unpriced?: true;
  readonly tokens?: number;
  readonly updatedAt: number;
}
/** Something worth saving as a Play or a schedule, found in the history of a workspace with no model (docs/model.md, "Suggestions"). */
export type Suggestion = { readonly id: string; readonly workspaceId: string; readonly title: string; /** How often it was started. */ readonly count: number } & (
  /** The same goal typed again and again: a Play of the steps of its latest successful run. `goals` are examples of the words used. */
  | { readonly kind: "make-play"; readonly lastTaskId: string; readonly goals: readonly string[]; readonly steps: ReadonlyArray<{ readonly id: string; readonly agent: string; readonly goal: string; readonly after: readonly string[] }> }
  /** A Play started by hand at the same weekday and hour. */
  | { readonly kind: "schedule"; readonly play: string; readonly cron: string; readonly timezone: string }
);
/** Everything the caller's workspaces are doing. */
export interface Overview {
  readonly workspaces: readonly OverviewWorkspace[];
  /** The tasks the caller can decide, the first 50 in the order of `inbox`; the counts above are not limited. */
  readonly needsYou: readonly OverviewNeed[];
  /** The 30 attempts that started last and still run. */
  readonly running: readonly OverviewRun[];
  /** At most 12 goals: those waiting for a person first, then those under way, then those that ended in the last 48 hours; a public workspace's only when it alone is asked for. */
  readonly goals: readonly OverviewGoal[];
  /** What happened to tasks in the last six hours, newest first (at most 80), across the workspaces; the Live feed tells it. */
  readonly events: readonly OverviewEvent[];
  /** The goals that finished in the last hour (at most 50), so that none is missed however busy the workspaces are. */
  readonly goalsDone: ReadonlyArray<{ readonly id: string; readonly title: string; readonly workspaceId: string; readonly at: number; /** Done in part (`TaskSummary.unmade`). */ readonly unmade?: true }>;
  readonly health: OverviewHealth | null;
  /** At most three suggestions, of the workspaces the caller administers. */
  readonly suggestions: readonly Suggestion[];
}
/** A Play with a trigger, as the Scheduled tab of Work shows it. Times are from the Governor's own `triggers` row. */
export interface ScheduleItem {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  /** The IANA time zone a schedule is read in. */
  readonly timezone: string;
  /** The caller's role there: an admin can change the trigger. */
  readonly role: Role;
  readonly play: string;
  readonly title: string;
  readonly translations: PlayFile["translations"];
  /** `workspace`, or the pack whose Play it is (a change writes a workspace copy). */
  readonly source: string;
  readonly kind: "schedule" | "webhook";
  /** The cron expression, or the webhook event (`github.issues.opened`). */
  readonly spec: string;
  readonly paused: boolean;
  /** When the Governor will next start it; null for a webhook, a paused schedule or one that names no time. */
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly lastTask: { readonly id: string; readonly state: TaskState; /** Done in part (`TaskSummary.unmade`). */ readonly unmade?: true } | null;
  /** True when the last start's task still runs, so the next time will be skipped. */
  readonly skipsNext: boolean;
  readonly steps: ReadonlyArray<{ readonly id: string; readonly agent: string }>;
}
export interface MemoryItem { readonly name: string; readonly title: string; readonly titles: Readonly<Partial<Record<Language, string>>>; readonly concept?: ConceptFacts; readonly source: string; /** For an evaluation case: what it replays and what its latest run came to. */ readonly evaluation?: CaseFacts & { readonly last?: CaseLast } }
/** A page of `memory.list`. `found` counts the entries the question matches, `total` all of them; the counts by `kinds` and `trusts` are those of what is left by the search and by the other filter. */
export interface MemoryPage {
  readonly entries: readonly MemoryItem[];
  readonly proposals: readonly MemoryProposal[];
  readonly found: number;
  readonly total: number;
  readonly next: string | null;
  readonly kinds: Readonly<Record<string, number>>;
  readonly trusts: Readonly<Record<string, number>>;
  /** With the first page only: the names of every evaluation case, which one button runs. */
  readonly cases: readonly string[];
}
export interface MemoryProposal {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  /** The kind of knowledge the agent says this is: the entry's `type`. */
  readonly type: string;
  readonly body: string;
  /** The records of the history it came from: `goal:<id>`, `event:<attempt>:<n>` or `check:<n>`. */
  readonly sources: readonly string[];
  readonly proposedBy: string;
  readonly taskId: string | null;
  readonly state: "pending" | "accepted" | "rejected";
  readonly at: number;
}
export interface Runner {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  /** The trust domains it was enrolled for; none: it takes the work of workspaces that name none. */
  readonly domains: readonly string[];
  readonly capabilities: readonly RunnerCapability[];
  readonly engines: readonly string[];
  readonly slots: number;
  readonly freeSlots: number;
  readonly resources: RunnerUse | null;
  readonly version: string;
  readonly lastSeenAt: number | null;
}
/** A runner's memory and CPU: what it may hold at once, the most one sandbox gets, and what its offered and running attempts hold. */
export interface RunnerUse extends RunnerResources { readonly reservedMemoryMb: number; readonly reservedCpuMillicores: number }
/** How one channel that follows a workspace's work is doing: the Teams card, the webhook or the linked chats (docs/model.md, "Systems that follow work"). */
export interface DeliveryHealth {
  readonly channel: "teams" | "webhook" | "telegram";
  /** Events not yet delivered; at most 1000 are counted. */
  readonly waiting: number;
  /** Why the last try that failed did; null when the last try got through. */
  readonly lastError: string | null;
  /** When the channel began to fail; null while deliveries get through. */
  readonly failingSince: number | null;
  readonly nextTryAt: number | null;
}
/**
 * What a readiness item is about (docs/model.md, "Readiness"). A blocker stops work from starting or the record from being trusted, a warning
 * will bite later, and `ok` says a check passed.
 */
export type ReadinessId =
  | "invalid-folder" | "no-model" | "model-key" | "model-unreachable" | "credential" | "no-runner" | "no-domain-runner" | "agent-runner" | "agent-model" | "no-agent" | "record"
  | "model-silent" | "secret" | "webhook-secret" | "setup-network" | "sandbox" | "unpriced" | "no-cap" | "open-network" | "approval-expired" | "approval-ending"
  | "schedule-paused" | "schedule-overdue" | "backup" | "pack-update" | "push-failed" | "queue-paused" | "no-store"
  | "model" | "runner" | "agents" | "data-class" | "model-withheld" | "restricted-network" | "documents-large";
/** Where an item is put right: a part of the workspace's pages, with the thing to open there, in this workspace or the one named by its address. */
export interface ReadinessFix { readonly screen: "general" | "people" | "projects" | "agents" | "tools" | "health" | "files" | "scheduled" | "queue"; readonly anchor?: string; readonly workspace?: string }
export interface ReadinessItem {
  readonly id: ReadinessId;
  readonly level: "blocker" | "warning" | "ok";
  /** What the words are filled with; a secret's name is given to admins only. */
  readonly params: Readonly<Record<string, string | number | readonly string[]>>;
  readonly fix: ReadinessFix | null;
}
export interface Health {
  readonly version: string;
  readonly runners: readonly Runner[];
  /** `model` is what the entry calls; `inherited` is there for a model of the admin workspace, named by its address only to an instance admin. */
  readonly models: ReadonlyArray<{ readonly name: string; readonly model: string; readonly reachable: boolean; readonly detail: string; readonly priced: boolean; readonly inherited?: { readonly workspace: string }; /** The model server has not answered yet: whether it will is not known. */ readonly pending?: true }>;
  /** What would stop work or bite later, blockers first. */
  readonly readiness: readonly ReadinessItem[];
  readonly audit: { readonly events: number; readonly lastCheckpointAt: number | null; readonly problem: string | null };
  readonly backup: { readonly lastAt: number | null };
  /** The bytes the proofs of the workspace's goals hold: the proof files and what they list (docs/model.md, "The proof of a goal"). */
  readonly proofBytes: number;
  /** The archived goals of the workspace, which are kept whole: how many, the bytes they hold, and the first of them. */
  readonly archived: { readonly count: number; readonly bytes: number; readonly goals: ReadonlyArray<{ readonly taskId: string; readonly title: string }> };
  /** The calls of the workspace's tasks that have not ended whose outcome is unknown: Brain is settling them, or they wait for a person. */
  readonly unknownCalls: number;
  /** One entry per channel the workspace names in `brain.toml`; empty when it names none. */
  readonly deliveries: readonly DeliveryHealth[];
  /** Present when the workspace folder has a git remote. */
  readonly folderPush?: FolderPush | null;
  /** The memory the Governor holds resident now and the most it should while idle, in MB; instance admins only. */
  readonly resources?: { readonly governorMb: number; readonly budgetMb: number };
}

// --- inputs ---

const id = z.string().min(1).max(100);
const workspaceId = id;
const inWorkspace = { workspaceId } as const;
const name = (what: string) => z.string().refine(isSlug, `${what} must be lower-case letters, digits and dashes, starting with a letter`);
const role = z.enum(ROLES);
const email = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));
const password = z.string().min(12).max(128);
const personName = z.string().trim().min(1).max(100);
const text = z.string().trim().min(1).max(20_000);
const filePath = z.string().min(1).max(300);
/** Documents handed to a goal, as bytes in base64 (docs/model.md, "Documents on a goal"); the Governor checks what they are. */
const goalDocuments = z.array(z.strictObject({ name: z.string().min(1).max(300), content: z.string().min(1).max(Math.ceil(MAX_FILE_BYTES * 4 / 3) + 4) })).min(1).max(MAX_DOCUMENTS);
const subtask = { title: z.string().trim().min(1).max(200), goal: text, agent: name("an agent name"), after: z.array(id).max(50).default([]) };

const table = <const D extends Record<string, readonly [ApiRole, z.ZodType]>>(definitions: D) =>
  Object.fromEntries(Object.entries(definitions).map(([type, [minimumRole, input]]) => [type, { type, role: minimumRole, input }])) as unknown as {
    readonly [K in keyof D]: { readonly type: K; readonly role: D[K][0]; readonly input: D[K][1] };
  };

export const commands = table({
  /** Creates the first person, as instance admin. `token` is the content of `<data>/setup.token`. */
  "setup.create": ["public", z.strictObject({ token: z.string().min(1).max(200), name: personName, email, password })],
  "workspace.create": ["instance-admin", z.strictObject({
    name: z.string().trim().min(1).max(100),
    /** The address: made from the name when left out, and read the same whatever its case or accents. */
    slug: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(2000).default(""),
    packs: z.array(packRef).max(20).default([]),
    /** Makes it a platform workspace (docs/model.md, "The platform workspace"): at most one `admin`, any number of `read`. */
    platform: z.enum(PLATFORM_KINDS).optional(),
    /** A first model; `key` is stored as the secret `model-<name>`. */
    model: z.strictObject({ name: name("a model name").default("main"), provider: z.enum(["openai-compatible", "anthropic"]), url: z.string().min(1).max(500), model: z.string().min(1).max(200), key: z.string().min(1).max(10_000).optional() }).optional(),
    /** A first project; `credential` is stored as the secret `github`. The name is inferred from the address and the branch from the repository's own default (else `main`). `network` is what its sandbox may reach; none when left out. */
    project: z.strictObject({ name: name("a project name").optional(), repo: z.string().min(1).max(500), branch: z.string().min(1).max(200).optional(), access: z.enum(["read", "write"]).default("write"), credential: z.string().min(1).max(10_000).optional(), network: z.array(networkHost).max(50).default([]) }).optional(),
    /** A git remote the workspace folder is pushed to after every commit (`[git]` of brain.toml). */
    folderRemote: z.string().trim().min(1).max(500).optional(),
  })],
  /** Releases a pack of the platform workspace: its version goes up by one and that content is frozen. */
  "pack.release": ["admin", z.strictObject({ ...inWorkspace, name: name("a pack name"),
    /** Releases although the latest test of exactly this content failed, or there is none of a pack that has cases: the reason, recorded. */
    override: z.string().trim().min(1).max(1000).optional() })],
  /** Copies a pack of a git repository (`path` is its folder, empty for the root) into the admin workspace's `packs/`, checked as any pack is. Nothing uses it until it is released. */
  "pack.import": ["admin", z.strictObject({ ...inWorkspace, repo: z.string().max(500).refine(isRemoteAddress, "must be an http or https address without a password in it"), ref: z.string().min(1).max(200).optional(), path: z.string().max(200).default(""), credential: name("a secret name").optional() })],
  /** Moves every active workspace to the latest release of each pack it uses, as the commit of its `brain.toml` pins (a workspace that has none to take is left alone). Only from the admin workspace. */
  /**
   * Moves workspaces to releases of the packs they use (docs/model.md, "A release is rolled out step by step"): every workspace with an
   * update, or those named by their address; every pack, or `pack`, to its latest release or to `to` (a lower one puts it back).
   */
  "packs.updateAll": ["admin", z.strictObject({ ...inWorkspace, pack: name("a pack name").optional(), workspaces: z.array(z.string().min(1).max(100)).min(1).max(1000).optional(), to: z.int().min(0).optional(), /** Why a release that did worse is rolled out all the same. */ override: z.string().trim().min(1).max(1000).optional() })
    .refine((input) => input.to === undefined || input.pack !== undefined, "name the pack the release is of")],
  "workspace.archive": ["admin", z.strictObject(inWorkspace)],
  "workspace.stopAll": ["member", z.strictObject(inWorkspace)],
  /** Writes files of the workspace folder in one commit, and removes the paths of `remove` in it (a rename). A `base64` file is bytes of a document. Refused with INVALID_WORKSPACE, and nothing written, when the folder would not be valid. */
  "file.write": ["admin", z.strictObject({ ...inWorkspace, files: z.array(z.strictObject({ path: filePath, content: z.string().max(Math.ceil(MAX_FILE_BYTES * 4 / 3) + 4), encoding: z.enum(["utf8", "base64"]).default("utf8") })).max(200).default([]), remove: z.array(filePath).max(500).default([]), message: z.string().trim().min(1).max(200).optional() })],
  "file.delete": ["admin", z.strictObject({ ...inWorkspace, paths: z.array(filePath).min(1).max(500), message: z.string().trim().min(1).max(200).optional() })],
  "secret.set": ["admin", z.strictObject({ ...inWorkspace, name: name("a secret name"), value: z.string().min(1).max(10_000) })],
  "secret.delete": ["admin", z.strictObject({ ...inWorkspace, name: name("a secret name") })],
  /** Sets a person's role. A person with no account yet gets one, with the given name and first password. */
  "member.set": ["admin", z.strictObject({ ...inWorkspace, email, role, name: personName.optional(), password: password.optional() })],
  "member.remove": ["admin", z.strictObject({ ...inWorkspace, userId: id })],
  /** Makes an API token of the workspace for another system; the answer holds the token, which is shown this once. */
  "token.create": ["admin", z.strictObject({ ...inWorkspace, name: z.string().trim().min(1).max(60), role: z.enum(TOKEN_ROLES), days: z.int().min(1).max(365).default(90) })],
  "token.revoke": ["admin", z.strictObject({ ...inWorkspace, tokenId: id })],
  /** A goal, a Play with its inputs, or an evaluation (docs/model.md, "Evaluation cases"), which only an admin starts. */
  "task.create": ["member", z.strictObject({ ...inWorkspace, goal: text.optional(), title: z.string().trim().min(1).max(200).optional(), play: name("a Play name").optional(), inputs: z.record(z.string(), z.json()).default({}), outcome: OutcomeInput.optional(),
    /** A goal's work starts from these commits of the named projects instead of their branch heads (docs/model.md, "Evaluation cases"). Not with a Play. */
    commits: CommitPins.optional(),
    /** Documents the goal is given: kept in the workspace's Files, read by its agents. A goal or a Play, not an evaluation. */
    documents: goalDocuments.optional(),
    /**
     * Replays cases (`cases`, memory entry names), on the workspace as it is or as `candidate` would make it, which nothing writes; or tests a
     * `pack` as the admin workspace holds it: every script tool's `test.sh` and the pack's cases. No effect is real.
     */
    evaluate: z.strictObject({
      cases: z.array(name("a case name")).min(1).max(MAX_REPLAYS).optional(), pack: name("a pack name").optional(),
      candidate: z.strictObject({ files: z.array(z.strictObject({ path: filePath, content: z.string().max(1_000_000) })).max(50).default([]), remove: z.array(filePath).max(50).default([]) }).optional(),
    }).refine((evaluate) => (evaluate.pack === undefined) !== (evaluate.cases === undefined) && (evaluate.candidate === undefined || evaluate.pack === undefined), "give cases (with a candidate, if any), or a pack").optional() })
    .refine((input) => (input.evaluate === undefined ? input.goal !== undefined || input.play !== undefined : input.goal === undefined && input.play === undefined && input.outcome === undefined && input.documents === undefined && Object.keys(input.inputs).length === 0), "give a goal or a Play, or an evaluation and nothing else")
    .refine((input) => input.commits === undefined || (input.play === undefined && input.evaluate === undefined), "commits pin a goal's own words, not a Play or an evaluation")],
  /** Accepts the plan proposed for a root task, or the change of it; `discard` sets a proposed change aside and keeps the plan as it was. */
  "task.confirm": ["member", z.strictObject({ ...inWorkspace, taskId: id, discard: z.literal(true).optional(), proposal: z.string().min(1).max(100).optional() })],
  /** Changes, adds or removes sub-tasks that have not started. The whole list is one edit: it is checked as it ends up, whatever the order of its changes. */
  "task.edit": ["member", z.strictObject({ ...inWorkspace, taskId: id, changes: z.array(z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("add"), ...subtask }),
    z.strictObject({ op: z.literal("change"), id, title: subtask.title.optional(), goal: text.optional(), agent: subtask.agent.optional(), after: z.array(id).max(50).optional() }),
    z.strictObject({ op: z.literal("remove"), id }),
    z.strictObject({ op: z.literal("outcome"), outcome: OutcomeInput }),
  ])).min(1).max(100) })],
  "task.stop": ["member", z.strictObject({ ...inWorkspace, taskId: id })],
  "task.checkpoint": ["member", z.strictObject({ ...inWorkspace, taskId: id, goal: z.string().min(1).max(20000).optional(),
    /** Added to the limits of the goal, at a checkpoint a used-up limit opened. Only an admin adds money. */
    raise: z.strictObject({ spendUsd: z.number().positive().max(1_000_000).optional(), tokens: z.int().min(1).max(1e12).optional(), activeMinutes: z.int().min(1).max(525_600).optional(), elapsedHours: z.int().min(1).max(87_600).optional(), storageMb: z.int().min(1).max(10_000_000).optional() }).optional() })],
  /** A task's priority, whether it is paused, a direction for its goal and whether its proof is kept (docs/model.md, "The queue"); what is not given stays as it is. */
  "task.steer": ["member", z.strictObject({ ...inWorkspace, taskId: id, priority: z.enum(PRIORITIES).optional(), paused: z.boolean().optional(),
    /** A direction for a goal that has not ended: every later run of it reads it, and the work that runs now goes on with it. */
    instruction: z.string().trim().min(1).max(4000).optional(),
    /** Ends the waits for something outside Brain (`task.wait`) of the task and of what is under it, at once. */
    wake: z.literal(true).optional(), keep: z.boolean().optional(),
    /** Documents given to a goal that has not ended, with the direction (or as the direction, when it gives no words). */
    documents: goalDocuments.optional() }).refine((input) => input.priority !== undefined || input.paused !== undefined || input.instruction !== undefined || input.wake !== undefined || input.keep !== undefined || input.documents !== undefined, "give a priority, paused, an instruction, documents, wake or keep")],
  "task.retry": ["member", z.strictObject({ ...inWorkspace, taskId: id })],
  /** A person's check or sign-off. `keep` names the candidate attempt a person judging keeps. */
  "task.check": ["member", z.strictObject({ ...inWorkspace, taskId: id, pass: z.boolean(), findings: z.string().trim().max(20_000).default(""), keep: id.optional() })],
  "task.answer": ["member", z.strictObject({ ...inWorkspace, taskId: id, answer: text })],
  /** `subjectDigest` is the digest of the subject the approver was shown; a decision on a changed subject is refused. */
  "approval.decide": ["member", z.strictObject({ ...inWorkspace, approvalId: id, decision: z.enum(["approve", "reject"]), subjectDigest: z.string().min(1).max(100), reason: z.string().trim().max(2000).default("") })],
  "memory.decide": ["admin", z.strictObject({ ...inWorkspace, proposalId: id, decision: z.enum(["accept", "reject"]) })],
  /** A one-use enrolment token. `domains` are the trust domains the runner that uses it serves; they are set here and never reported by the runner. */
  "runner.token": ["instance-admin", z.strictObject({ name: z.string().trim().min(1).max(100).optional(), domains: z.array(name("a trust domain")).max(20).default([]) })],
  "runner.remove": ["instance-admin", z.strictObject({ runnerId: id })],
  /** Invites an address; one already invited gets a new link and the earlier one stops working. An address with an account is refused. */
  "user.invite": ["instance-admin", z.strictObject({ email, instanceAdmin: z.boolean().default(false), workspaces: z.array(z.strictObject({ workspaceId, role })).max(50).default([]), groups: z.array(id).max(50).default([]) })],
  "invitation.revoke": ["instance-admin", z.strictObject({ invitationId: id })],
  /** Redeems an invitation (a name and a password) or a reset link (a password) and, for an invitation, signs the person in. Anyone may call it; the token is the credential. */
  "invitation.accept": ["public", z.strictObject({ token: z.string().min(20).max(200), name: personName.optional(), password })],
  /** The instance role and whether the person may sign in; what is not given stays. The last active instance admin cannot be demoted or deactivated. */
  "user.set": ["instance-admin", z.strictObject({ userId: id, instanceAdmin: z.boolean().optional(), active: z.boolean().optional() }).refine((input) => input.instanceAdmin !== undefined || input.active !== undefined, "give a role or active")],
  "user.resetLink": ["instance-admin", z.strictObject({ userId: id })],
  /** Ends sessions: the caller's own (`userId` left out), or any person's for an instance admin. `sessionId` names one; `keepCurrent` spares the session making the request. */
  "session.revoke": ["public", z.strictObject({ userId: id.optional(), sessionId: id.optional(), keepCurrent: z.boolean().default(false) })],
  /** The caller's own name, what they say about themselves (empty for nothing), password, digest and chat. Changing the password ends the other sessions and the chat; `telegram: "link"` answers the address that links one, once. */
  "profile.set": ["public", z.strictObject({ name: personName.optional(), currentPassword: password.optional(), newPassword: password.optional(), about: z.string().trim().max(2000).optional(), digest: z.boolean().optional(), telegram: z.enum(["link", "unlink"]).optional() }).refine((input) => input.name !== undefined || input.about !== undefined || input.newPassword !== undefined || input.digest !== undefined || input.telegram !== undefined, "give a name, about, a new password, the digest or telegram").refine((input) => (input.newPassword === undefined) === (input.currentPassword === undefined), "give the current and the new password together")],
  /** Makes or changes a group: the whole set of its people and of its roles on workspaces. */
  "group.set": ["instance-admin", z.strictObject({ groupId: id.optional(), name: z.string().trim().min(1).max(60), memberIds: z.array(id).max(1000).default([]), grants: z.array(z.strictObject({ workspaceId, role })).max(200).default([]) })],
  "group.delete": ["instance-admin", z.strictObject({ groupId: id })],
});

export const queries = table({
  "setup.status": ["public", z.strictObject({})],
  /** Who is signed in (null when no one is) and the workspaces they are a member of. */
  me: ["public", z.strictObject({})],
  "packs.list": ["instance-admin", z.strictObject({})],
  /** The active snapshot without the memory entries, documents and definition files (`APART`); `view: "brief"` answers a `WorkspaceBrief`. */
  "workspace.get": ["viewer", z.strictObject({ ...inWorkspace, view: z.enum(["brief", "full"]).default("full") })],
  /** The text files of a pack at `0` (shipped), a release, or `working` (the platform workspace's copy). */
  "pack.files": ["admin", z.strictObject({ ...inWorkspace, name: name("a pack name"), version: z.union([z.int().min(0), z.literal("working")]) })],
  /**
   * The files of the workspace folder and of its packs, a workspace file hiding the pack file it replaces, in the order of their paths. With none
   * of the optional fields: every file. `prefix` keeps the paths that start with it; `search` those that hold the words (never a `.gitkeep`);
   * `folder` ("" is the top) answers what is directly in that folder: its files, and in `folders` the folders in it with what they hold;
   * `limit` and `cursor` page `files` (`next` is the cursor of the page after, null at the end). `total` counts the files before paging.
   */
  "workspace.files": ["viewer", z.strictObject({ ...inWorkspace, prefix: z.string().min(1).max(500).optional(), search: z.string().trim().min(1).max(100).optional(), folder: z.string().max(500).optional(), cursor: z.string().min(1).max(500).optional(), limit: z.int().min(1).max(500).optional() })],
  "file.read": ["viewer", z.strictObject({ ...inWorkspace, path: filePath })],
  /** What all the caller's workspaces are doing, or one of them. It answers UNAUTHENTICATED without a session, never shows a workspace the caller does not see, and says the instance's health only when none is named. */
  overview: ["public", z.strictObject({ workspaceId: id.optional() })],
  /**
   * The decisions that wait for the caller, in every workspace they see or in one: a member's are the tasks that need a person (a change of
   * the workspace's files excepted), an admin's also those changes and the memory entries proposed; a viewer has none. Like `overview` it
   * answers UNAUTHENTICATED without a session. `kind` narrows the list, `cursor` goes on from `next` of the answer before.
   */
  inbox: ["public", z.strictObject({ workspaceId: id.optional(), kind: z.array(z.enum(INBOX_KINDS)).min(1).max(INBOX_KINDS.length).optional(), search: z.string().trim().min(1).max(100).optional(), group: z.enum(INBOX_GROUPS).optional(), cursor: z.string().min(1).max(300).optional(), limit: z.int().min(1).max(100).default(50) })],
  /** Runners and the waiting list, for every workspace the caller sees, or for one; like `overview` it answers UNAUTHENTICATED without a session. `view: "counts"` leaves the lists out and keeps `counts`. */
  queue: ["public", z.strictObject({ workspaceId: id.optional(), view: z.enum(["counts"]).optional() })],
  /** What happened over the last `days` days, for every workspace the caller sees or for one, in the caller's own days; like `queue` it answers UNAUTHENTICATED without a session. */
  insights: ["public", z.strictObject({ workspaceId: id.optional(), days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30), timeZone: z.string().max(64).refine((zone) => { try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; } }, "a time zone name such as Europe/Paris").default("UTC") })],
  /** Every scheduled and webhook Play of the active workspaces the caller can see; like `overview` it takes no workspace and answers UNAUTHENTICATED without a session. */
  "schedules.list": ["public", z.strictObject({})],
  /**
   * Tasks, newest first, of one workspace or, without `workspaceId`, of every active workspace the caller sees (a token: its own). Like
   * `overview` it answers UNAUTHENTICATED without a session, and a workspace the caller does not see is not found. `search` matches the
   * title or the goal text; `rootsOnly` leaves out sub-tasks. Both are applied before `limit`. Every page names where the next begins
   * (`next`, given back as `cursor`: a key on the time a task was made and its row, so no goal is lost or read twice while goals arrive).
   * With `rootsOnly`: `play` and `agent` keep the goals of one Play or whose first step is of one agent ("" is none), `counts` answers how
   * many goals each state, Play or agent holds under every other filter, with `total`, how many the filters leave; `group` lists the goals
   * by state (needs you, failed, running, ready, waiting, stopped, done), by Play or by agent, each in the order asked, and the cursor
   * goes on across the groups.
   */
  "tasks.list": ["public", z.strictObject({ workspaceId: id.optional(), state: z.enum(TASK_STATES).optional(), parentId: id.optional(), rootsOnly: z.boolean().optional(), search: z.string().trim().min(1).max(200).optional(),
    /** The goals started with this goal as their `about` input (the questions put to it in its conversation); names the workspace, and lists goals only. */
    about: id.optional(),
    cursor: z.string().regex(/^\d{1,16}\.\d{1,16}\./u).max(300).optional(),
    play: z.string().max(200).optional(), agent: z.string().max(200).optional(), group: z.enum(GOAL_DIMENSIONS).optional(), counts: z.array(z.enum(GOAL_DIMENSIONS)).min(1).max(GOAL_DIMENSIONS.length).optional(),
    order: z.enum(["newest", "oldest"]).default("newest"), limit: z.int().min(1).max(200).default(50) })
    .refine((input) => input.about === undefined || (input.workspaceId !== undefined && input.parentId === undefined), "about names the workspace and lists goals, not the steps of one")
    .refine((input) => input.rootsOnly === true || (input.play === undefined && input.agent === undefined && input.group === undefined && input.counts === undefined), "play, agent, group and counts are of goals: they need rootsOnly")],
  /** The calls of a task and what is under it that `task.get` leaves out as older than the newest it lists: a page of `limit`, oldest first, of those before the call `before` names (see `Omitted.callsBefore`); `next` is the `before` of the page after. */
  "task.calls": ["viewer", z.strictObject({ ...inWorkspace, taskId: id, before: id, limit: z.int().min(1).max(200).default(100) })],
  /** A task and what is under it. `view: "summary"` leaves out the tool calls (see `Task`). */
  "task.get": ["viewer", z.strictObject({ ...inWorkspace, taskId: id, view: z.enum(["summary", "full"]).default("full") })],
  /** The events of one attempt after `after`. */
  "task.events": ["viewer", z.strictObject({ ...inWorkspace, taskId: id, attemptId: id, after: z.int().min(0).default(0), before: z.int().min(1).optional(), limit: z.int().min(1).max(1000).default(200) })],
  /** The approvals of the workspace, newest first, a page of `limit` at a time: `next` goes back as `cursor` (a key on the time an approval was asked and its row), and `total` counts those of `state`. */
  "approvals.list": ["viewer", z.strictObject({ ...inWorkspace, state: z.enum(["pending", "approved", "rejected", "expired"]).optional(), cursor: z.string().min(1).max(100).optional(), limit: z.int().min(1).max(200).default(50) })],
  "approval.get": ["viewer", z.strictObject({ ...inWorkspace, approvalId: id })],
  "usage.summary": ["viewer", z.strictObject({ ...inWorkspace, days: z.int().min(1).max(90).default(14) })],
  /**
   * The memory entries by kind (an evaluation case last) and name, a page at a time, and the proposals that wait or were decided (with the first
   * page only). `search` matches names and titles; `kind` is the entry's `type`, `trust` its tier; `name` answers that entry alone.
   */
  "memory.list": ["viewer", z.strictObject({ ...inWorkspace, search: z.string().trim().min(1).max(100).optional(), kind: z.string().min(1).max(100).optional(), trust: z.enum(["unverified", "machine-confirmed", "human-reviewed"]).optional(), name: z.string().min(1).max(200).optional(), cursor: z.string().min(1).max(400).optional(), limit: z.int().min(1).max(200).default(100) })],
  /** The people with a role here, by name, a page at a time (`next` goes back as `cursor`; `total` counts those `search` finds in a name or an address). The groups and `missing` come with the first page. */
  "members.list": ["admin", z.strictObject({ ...inWorkspace, search: z.string().trim().min(1).max(100).optional(), cursor: z.string().min(1).max(400).optional(), limit: z.int().min(1).max(200).default(50) })],
  /** The secrets' names, a page at a time like `members.list`; `search` matches a name, and `names` keeps those of the names that are set (to ask whether some are, without reading them all). */
  "secrets.list": ["admin", z.strictObject({ ...inWorkspace, search: z.string().trim().min(1).max(100).optional(), names: z.array(z.string().min(1).max(100)).min(1).max(50).optional(), cursor: z.string().min(1).max(400).optional(), limit: z.int().min(1).max(200).default(50) })],
  /** The tokens, newest first, a page at a time; `ended` is the revoked and the expired, `live` the others, and `counts` says how many of each there are. */
  "tokens.list": ["admin", z.strictObject({ ...inWorkspace, standing: z.enum(["live", "ended"]).optional(), cursor: z.string().min(1).max(100).optional(), limit: z.int().min(1).max(200).default(50) })],
  "runners.list": ["instance-admin", z.strictObject({})],
  health: ["viewer", z.strictObject(inWorkspace)],
  "audit.verify": ["instance-admin", z.strictObject({})],
  /** One page of the people and pending invitations (`search` matches name or address; `status` and `role` narrow it), how many match (`total`) and how many people there are of each kind (`counts`), and all the groups and the workspaces to give roles on. */
  "users.list": ["instance-admin", z.strictObject({ search: z.string().trim().max(100).optional(), status: z.enum(USER_STATES).optional(), role: z.enum(["admin", "member"]).optional(), /** Only the people of this group (no invitation is one). */ group: id.optional(), page: z.int().min(0).default(0), pageSize: z.int().min(1).max(100).default(25) })],
  /** One person's detail: oneself (`userId` left out) or, for an instance admin, anyone. */
  "user.get": ["public", z.strictObject({ userId: id.optional() })],
});

// --- outputs ---

/** What a change to the workspace folder answers: the commit it made and the snapshot now active. */
export interface FileChange { readonly commit: string; readonly snapshotDigest: Digest }
export interface CommandOutputs {
  "setup.create": { readonly userId: string };
  "workspace.create": { readonly workspaceId: string; readonly slug: string; readonly snapshotDigest: Digest };
  "pack.release": { readonly version: number };
  "pack.import": PackImport;
  "packs.updateAll": { readonly updated: ReadonlyArray<{ readonly slug: string; readonly name: string; readonly packs: readonly PackMove[] }>; readonly failed: ReadonlyArray<{ readonly slug: string; readonly message: string }>; readonly held: readonly PackHeld[] };
  "workspace.archive": Record<string, never>;
  "workspace.stopAll": { readonly stopped: number };
  "file.write": FileChange;
  "file.delete": FileChange;
  "secret.set": Record<string, never>;
  "secret.delete": Record<string, never>;
  "member.set": { readonly userId: string; readonly created: boolean };
  "member.remove": Record<string, never>;
  "token.create": { readonly tokenId: string; readonly token: string; readonly expiresAt: number };
  "token.revoke": Record<string, never>;
  "task.create": { readonly taskId: string };
  "task.confirm": Record<string, never>;
  "task.edit": Record<string, never>;
  "task.stop": Record<string, never>;
  "task.checkpoint": Record<string, never>;
  "task.steer": Record<string, never>;
  "task.retry": Record<string, never>;
  "task.check": Record<string, never>;
  "task.answer": Record<string, never>;
  "approval.decide": { readonly state: ApprovalState };
  "memory.decide": { readonly commit: string | null };
  "runner.token": { readonly token: string; readonly expiresAt: number };
  "runner.remove": Record<string, never>;
  /** `mail` says whether an email was handed to the mail server; whether it arrives is not known, so the link is always shown. */
  "user.invite": LinkOutput & { readonly invitationId: string; readonly mail: "off" | "queued" };
  "invitation.revoke": Record<string, never>;
  "invitation.accept": { readonly kind: "invite" | "reset"; readonly userId: string };
  "user.set": Record<string, never>;
  "user.resetLink": LinkOutput;
  "session.revoke": { readonly revoked: number };
  "profile.set": { /** The address that links a chat, when one was asked for. */ readonly chat?: string };
  "group.set": { readonly groupId: string };
  "group.delete": Record<string, never>;
}
export interface QueryOutputs {
  "setup.status": { readonly setupRequired: boolean };
  me: { readonly user: User | null; readonly workspaces: readonly WorkspaceSummary[]; /** Whether the person gets the daily digest. */ readonly digest?: boolean; /** The workspace they last started a goal in. */ readonly startedIn?: string; /** What they say about themselves, when they do. */ readonly about?: string; /** Whether a chat of the person is linked; left out where this Brain has no bot. */ readonly chat?: "linked" | "none" };
  "packs.list": { readonly packs: readonly PackInfo[] };
  "pack.files": { readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }> };
  "workspace.get": Workspace;
  "workspace.files": { readonly files: readonly FileEntry[]; readonly total: number; readonly next: string | null; /** Only with `folder`. */ readonly folders?: readonly FolderEntry[] };
  "file.read": FileContent;
  inbox: Inbox;
  overview: Overview;
  queue: Queue;
  insights: Insights;
  "schedules.list": { readonly schedules: readonly ScheduleItem[] };
  /** `next`: the `cursor` of the page after this one, null at the end. `groups`: with `group`, the group each of `tasks` was listed under (a state, a Play or an agent; "" for none). `counts` and `total` answer `counts` of the question (see its input). */
  "tasks.list": { readonly tasks: readonly TaskSummary[]; readonly next: string | null; readonly groups?: readonly string[]; readonly total?: number; readonly counts?: { readonly [D in GoalDimension]?: Readonly<Record<string, number>> } };
  "task.get": Task;
  "task.calls": { readonly calls: readonly ToolCall[]; readonly next: string | null; /** How many calls the task and what is under it recorded. */ readonly total: number };
  /** `more`: the record holds events beyond this page, after the last one, or with `before`, before the first. */
  /** `draft`: the message the agent is writing now, when this read reaches the end of the record and a running attempt has one (never stored). */
  "task.events": { readonly events: readonly AttemptEvent[]; readonly more: boolean; readonly draft?: AttemptDraft };
  "approvals.list": { readonly approvals: readonly Approval[]; readonly next: string | null; readonly total: number };
  "approval.get": Approval;
  "usage.summary": UsageSummary;
  "memory.list": MemoryPage;
  "members.list": { readonly members: readonly Member[]; readonly next: string | null; readonly total: number; /** Only with the first page. */ readonly groups: readonly MemberGroup[] };
  /** Names only. `missing` are the secrets the active snapshot refers to that are not set. */
  "secrets.list": { readonly secrets: readonly SecretName[]; readonly next: string | null; readonly total: number; readonly missing: readonly string[] };
  "tokens.list": { readonly tokens: readonly ApiToken[]; readonly next: string | null; readonly total: number; readonly counts: { readonly live: number; readonly ended: number } };
  "runners.list": { readonly runners: readonly Runner[] };
  health: Health;
  "audit.verify": AuditVerifyResult;
  "users.list": { readonly users: readonly UserRow[]; readonly total: number; readonly counts: { readonly active: number; readonly invited: number; readonly deactivated: number; readonly admins: number }; readonly groups: readonly GroupRow[]; readonly workspaces: ReadonlyArray<{ readonly id: string; readonly name: string }> };
  "user.get": UserDetail;
}
export type CommandType = keyof typeof commands;
export type QueryType = keyof typeof queries;
/** The entries another system uses, published in docs/openapi.json: what the MCP server offers, and a test holds the two together. */
export const PUBLISHED: { readonly queries: readonly QueryType[]; readonly commands: readonly CommandType[] } = {
  queries: ["me", "overview", "queue", "insights", "workspace.files", "file.read", "tasks.list", "task.get", "task.events", "schedules.list", "packs.list", "audit.verify"],
  commands: ["task.create", "task.steer", "task.stop", "task.retry", "task.check", "task.answer", "task.checkpoint", "file.write", "file.delete", "pack.release", "workspace.create", "workspace.archive"],
};
/**
 * Everything an API token may call, all of it published; anything else is refused whatever its role, so a new entry is closed to tokens
 * until it is named here.
 * Nothing that waits for a person is here: confirming a plan, a check or sign-off, an answer, a checkpoint, an approval, a memory decision.
 */
export const TOKEN_MAY: { readonly queries: readonly QueryType[]; readonly commands: readonly CommandType[] } = {
  queries: ["me", "overview", "queue", "insights", "schedules.list", "workspace.files", "file.read", "tasks.list", "task.get", "task.events"],
  commands: ["task.create", "task.stop", "task.retry", "task.steer"],
};
/** What a caller sends (before defaults) and what a handler is given (after them). */
export type CommandRequest<T extends CommandType> = z.input<(typeof commands)[T]["input"]>;
export type CommandInput<T extends CommandType> = z.output<(typeof commands)[T]["input"]>;
export type QueryRequest<T extends QueryType> = z.input<(typeof queries)[T]["input"]>;
export type QueryInput<T extends QueryType> = z.output<(typeof queries)[T]["input"]>;
