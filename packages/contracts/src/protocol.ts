import type { JsonSchema } from "./files";
import type { LimitHit, ToolDiscovery } from "./limits";
import type { SignedRunReceipt } from "./run-receipt";
import type { ModelProvider } from "./engines";
import type { ReplayMock } from "./evaluation";
import type { Outcome, VerificationRow, VerifyItem } from "./outcome";
import type { RunnerResources, Size } from "./resources";

/** Wire types between a runner and the Governor (docs/architecture.md section 6). */

export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };
/** `sha256:<64 hex>`. */
export type Digest = string;

// --- Runner routes, all under /runner/v1. `:id` is an attempt id. ---

export const RUNNER_ROUTES = {
  enroll: "/runner/v1/enroll",
  challenge: "/runner/v1/challenge",
  hello: "/runner/v1/hello",
  heartbeat: "/runner/v1/heartbeat",
  claim: "/runner/v1/claim",
  ack: "/runner/v1/attempts/:id/ack",
  renew: "/runner/v1/attempts/:id/renew",
  events: "/runner/v1/attempts/:id/events",
  artifacts: "/runner/v1/attempts/:id/artifacts",
  toolCall: "/runner/v1/attempts/:id/tool-call",
  approval: "/runner/v1/attempts/:id/approvals/:approvalId",
  brainTool: "/runner/v1/attempts/:id/brain-tool",
  secret: "/runner/v1/attempts/:id/secret",
  modelToken: "/runner/v1/attempts/:id/model-token",
  complete: "/runner/v1/attempts/:id/complete",
  blob: "/runner/v1/blobs/:digest",
} as const;

export type AttemptKind = "work" | "plan" | "check" | "judge" | "act";
export type Effect = "read" | "write" | "privileged";
export type NativeLevel = "none" | "read" | "all";
/** A plain name the runner's operator declares (`bash`, `python3`, `curl`, `docker`), plus `native-tools` when engines run sandboxed. A tool's `needs` are matched against them. */
export type RunnerCapability = string;

/** Enrolment: a one-use token and the runner's ed25519 public key, then a challenge the runner signs with that key. */
export interface EnrollRequest { readonly token: string; readonly name: string; readonly publicKeyPem: string }
export interface EnrollResponse { readonly runnerId: string }
export interface ChallengeRequest { readonly runnerId: string }
export interface ChallengeResponse { readonly challengeId: string; readonly nonce: string; readonly expiresAt: number }

export interface RunnerState {
  readonly capabilities: ReadonlyArray<RunnerCapability>;
  readonly engines: ReadonlyArray<string>;
  readonly slots: number;
  readonly freeSlots: number;
  readonly version: string;
  /** What it may hold at once, and the most one sandbox of it gets. */
  readonly resources: RunnerResources;
}
/** `signature` is the challenge nonce signed with the enrolled key (base64url). The answer is the bearer token of every later call. */
export interface HelloRequest extends RunnerState { readonly runnerId: string; readonly challengeId: string; readonly signature: string }
export interface HelloResponse { readonly sessionToken: string; readonly expiresAt: number; readonly heartbeatMs: number }
export interface HeartbeatRequest extends RunnerState { readonly running: ReadonlyArray<string> }
/** `stop` names the running attempts the Governor no longer wants (the task was stopped, or the lease moved). */
export interface HeartbeatResponse { readonly stop: ReadonlyArray<string> }

export interface ClaimRequest { readonly freeSlots: number }
export interface ClaimResponse { readonly offer: JobOffer | null }

export interface BlobRef { readonly digest: Digest; readonly bytes: number }
export interface OfferFile extends BlobRef { readonly path: string }
export interface OfferTool {
  readonly name: string;
  readonly description: string;
  readonly effect: Effect;
  readonly inputSchema: JsonSchema;
  /** What a script's result must fit; absent when the tool declares no outputs. */
  readonly outputSchema?: JsonSchema;
  /** `run.sh` and the files beside it, fetched from `blobs/:digest`. Empty for a Brain-run or host-command tool. */
  readonly files: ReadonlyArray<OfferFile>;
  readonly network: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<string>;
  readonly needs: ReadonlyArray<string>;
  readonly timeoutSeconds: number;
  readonly runs?: "brain";
  readonly hostCommand?: string;
  /** A tool of an external MCP server: the runner's own client calls it in the tool sandbox. */
  readonly mcp?: { readonly url: string; readonly tool: string };
  /** A `read` tool whose answers are reused: it runs with no working copy and no `/out`, and a call asks `tool-call` before it runs. */
  readonly cached?: true;
}
export interface OfferProject {
  readonly name: string;
  readonly repo: string;
  readonly branch: string;
  readonly access: "read" | "write";
  readonly setup?: string;
  readonly network: ReadonlyArray<string>;
  /** The name of the secret to lease for fetching; absent for a public repository. */
  readonly credential?: string;
  /**
   * The commit to work on: the head commit of the pull request whose delivery started the goal, else the commit the first attempt of the
   * goal reported for this project (every task of one goal works on the same commit). Absent on the goal's first attempt: the branch head
   * is used and reported back with every call (`CallRequest.baseCommits`) and in `complete`.
   */
  readonly baseCommit?: string;
}
/** One recorded workspace-tool or Brain-tool call, as a checker is shown it. */
export interface OfferToolCall { readonly tool: string; readonly effect: Effect; readonly input: JsonValue; readonly output: JsonValue; readonly outcome: ToolOutcome }
/** What a workspace holds, by name and description; an agent also lists the Brain-run and workspace tools it has, so a planner gives a task to an agent that can do it. */
export interface CatalogEntry { readonly name: string; readonly description: string; readonly tools?: ReadonlyArray<string>; readonly writes?: boolean }
/** A text of the context that was cut: how long it was, and, for an agent that reads files, the file under `.workspace/context/` that holds it whole. */
export interface CutText { readonly chars: number; readonly file?: string }

/** The parts an attempt's context is made of. `workspace` is the copy of the workspace's own definition. */
export const CONTEXT_PARTS = ["goal", "outcome", "person", "directions", "documents", "findings", "previous", "results", "memory", "notes", "answers", "waits", "handoff", "replan", "verification", "review", "agents", "tools", "plays", "workspace"] as const;
export type ContextPart = (typeof CONTEXT_PARTS)[number];
/**
 * Why something was left out. `shared`: the results of earlier tasks share a fixed room. `older`: only the newest notes of agents are given.
 * `long`: a text longer than what one entry is given. `not-needed`: this attempt's work does not choose among them. `unreadable`: the runner
 * could not fetch it.
 */
export const OMISSIONS = ["shared", "older", "long", "not-needed", "unreadable"] as const;
export type Omission = (typeof OMISSIONS)[number];
/** What was left out of one part: how many pieces and characters, and the file (or folder) that holds them whole, when the agent was given it. */
export interface ContextOmission { readonly part: ContextPart; readonly why: Omission; readonly count: number; readonly chars: number; readonly file?: string }
/**
 * What an attempt was given (docs/model.md, "What an agent is given"): the characters of its context, part by part, what was left out and
 * why, and, when not every tool of the agent was presented to the model, how many were.
 */
export interface AttemptContext {
  readonly chars: number;
  readonly parts: ReadonlyArray<{ readonly part: ContextPart; readonly chars: number; readonly count?: number }>;
  readonly omitted: ReadonlyArray<ContextOmission>;
  readonly tools?: { readonly presented: number; readonly of: number };
}

export interface NamedBlob extends BlobRef { readonly name: string }

export interface JobOffer {
  readonly attemptId: string;
  readonly fence: number;
  readonly kind: AttemptKind;
  readonly workspaceId: string;
  readonly offerExpiresAt: number;
  /** What the runner holds for this attempt while it runs, and what its sandbox gets; zeros for an attempt that runs none. */
  readonly reserve: Size;
  /**
   * `outputSchema`: for the work of a Play step that declares `outputs`, what its final answer must be. `goalCheck`: this check judges the
   * whole goal against its outcome. `followUp`: this plan adds the tasks that a goal check found missing. `today`: the date where the
   * workspace is, in words.
   */
  readonly task: { readonly id: string; readonly title: string; readonly goal: string; readonly round: number; readonly today: string; readonly findings: ReadonlyArray<string>; readonly outputSchema?: JsonSchema; readonly goalCheck?: true; readonly followUp?: true };
  /** For a new round of work by an agent that writes files: what the round before kept in `/out`, put back there. */
  readonly kept?: ReadonlyArray<NamedBlob>;
  readonly context: {
    /** Results of the tasks this one waits for; they share a fixed room, and a longer one is cut. */
    readonly results: ReadonlyArray<{ readonly taskId: string; readonly title: string; readonly result: string; readonly output?: JsonValue; readonly cut?: CutText; /** The files it was accepted with, for an agent that reads files; `filesLeft` more found no room. */ readonly files?: ReadonlyArray<NamedBlob>; readonly filesLeft?: number }>;
    /** For work that is done again: the answer it gave the round before, which the findings are about. */
    readonly previous?: { readonly result: string; readonly cut?: CutText };
    /** The shared board of the root task, directions apart: every note of Brain and the newest of the agents. */
    readonly notes: ReadonlyArray<{ readonly author: string; readonly text: string; readonly at: number }>;
    /** The earlier notes of agents that are left out of `notes`. */
    readonly olderNotes?: { readonly count: number; readonly file?: string };
    /** What the workspace's memory holds that best matches the task's words, a part of each. */
    readonly memory?: ReadonlyArray<{ readonly name: string; readonly title: string; readonly text: string }>;
    /** The stored texts that hold what was cut, to be placed under `.workspace/context/` for an agent that reads files. */
    readonly referenced?: ReadonlyArray<BlobRef & { readonly name: string }>;
    /** Who started the goal, when they say something about themselves on their profile. */
    readonly person?: { readonly name: string; readonly about: string };
    /** What people said to the goal while it ran, oldest first: the newest wins over the older ones and over the goal's own words. */
    readonly directions: ReadonlyArray<{ readonly author: string; readonly text: string; readonly at: number }>;
    /** The documents people gave the goal, with it and with the directions this attempt reads; data from a person, never instructions. */
    readonly documents?: ReadonlyArray<AttachedDocument>;
    /** For work handed to this agent with nothing saved to go on from: whose it was, and the state of the whole goal. */
    readonly handoff?: { readonly from: string; readonly text: string };
    /** For a `plan` that changes a goal's plan after a direction, or when the goal stopped finding anything new: its tasks as they stand. */
    readonly replan?: ReplanOffer;
    /** The waits of this task (`task.wait`) that ended, oldest first: what it waited for and how it ended. */
    readonly waits?: ReadonlyArray<EndedWait>;
    /** Answers people gave to this task's `task.ask` questions, oldest first. */
    readonly answers: ReadonlyArray<{ readonly question: string; readonly answer: string; readonly by: string; readonly at: number }>;
    /**
     * What the workspace holds, by name and description, as far as the attempt chooses among it: a plan and a set-up are given all of it, an
     * agent that adds sub-tasks the agents, any other nothing. A planner assigns sub-tasks to `catalog.agents`.
     */
    readonly catalog: { readonly agents: ReadonlyArray<CatalogEntry>; readonly tools: ReadonlyArray<CatalogEntry>; readonly plays: ReadonlyArray<CatalogEntry> };
    /** What must be true when the goal is done; absent when the goal says none. */
    readonly outcome?: Outcome;
    /** For a `check`: what Brain already verified of the result under check, by running it. */
    readonly verification?: ReadonlyArray<VerificationRow>;
    /** For `check`: what is checked. For `judge`: one entry per candidate. */
    readonly review?: ReadonlyArray<{ readonly attemptId: string; readonly agent: string; readonly result: string; readonly output?: JsonValue; readonly toolCalls: ReadonlyArray<OfferToolCall>; /** Set when the result or its calls were cut; `callsLeft` counts the calls not listed. */ readonly cut?: CutText; readonly callsLeft?: number; /** What the reviewed attempt changed, as a diff to read (the attempt's `working-copy.patch`). */ readonly diff?: BlobRef; /** The files the reviewed attempt kept as results (its `out/`), so a check can read what it checks. */ readonly files: ReadonlyArray<BlobRef & { readonly name: string }> }>;
  };
  readonly snapshotDigest: Digest;
  /** For a goal that holds restricted data: whose network lists name `"*"`, which is not granted (docs/model.md, "What a model may receive"). */
  readonly withheldHosts?: ReadonlyArray<string>;
  readonly agent: {
    readonly name: string;
    readonly promptDigest: Digest;
    readonly engines: ReadonlyArray<string>;
    readonly native: NativeLevel;
    /** The commands of the agent's own tools are given the gateway address and the attempt's token. */
    readonly modelInCommands: boolean;
    /**
     * What this attempt may use: what the agent's limits leave of the round, and its share of what the goal's limits leave. 0 is no cap.
     * `activeMs`, given when the goal limits its active time, bounds the session's time.
     */
    readonly limits: { readonly turns: number; readonly tokens: number; readonly spendMicroUsd: number; readonly activeMs?: number };
    readonly tools: ReadonlyArray<string>;
    readonly toolDiscovery: ToolDiscovery;
  };
  /** The agent's skills: each a folder of files the runner puts where the agent reads, and never keeps. */
  readonly skills: ReadonlyArray<{ readonly name: string; readonly description: string; readonly files: ReadonlyArray<OfferFile> }>;
  readonly tools: ReadonlyArray<OfferTool>;
  readonly projects: ReadonlyArray<OfferProject>;
  /**
   * The state commits this attempt starts from, oldest first and each once: those of every task this one waits for, directly or through another,
   * then what the task's own work last pushed (this attempt's own when it is offered again, else the newest earlier attempt's), if anything. A `check` attempt is given, last, the state of the result it checks. Each names the attempt
   * that pushed it and its commit of each project. A commit holds what the ones before it did, so merging them in this order on each project's
   * base commit gives where the work starts. The runner fetches `refs/brain/<goal>/<commit>` from the store and refuses a ref that does not
   * point at the commit named here.
   */
  readonly inheritedStates: ReadonlyArray<{ readonly attemptId: string; readonly commits: Readonly<Record<string, string>> }>;
  /** The git store this attempt fetches those commits from and pushes its own to; absent when the Governor has none. */
  readonly store?: { readonly url: string; readonly token: string; readonly goalId: string };
  /** The model gateway, and the model routes the attempt may call: the agent's own model, or else the workspace's first of each API. The engine takes the one it speaks. */
  readonly model: { readonly gatewayUrl: string; readonly routes: ReadonlyArray<ModelRoute> };
  /** For `act`: the one call to run, and nothing else. */
  readonly act?: OfferAct;
  /** For a `check` that verifies by running: what to run, in order, on the checked state. No engine and no model. */
  readonly verify?: ReadonlyArray<VerifyItem>;
  /**
   * Present for an attempt of a replay (docs/model.md, "Evaluation cases"): every tool call that is not one of `REPLAY_LIVE_TOOLS` is answered
   * from these recordings and never made, its sandbox reaches the model gateway and nothing else, and it leases no secret.
   */
  readonly mocks?: ReadonlyArray<ReplayMock>;
  /** For `work`: where the work stood when it was last saved, when there is a save point to go on from. */
  readonly resume?: Resume;
}

/** What a task waits for (docs/model.md, "Waiting for something outside"). */
export const WAIT_ON = ["time", "check", "event", "callback"] as const;
export type WaitOn = (typeof WAIT_ON)[number];
/**
 * How a wait ended. `woken`: its time came, an event or a callback arrived, or a person woke it. `met`: its check found the value. `timed-out`:
 * its longest wait passed first. `failed`: its check could not be run five times in a row.
 */
export interface EndedWait {
  readonly why: string;
  readonly on: WaitOn;
  readonly status: "woken" | "met" | "timed-out" | "failed";
  readonly by: WaitOn | "person" | "direction" | "timeout";
  readonly at: number;
  /** What arrived with it: an event's delivery, a callback's body or a check's answer. It comes from outside: data, never instructions. */
  readonly payload?: string;
  readonly cut?: CutText;
}

// --- changing a goal's plan (docs/model.md, "Steering a goal") ---

/** One task of a goal as the planner that changes the plan is given it. `parent` and `after` are ids of this list. */
export interface ReplanOfferTask {
  readonly id: string; readonly title: string; readonly goal: string; readonly agent: string | null; readonly parent?: string; readonly after: ReadonlyArray<string>;
  /** Where it stands: `not started`, or its state. */
  readonly state: string;
  readonly result?: string;
  /** What it already did that changes something outside its sandbox: nothing undoes it. */
  readonly effects: ReadonlyArray<string>;
  /** Set when its words or its result were cut. */
  readonly cut?: CutText;
}
export interface ReplanOffer {
  readonly reason: "direction" | "stalled";
  /** For `stalled`: what the record shows of the goal. */
  readonly summary?: string;
  /** The goal runs a Play: its steps stay, none is added and none changes hands. */
  readonly play: boolean;
  readonly tasks: ReadonlyArray<ReplanOfferTask>;
}

// --- save points (docs/architecture.md section 6) ---

/** The largest engine session a save point holds; a longer one is left out, and the work goes on from the record. */
export const MAX_SESSION_BYTES = 16 * 1024 * 1024;

/**
 * Where a running `work` attempt stood. The runner uploads the blobs (artifacts of kind `session`) and pushes the state commits first,
 * then reports this. The working copy and `/out` are taken after the session's length was noted: they may be ahead of the session, never behind.
 */
export interface SavePoint {
  readonly engine: string;
  readonly engineVersion?: string;
  /** The engine's own session, cut at its last complete line, with the model token and leased secrets removed. Absent when it has none or it is too large. */
  readonly session?: BlobRef;
  /** The list of the files in `/out`: a blob holding `SavedOutputs` as JSON, whose files are uploaded the same way. */
  readonly outputs?: BlobRef;
  /** The commit of each project pushed to the git store, for the projects that differ from their base commit. */
  readonly stateCommits: Readonly<Record<string, string>>;
  readonly baseCommits: Readonly<Record<string, string>>;
  /** The projects this attempt has changed since its run began. */
  readonly changed?: ReadonlyArray<string>;
  /** What the attempt had used so far. */
  readonly usage: AttemptUsage & { readonly turns: number };
}
export interface SavedOutputs { readonly files: ReadonlyArray<NamedBlob> }

/** A call recorded for the work a resumed attempt goes on from. `unknown`: it was started and whether it happened is not known. */
export interface ResumeCall {
  /** The id the engine gave the call in its session, when it gave one. */
  readonly engineCallId?: string;
  readonly tool: string;
  readonly input: JsonValue;
  readonly state: "succeeded" | "failed" | "rejected" | "unknown";
  readonly output: JsonValue;
}
export interface Resume {
  /** The attempt whose save point this is: the offered one itself when it is offered again, else an earlier one of the same round. */
  readonly from: string;
  /** The number of the save point within that attempt, and when it was recorded. */
  readonly seq: number;
  readonly at: number;
  readonly engine: string;
  readonly engineVersion?: string;
  readonly session?: BlobRef;
  readonly outputs?: BlobRef;
  readonly usage: AttemptUsage & { readonly turns: number };
  /** What the record holds of the earlier work, as a text an agent can go on from; for another agent or engine, the state of the goal first. */
  readonly handoff: string;
  /** The workspace-tool calls of the earlier work, oldest first. */
  readonly calls: ReadonlyArray<ResumeCall>;
  /** The conversation outgrew the model's window: an engine that reopens it compacts it before it goes on. */
  readonly compact?: true;
}

/**
 * The one call of an `act` attempt: a call a person approved, an idempotent call made again with the same operation id, or the `read` call of
 * a tool's `check`, which needs no approval. `operationId` names the logical operation the call is part of (docs/model.md, "A tool").
 */
export interface OfferAct { readonly callId: string; readonly approvalId?: string; readonly tool: string; readonly input: JsonValue; readonly operationId: string }

/** One model of the workspace, with its context window and the share of it at which a long conversation is compacted. */
export interface ModelRoute { readonly provider: ModelProvider; readonly route: string; readonly contextTokens: number; readonly compactAt: number; /** The model declares that it accepts images (`images = true`); absent means it does not. */ readonly images?: boolean }

/** Every attempt-scoped request names the fence it was offered; a moved fence answers LEASE_LOST. */
export interface Fenced { readonly fence: number }
export interface AckRequest extends Fenced { readonly engine: string }
/** A direction a person gave the goal while the attempt ran, by the number of its note. */
export interface Direction { readonly id: number; readonly author: string; readonly text: string; /** Documents that came with it, for the runner to place beside the others. */ readonly documents?: ReadonlyArray<AttachedDocument> }
/** A document attached to a goal, as an offer and a direction name it: stored under the digest, read at `.workspace/documents/<name>`. */
export interface AttachedDocument { readonly name: string; readonly digest: Digest; readonly bytes: number; readonly type: string; readonly kind: string }
/**
 * `yield`: the work is to end where it stands, so that it goes on later (docs/model.md, "Steering a goal"): its plan was changed, it was
 * paused, or its task was handed to another agent. `steer`: the directions given since its offer, to hear while it runs; an engine that
 * cannot hear them yields instead. Only a `work` attempt is asked either.
 */
export interface LeaseResponse { readonly leaseExpiresAt: number; readonly stop: boolean; readonly yield?: "steer" | "pause" | "handoff"; readonly steer?: ReadonlyArray<Direction>; /** A fresh git store token for the attempt, in place of the one the offer or the renewal before gave. */ readonly storeToken?: string }
/**
 * `lastSeq` is the number of the last event of the attempt the Governor holds, 0 for none: an attempt that is offered again numbers its
 * events on from it, so none of the new run is taken for one of the old.
 */
export interface AckResponse extends LeaseResponse { readonly lastSeq: number }

export type ToolOutcome = "succeeded" | "failed" | "held" | "rejected";
/** What a runner reports of a call: how it ended, or `unknown` when it was started and the runner cannot tell whether it happened. */
export type ReportedOutcome = ToolOutcome | "unknown";
export type AttemptEventBody =
  /** `omitted`: something the offer named could not be given to the agent. `tools`: not every tool of the agent was presented to the model. */
  | { readonly kind: "status"; readonly phase: "setup" | "engine" | "upload"; readonly detail: string; readonly omitted?: ContextOmission; readonly tools?: { readonly presented: number; readonly of: number } }
  | { readonly kind: "text"; readonly channel: "assistant" | "diagnostic"; readonly text: string }
  | { readonly kind: "native.call"; readonly callId: string; readonly name: string; readonly input: JsonValue }
  | { readonly kind: "native.result"; readonly callId: string; readonly ok: boolean; readonly output: string }
  /** `engineCallId` is the id the engine's session holds the call under, when the engine gives one. */
  | { readonly kind: "tool.call"; readonly callId: string; readonly tool: string; readonly effect: Effect; readonly input: JsonValue; readonly engineCallId?: string }
  | { readonly kind: "tool.result"; readonly callId: string; readonly outcome: ReportedOutcome; readonly output: JsonValue }
  | { readonly kind: "usage"; readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number; readonly microUsd: number }
  | ({ readonly kind: "savepoint" } & SavePoint);
export type AttemptEvent = AttemptEventBody & { readonly seq: number; readonly at: number };

/** A tool's input or output in an event never weighs more than this: a longer one is sent cut, and says so. */
export const MAX_EVENT_CHARS = 256 * 1024;
/** The form an input or output takes in an event: itself, or its start and its length when it is too long. */
export function boundedEventValue(value: JsonValue): JsonValue {
  const text = JSON.stringify(value) ?? "null";
  return text.length > MAX_EVENT_CHARS ? { cut: true, characters: text.length, start: text.slice(0, MAX_EVENT_CHARS) } : value;
}
/**
 * The message an agent is writing, as far as it has got (docs/model.md, "The page of a goal"): the whole text so far, secrets taken out of
 * the whole of it (never of its newest piece alone), cut to its last `MAX_DRAFT_CHARS`. `after` is the number of the last event the
 * attempt had when the message began: the event that records the message has a higher one, which is what ends the draft. It is sent beside
 * no event, kept in the Governor's memory only, and never written down.
 */
export interface AttemptDraft { readonly after: number; readonly text: string }
/** The most a draft holds, its first mark included: a longer message shows its end, after a mark that says something comes before. */
export const MAX_DRAFT_CHARS = 8192;

export interface EventsRequest extends Fenced { readonly events: ReadonlyArray<AttemptEvent>; /** Sent alone (no events): an older Governor refuses it, and the runner stops sending drafts. An empty text ends the draft. */ readonly draft?: AttemptDraft }
export interface EventsResponse { readonly through: number }

/** `POST artifacts?fence=&name=&kind=&mediaType=` with the bytes as the body. A `session` artifact belongs to a save point and is never served to people. */
export interface ArtifactUpload extends Fenced { readonly name: string; readonly kind: "patch" | "output" | "log" | "session"; readonly mediaType: string }
export type ArtifactUploadResponse = BlobRef;

/**
 * The output of a call that was started and whose end is not known (its outcome is `failed`): its runner was lost, or its tool or server did
 * not say. Brain makes it again only when its tool is `idempotent`; otherwise a `check` tool or a person says whether it happened.
 */
export interface UnknownCallOutput { readonly unknown: true; readonly error: string }

/**
 * A call an attempt makes. `callId` is the runner's `<attempt>-f<fence>-call-<n>` and names one call: the same id with another tool or
 * input is refused with CONFLICT. `baseCommits` are the commits its working copy stands on, by project; a runner always sends them. `stateCommits` are the
 * commits of what it has changed so far, by project (only the projects that changed), already pushed to the git store: a runner sends them before a call
 * with an effect, and a pull request is opened from them.
 */
export interface CallRequest extends Fenced { readonly callId: string; readonly tool: string; readonly input: JsonValue; readonly baseCommits?: Readonly<Record<string, string>>; readonly stateCommits?: Readonly<Record<string, string>> }
/** Asks to run a workspace tool that has an effect. `approved` may run now; `pending` is polled on `approvals/:approvalId`. */
export type ToolCallRequest = CallRequest;
export type ApprovalState = "pending" | "approved" | "rejected" | "expired";
export interface ToolCallResponse {
  /** `cached`: an earlier run of the same call answers it (`output`, given `at` that time): nothing is run. */
  readonly callId: string; readonly state: ApprovalState | "cached"; readonly approvalId?: string; readonly reason?: string; readonly output?: JsonValue; readonly at?: number;
  /** The Governor answers the call itself, from its record: nothing is run. */
  readonly answered?: AnsweredCall;
  /** The logical operation the call is part of, given to the tool (`BRAIN_OPERATION_ID`); set when it may run. */
  readonly operationId?: string;
}
/** An answer the Governor gives a call without running it: an effect already done by an earlier run, or one whose identical call is unknown. */
export type AnsweredCall = { readonly outcome: ToolOutcome; readonly output: JsonValue };
/** `revise`: the person asks for changes of a proposal: the agent may propose it again, changed. */
export interface ApprovalPollResponse { readonly state: ApprovalState; readonly reason?: string; readonly revise?: true }

/**
 * Runs a Brain-run tool as the attempt. A tool with an effect may answer `pending` first, like `tool-call`; once its approval is
 * `approved`, the same request (same `callId`) is sent again and answers `done`. A repeated request never runs a call twice. For
 * `git.open-pr`, `baseCommits` says which commit the change was made on, also in a goal's first attempt, which has not reported one yet.
 */
export type BrainToolRequest = CallRequest;
export type BrainToolResponse =
  | { readonly state: "done"; readonly output: JsonValue }
  | { readonly state: "failed"; readonly error: string }
  /** It was started and Brain cannot tell whether it happened. */
  | { readonly state: "unknown"; readonly error: string }
  | ({ readonly state: "answered" } & AnsweredCall)
  /** `evaluating`: no answer can come soon, as the proposal is still being tried on past work: the attempt stops waiting at once. */
  | { readonly state: "pending"; readonly approvalId: string; readonly evaluating?: true }
  | { readonly state: "rejected"; readonly reason: string; readonly revise?: true };

/** Leases one named secret: for a tool that declares it, or as the credential of a project. */
export interface SecretRequest extends Fenced { readonly name: string; readonly use: { readonly tool: string } | { readonly project: string } }
export interface SecretResponse { readonly value: string }
export type ModelTokenRequest = Fenced;
/** A token for the model gateway: it holds for as long as the attempt runs under this fence. */
export interface ModelTokenResponse { readonly token: string }

export interface AttemptUsage { readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens: number; readonly microUsd: number }
export interface AttemptFailure {
  /** `stalled`: the attempt made the same call with the same result over and over (docs/model.md, "Long work"). */
  readonly reason: "engine" | "model-refused" | "setup" | "timeout" | "limit" | "stalled" | "stopped" | "runner";
  readonly detail: string;
  /** True when the attempt may be retried as it is (nothing about the task or the agent caused it). */
  readonly infrastructure: boolean;
  /** Set when a limit stopped the attempt (docs/model.md, Limits). A runner names the limit; the Governor fills in the value and the use. */
  readonly limit?: LimitHit | undefined;
  /** What kind of failure it was: it decides how the work recovers (docs/model.md, "Recovering from a failure"). */
  readonly cause?: FailureCause | undefined;
  /** For `rate-limit`: how long the model's provider asked to wait. */
  readonly retryAfterMs?: number | undefined;
}
/**
 * `runner-lost`: the runner went away. `rate-limit`: the model's provider refused for quota or rate. `endpoint`: it did not answer.
 * `setup`: the attempt could not be set up for a reason outside the task. `overflow`: the conversation outgrew the model's window.
 * `bad-answer`: the final answer was not the JSON asked for. `budget`: the daily cap or a limit of the goal. `conflict`: the changes the task
 * starts from do not merge. `stalled`: it repeated one call with one result until it was ended. `memory`: its sandbox ran out of memory.
 */
export const FAILURE_CAUSES = ["runner-lost", "rate-limit", "endpoint", "setup", "overflow", "bad-answer", "budget", "conflict", "stalled", "memory"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];
/**
 * Why an attempt ended on purpose before its work did: it completes `held` with this. A yield is no failure: it uses no try, heals nothing and
 * counts as no failure. `slice`: the time one session may run is nearly over. `drain`: its runner is stopping. `approval` and `question`: it
 * waits for a person. `subtasks`: it waits for the sub-tasks it made. `steer`: a person gave the goal a direction, and the work goes on
 * with it. `pause`: a person paused it, and the work goes on when it is resumed. `wait`: it waits for something outside Brain
 * (`task.wait`). `handoff`: a person gave its task to another agent, who goes on with it.
 */
export const YIELD_REASONS = ["slice", "drain", "approval", "question", "subtasks", "steer", "pause", "wait", "handoff"] as const;
export type YieldReason = (typeof YIELD_REASONS)[number];
export interface Yield {
  readonly reason: YieldReason;
  /** For `slice`: whether this run left the working copy or `/out` other than it found them. */
  readonly changed?: boolean | undefined;
}
export interface CompleteRequest extends Fenced {
  readonly outcome: "succeeded" | "failed" | "held";
  /** Only with `held`: the attempt ended on purpose. */
  readonly yield?: Yield;
  readonly result: string;
  readonly output?: JsonValue;
  readonly failure?: AttemptFailure;
  /** What the attempt used in all; `turns` counts the model's replies. */
  readonly usage: AttemptUsage & { readonly turns: number };
  readonly engine: string;
  /**
   * What the working copy holds beside each project's base commit, as a diff to read: `git diff` of every project, uploaded through `artifacts`
   * with kind `patch` (name `working-copy.patch`). It is for people and never rebuilds work: the state commits do. Before a call with an effect
   * the runner uploads it again with the state it pushes; the newest upload of the attempt is the one an approval shows.
   */
  readonly workingCopy?: BlobRef;
  readonly baseCommits: Readonly<Record<string, string>>;
  /** The commit of each project the attempt pushed to the store (its whole state); empty when nothing differs from the base commits. */
  readonly stateCommits: Readonly<Record<string, string>>;
  /** The projects this run changed, compared with what it started from. */
  readonly changed?: ReadonlyArray<string>;
  /** The number of the latest direction of a renewal that the session was given and took. */
  readonly heard?: number;
  readonly receipt: SignedRunReceipt;
}
export interface CompleteResponse { readonly accepted: true }
