import { join } from "node:path";
import { expectHolds, VERIFY_TAIL_CHARS, type ApprovalState, type AttemptEventBody, type BrainToolResponse, type JobOffer, type JsonValue, type OfferTool, type ReportedOutcome, type VerificationRow, type VerifyItem } from "@brain/contracts";
import { schemaProblem } from "@brain/contracts/validate";
import { isJsonObject } from "../engines/json-reply";
import { boundedToolText, wholeToolText } from "../engines/tool-calls";
import { type GovernorClient, isLeaseLost } from "../governor-client";
import { LauncherRefusal, type Launcher } from "../launcher-client";
import type { Yields } from "../engines/yields";
import { writeInside } from "../working-copy";
import { ANSWERS } from "../workspace-files";
import { type ApprovalVerdict, type ApprovalWait, waitForApproval } from "./approval";
import { Mocks } from "./mocks";
import { runScriptTool, runToolProof, type ToolRunResult } from "./script";

/**
 * The workspace-tool and Brain-run-tool calls of one attempt (docs/architecture.md section 7). Every call is validated against the
 * tool's input schema, recorded as a `tool.call` and a `tool.result` event, and carried out by what the tool is:
 * - a script (`run.sh`) runs in a tool sandbox; a host command runs through the launcher's operator-declared commands;
 * - a Brain-run tool is carried out by the Governor.
 * A `read` call runs at once. A `write` or `privileged` call is first asked for: approved, it runs; pending, the runner waits a minute for a
 * person, then runs it, or tells the agent why not. Still pending, an engine that yields ends there, and so does it after a question to a
 * person or a wait for something outside Brain; a proposal still being tried on past work is not waited for at all. Any other engine is told
 * that the call is held, and finishes its session (the work of a task with no turn boundary has two minutes for it). The Governor may answer a call itself, from its record. A call
 * with an effect whose end cannot be told (a timeout, a lost sandbox) is reported `unknown`, and its report reaches the Governor before the
 * agent reads the answer.
 */
export interface CallResult { readonly outcome: ReportedOutcome; readonly output: JsonValue; /** When the run whose answer is reused gave it. */ readonly reusedFrom?: number }

export interface ToolCallsDeps {
  readonly offer: JobOffer;
  readonly client: Pick<GovernorClient, "toolCall" | "approval" | "brainTool" | "secret" | "blob">;
  readonly launcher: Launcher | undefined;
  readonly attemptDir: string;
  /** Where the agent finds the working copy, when it reads files: an answer too long for the model is then kept whole beside it. */
  readonly readsAt?: string;
  readonly emit: (event: AttemptEventBody) => void;
  /** Pushes the working copy's state to the git store and uploads its diff, before a call with an effect is asked for: the Governor may need them (a pull request is opened from the state). */
  readonly syncState: () => Promise<void>;
  /** After a call with an effect has its result on record: what it changed is saved. */
  readonly saved: () => Promise<void>;
  /** Delivers the events reported so far. */
  readonly delivered: () => Promise<void>;
  /** A secret was leased: it is removed from whatever leaves the attempt from here on. */
  readonly leased: (value: string) => void;
  /** Whether a call's input holds the value of a secret or token this attempt holds. */
  readonly holdsSecret: (input: JsonValue) => boolean;
  /** The commits the attempt's working copy stands on, by project: sent with every call, so the Governor knows them before the attempt ends. */
  readonly baseCommits: () => Readonly<Record<string, string>>;
  /** The state commits pushed so far, by project; read after `syncState`. */
  readonly stateCommits: () => Readonly<Record<string, string>>;
  /** The lease is gone: the attempt must stop. */
  readonly leaseLost: () => void;
  readonly approval?: ApprovalWait;
  /** How the attempt is asked to end: a wait for a person is over then. */
  readonly yields?: Yields;
  /** The engine yields and this is the task's work: the session ends rather than hold the runner while it waits for a person. */
  readonly suspends?: boolean;
  /** For the task's work in an engine with no turn boundary: how long it may go on writing once it waits, before it is ended where it is. */
  readonly leavesAfterMs?: number;
  /** TEST ONLY: see `ScriptRun.unsandboxedForTests`. */
  readonly unsandboxedForTests: boolean;
  readonly signal: AbortSignal;
}

const SECRET_IN_INPUT = "The input holds the value of a secret or token, so the call was not made. A secret is never passed as an argument: a tool receives it from its own `secrets`.";
/** The longest a host command may be given to run (the launcher's own bound on the operator's `timeoutMs`). */
const HOST_COMMAND_MAX_MS = 600_000;
/** What a call is given beyond its own time to report how it ended. */
const REPORT_GRACE_MS = 90_000;
/** The longest a script or host command may take with the report of its end: what a stopping runner waits for one with an effect. */
export const callWithinMs = (tool: Pick<OfferTool, "hostCommand" | "timeoutSeconds">): number => (tool.hostCommand === undefined ? tool.timeoutSeconds * 1000 : HOST_COMMAND_MAX_MS) + REPORT_GRACE_MS;

const failed = (error: string): CallResult => ({ outcome: "failed", output: { error } });
const UNKNOWN_NOTE = "Whether this happened is not known. Do not make it again and do not look for another way: Brain finds out. Say in your answer that its outcome is unknown.";
const unknownResult = (output: JsonValue): CallResult => ({ outcome: "unknown", output: { ...(isJsonObject(output) ? output : { error: output }), unknown: true, note: UNKNOWN_NOTE } });
/** A call that ran: a result it cannot tell the end of is unknown for a call with an effect, and a failure of a read. */
const ran = (result: ToolRunResult, effect: OfferTool["effect"] = "read"): CallResult => (result.unknown && effect !== "read" ? unknownResult(result.output) : { outcome: result.ok ? "succeeded" : "failed", output: result.output });
const NOT_DONE = "The call was not made. Do not repeat it and do not look for another way to do the same thing.";
/** A person asks for changes of a proposal: the change was not made, and a changed one may be proposed. */
const REVISE = "The change was not made: the person asks for changes. Revise your proposal to answer their reason and make the call again with the whole new content of every file.";

export class ToolCalls {
  /** Calls this attempt asked for that still wait for a person: the attempt ends `held`. */
  held = 0;
  /** A question to a person was recorded (`task.ask`): the session should end its turn. */
  waitingForPerson = false;
  /** The agent added sub-tasks (`task.create`): the task waits for them once the session ends. */
  subtasks = false;
  /** The agent waits for something outside Brain (`task.wait`): the task goes on once the wait is over. `callback`: it may still hand out the address. */
  parked: "wait" | "callback" | undefined;
  private sequence = 0;
  /** Of a replay: the recordings its calls are answered from. */
  private readonly mocks: Mocks | undefined;

  constructor(private readonly deps: ToolCallsDeps) {
    this.mocks = deps.offer.mocks === undefined ? undefined : new Mocks(deps.offer.mocks);
  }

  /** What is wrong with a call's input, by the tool's input schema; nothing when it fits. */
  inputProblem(tool: OfferTool, input: JsonValue): string | undefined {
    return schemaProblem(tool.inputSchema, input);
  }

  /** One call the model made. Returns the text the model is shown. `session` is the model session's own signal: it ends with the attempt, and with the session's time. */
  async call(toolName: string, input: JsonValue, session?: AbortSignal, engineCallId?: string): Promise<string> {
    const signal = session ? AbortSignal.any([this.deps.signal, session]) : this.deps.signal;
    const { offer } = this.deps;
    const tool = offer.agent.tools.includes(toolName) ? offer.tools.find((candidate) => candidate.name === toolName) : undefined;
    if (!tool) return JSON.stringify({ refused: true, error: `There is no tool ${toolName} in this task.` });
    if (this.waitingForPerson) return JSON.stringify({ refused: true, error: "This task now waits for a person's answer. Make no more calls: end your turn and say what you are waiting for." });
    if (this.parked === "wait") return JSON.stringify({ refused: true, error: "This task now waits. Make no more calls: end your turn; you are run again when the wait is over." });
    // A stopping runner lets a script or host command with an effect come to its end and its report.
    const { yields } = this.deps;
    return tool.effect !== "read" && tool.runs !== "brain" && yields ? yields.during(callWithinMs(tool), () => this.make(tool, input, signal, engineCallId)) : this.make(tool, input, signal, engineCallId);
  }

  private async make(tool: OfferTool, input: JsonValue, signal: AbortSignal, engineCallId: string | undefined): Promise<string> {
    const { offer, emit } = this.deps;
    // The fence is part of the id: an attempt offered again never reuses the id, and so never the approval or the answer, of an earlier call.
    const callId = `${offer.attemptId}-f${offer.fence}-call-${++this.sequence}`;
    emit({ kind: "tool.call", callId, tool: tool.name, effect: tool.effect, input, ...(engineCallId ? { engineCallId } : {}) });
    // In a replay a call is answered from the recordings: nothing is run, asked for or waited for.
    const recorded = this.mocks?.answers(tool.name) ? this.mocks : undefined;
    let result: CallResult;
    try {
      // A secret is never an argument: the record, an approver and whatever the call reaches would each see it or something else than the call.
      const problem = this.deps.holdsSecret(input) ? SECRET_IN_INPUT : this.inputProblem(tool, input);
      result = problem === SECRET_IN_INPUT ? failed(problem) : problem ? failed(`The input does not fit the tool's inputs: ${problem}`) : recorded ? recorded.answer(tool.name, input) : tool.runs === "brain" ? await this.brain(tool, callId, input) : tool.effect !== "read" ? await this.withApproval(tool, callId, input, signal) : tool.cached ? await this.reusing(tool, callId, input, signal) : ran(await this.perform(tool, callId, input, signal));
    } catch (error) {
      if (isLeaseLost(error)) this.deps.leaseLost();
      const said = `The call could not be carried out: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`;
      // A Brain-run call with an effect whose answer never came back may have been carried out.
      result = tool.runs === "brain" && tool.effect !== "read" && !isLeaseLost(error) ? unknownResult({ error: said }) : failed(said);
    }
    // A call the session ends on while it waits for approval has no end yet: nothing is reported, and it stays open for the person.
    if (result.outcome === "held" && this.deps.yields?.atOnce) return boundedToolText(result.output);
    if (tool.name === "task.create" && result.outcome === "succeeded") this.subtasks = true;
    if (tool.name === "task.wait" && result.outcome === "succeeded" && !recorded) this.park(result.output);
    emit({ kind: "tool.result", callId, outcome: result.outcome, output: result.output });
    if (tool.effect !== "read") {
      // The end of an effect is on record before the agent goes on from it: a runner lost from here on loses no answer.
      await this.deps.delivered();
      if (!this.deps.yields?.atOnce) await this.deps.saved();
    }
    const remark = result.reusedFrom === undefined ? "" : `\n[Reused: the same call was answered at ${new Date(result.reusedFrom).toISOString()}, and nothing was run now.]`;
    return boundedToolText(result.output, { keepWhole: () => this.keepWhole(callId, result.output), remark });
  }

  /** Keeps an answer whole for an agent that reads files, and says where it reads it. */
  private keepWhole(callId: string, output: JsonValue): string | undefined {
    const { attemptDir, readsAt } = this.deps;
    return readsAt !== undefined && writeInside(join(attemptDir, "work"), ANSWERS, `${callId}.txt`, wholeToolText(output)) ? `${readsAt}/${ANSWERS}/${callId}.txt` : undefined;
  }

  /** A `read` tool whose answers are reused: Brain is asked first, and answers from an earlier run of the same call when it may. */
  private async reusing(tool: OfferTool, callId: string, input: JsonValue, signal: AbortSignal): Promise<CallResult> {
    const { offer, client } = this.deps;
    const asked = await client.toolCall(offer.attemptId, { fence: offer.fence, callId, tool: tool.name, input });
    if (asked.state === "cached") return { outcome: "succeeded", output: asked.output ?? null, reusedFrom: asked.at ?? 0 };
    if (asked.state !== "approved") return failed(asked.reason ?? "Brain did not allow the call");
    return ran(await this.perform(tool, callId, input, signal));
  }

  /** The one call of an `act` attempt, run exactly as the offer gives it: an approved one, one made again, or a tool's check. */
  async act(act: NonNullable<JobOffer["act"]>): Promise<CallResult> {
    const { offer, emit, client } = this.deps;
    const tool = offer.tools.find((candidate) => candidate.name === act.tool);
    emit({ kind: "tool.call", callId: act.callId, tool: act.tool, effect: tool?.effect ?? "privileged", input: act.input });
    let result: CallResult;
    try {
      const problem = tool ? this.inputProblem(tool, act.input) : `the offer does not carry tool ${act.tool}`;
      // The approval is read once more at the last moment: a change is never made on an approval that is no longer current. Only a read, a tool's check, needs none.
      const state: ApprovalState | undefined = problem || !act.approvalId ? undefined : (await client.approval(offer.attemptId, act.approvalId, { fence: offer.fence })).state;
      if (this.mocks) result = failed("A replay carries out no call.");
      else if (problem || !tool) result = failed(`The call cannot be run: ${problem}`);
      else if (act.approvalId ? state !== "approved" : tool.effect !== "read") result = failed(act.approvalId ? `The approval of this call is ${state}, so nothing was run.` : "A call with an effect needs its approval, so nothing was run.");
      else if (tool.runs === "brain") result = this.brainAnswer(await client.brainTool(offer.attemptId, { fence: offer.fence, callId: act.callId, tool: tool.name, input: act.input, baseCommits: this.deps.baseCommits(), stateCommits: this.deps.stateCommits() }), tool.name);
      else {
        // Reported before it runs, so that the record knows a runner that is lost came to the call.
        await this.deps.delivered();
        result = ran(await this.perform(tool, act.callId, act.input, this.deps.signal, act.operationId), tool.effect);
      }
    } catch (error) {
      if (isLeaseLost(error)) this.deps.leaseLost();
      result = failed(`The call could not be carried out: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`);
    }
    emit({ kind: "tool.result", callId: act.callId, outcome: result.outcome, output: result.output });
    await this.deps.delivered();
    return result;
  }

  /** A `read` tool run to verify work: no model asked for it and no person approves it. It passes when it succeeds and says what `expect` asks. */
  async verify(item: Extract<VerifyItem, { kind: "tool" }>): Promise<VerificationRow> {
    const { offer, emit } = this.deps;
    const callId = `${offer.attemptId}-f${offer.fence}-call-${++this.sequence}`;
    const tool = offer.tools.find((candidate) => candidate.name === item.tool && candidate.effect === "read" && candidate.runs !== "brain");
    emit({ kind: "tool.call", callId, tool: item.tool, effect: "read", input: item.input });
    let result: CallResult;
    try {
      const problem = tool ? this.inputProblem(tool, item.input) : "it is not a read tool this runner may run";
      result = problem || !tool ? failed(`The check cannot be run: ${problem}`) : this.mocks ? this.mocks.answer(tool.name, item.input) : ran(await this.perform(tool, callId, item.input, this.deps.signal));
    } catch (error) {
      if (isLeaseLost(error)) this.deps.leaseLost();
      result = failed(`The check could not be carried out: ${error instanceof Error ? error.message.slice(0, 300) : "unknown error"}`);
    }
    emit({ kind: "tool.result", callId, outcome: result.outcome, output: result.output });
    const pass = result.outcome === "succeeded" && (item.expect === undefined || expectHolds(item.expect, result.output));
    const said = typeof result.output === "string" ? result.output : JSON.stringify(result.output);
    return { kind: "tool", name: item.name, pass, tail: `${pass || item.expect === undefined || result.outcome !== "succeeded" ? "" : `Expected ${item.expect}\n`}${said.slice(-VERIFY_TAIL_CHARS)}` };
  }

  /** A script tool's own `test.sh`, offline and with no secret: it passes when it ends well and says `ok`; one that says `skipped` proved nothing (packs/README.md). */
  async proof(item: Extract<VerifyItem, { kind: "proof" }>): Promise<VerificationRow> {
    const { offer, emit } = this.deps;
    const tool = offer.tools.find((candidate) => candidate.name === item.tool);
    emit({ kind: "status", phase: "engine", detail: `testing ${item.tool}` });
    const ran = tool ? await runToolProof({ attemptId: offer.attemptId, attemptDir: this.deps.attemptDir, tool, requestId: `${offer.attemptId}-f${offer.fence}-proof-${++this.sequence}`, launcher: this.deps.launcher, blob: (ref) => this.deps.client.blob(ref), unsandboxedForTests: this.deps.unsandboxedForTests, signal: this.deps.signal }) : { pass: false, said: "the offer does not carry the tool" };
    return { kind: "proof", name: item.name, pass: ran.pass, ...(ran.skipped ? { skipped: true as const } : {}), ...(ran.said ? { tail: ran.said.slice(-VERIFY_TAIL_CHARS) } : {}) };
  }

  /** Runs a script tool or a host command now. */
  private async perform(tool: OfferTool, callId: string, input: JsonValue, signal: AbortSignal, operationId?: string): Promise<ToolRunResult> {
    const { offer, client, launcher } = this.deps;
    if (tool.hostCommand !== undefined) {
      if (!launcher) return { ok: false, output: { error: "Host commands need the launcher on this runner, and it has none. The command was not run." } };
      // The tool's inputs are the command's named arguments; the launcher checks each against the operator's pattern.
      const args = Object.fromEntries(Object.entries(isJsonObject(input) ? input : {}).map(([name, value]) => [name, typeof value === "string" ? value : JSON.stringify(value)]));
      try {
        const done = await launcher.hostCommand(tool.hostCommand, args, tool.effect === "read" ? "read" : "privileged", callId, signal);
        if (done.timedOut) return { ok: false, unknown: true, output: { error: "the command ran longer than its timeout and was stopped", output: done.stdout } };
        if (done.exitCode === 0) return { ok: true, output: done.stdout.trim() };
        return { ok: false, ...(done.exitCode < 0 || done.exitCode >= 128 ? { unknown: true as const } : {}), output: { error: `the command ended with exit code ${done.exitCode}`, output: done.stdout, stderr: done.stderr } };
      } catch (error) {
        const said = error instanceof Error ? error.message.slice(0, 500) : "the launcher refused the command";
        // A refusal ran nothing, except one that says the call already ran; a failure on the way may have run it.
        const refused = error instanceof LauncherRefusal && error.status !== 409;
        return { ok: false, ...(refused ? {} : { unknown: true as const }), output: { error: said } };
      }
    }
    return runScriptTool({
      attemptId: offer.attemptId, attemptDir: this.deps.attemptDir, tool, callId, input, launcher, unsandboxedForTests: this.deps.unsandboxedForTests, signal, operationId,
      blob: (ref) => client.blob(ref),
      secret: async (name) => { const { value } = await client.secret(offer.attemptId, { fence: offer.fence, name, use: { tool: tool.name } }); this.deps.leased(value); return value; },
    });
  }

  /**
   * A wait was registered. The session ends here, unless the agent is first to hand out the callback's address, which leaves the attempt in
   * no event, no result and no saved session from now on.
   */
  private park(output: JsonValue): void {
    if (!isJsonObject(output) || output["status"] !== "waiting") return;
    const address = output["callbackUrl"];
    this.parked = typeof address === "string" ? "callback" : "wait";
    if (typeof address === "string") this.deps.leased(address);
    else this.leave("wait");
  }

  /**
   * The task now waits: its session ends, so that no runner is held for it. An engine that yields ends at once; one with no turn boundary
   * is given a little time to write its answer first.
   */
  private leave(reason: "approval" | "question" | "wait"): void {
    const { yields, suspends, leavesAfterMs } = this.deps;
    if (suspends) yields?.now(reason);
    else if (leavesAfterMs !== undefined) yields?.within(leavesAfterMs, reason);
  }

  private wait(approvalId: string, signal: AbortSignal = this.deps.signal): Promise<ApprovalVerdict> {
    const { offer, client, yields } = this.deps;
    return waitForApproval(() => client.approval(offer.attemptId, approvalId, { fence: offer.fence }), { ...this.deps.approval, signal: yields ? AbortSignal.any([signal, yields.asked]) : signal }, isLeaseLost);
  }

  private notApproved(verdict: Exclude<ApprovalVerdict, { state: "approved" }>, approvalId: string | undefined): CallResult {
    if (verdict.state === "rejected") return { outcome: "rejected", output: { status: "rejected", reason: verdict.reason, note: verdict.revise ? REVISE : NOT_DONE } };
    this.held += 1;
    this.leave("approval");
    return { outcome: "held", output: { status: "held", ...(approvalId ? { approvalId } : {}), note: "This call waits for a person's approval and has NOT happened; if it is approved, Brain runs it after you finish. Do not repeat it and do not look for another way. Finish your work now and say in your answer that this call is held." } };
  }

  /** A script or host-command call with an effect: asked for, then run only once it is approved. */
  private async withApproval(tool: OfferTool, callId: string, input: JsonValue, signal: AbortSignal): Promise<CallResult> {
    const { offer, client } = this.deps;
    await this.deps.syncState();
    const asked = await client.toolCall(offer.attemptId, { fence: offer.fence, callId, tool: tool.name, input, baseCommits: this.deps.baseCommits(), stateCommits: this.deps.stateCommits() });
    if (asked.answered) return asked.answered;
    // An effect is never answered from a cache.
    const verdict: ApprovalVerdict = asked.state === "approved" ? { state: "approved" }
      : asked.state === "pending" && asked.approvalId ? await this.wait(asked.approvalId, signal)
      : { state: "rejected", reason: asked.reason ?? (asked.state === "expired" ? "the approval expired without a decision" : "the call was rejected") };
    return verdict.state === "approved" ? ran(await this.perform(tool, callId, input, signal, asked.operationId), tool.effect) : this.notApproved(verdict, asked.approvalId);
  }

  private brainAnswer(answer: BrainToolResponse, tool: string): CallResult {
    if (answer.state === "done") {
      // A question to a person answers at once with a waiting status: the session should end, the answer comes with the next attempt.
      if (tool === "task.ask" && isJsonObject(answer.output) && answer.output["status"] === "waiting") {
        this.waitingForPerson = true;
        this.leave("question");
      }
      return { outcome: "succeeded", output: answer.output };
    }
    if (answer.state === "failed") return failed(answer.error);
    if (answer.state === "unknown") return unknownResult({ error: answer.error });
    if (answer.state === "answered") return { outcome: answer.outcome, output: answer.output };
    if (answer.state === "rejected") return { outcome: "rejected", output: { status: "rejected", reason: answer.reason, note: answer.revise ? REVISE : NOT_DONE } };
    return this.notApproved({ state: "held" }, answer.approvalId);
  }

  /** A Brain-run tool: the Governor carries it out. One with an effect may answer pending first; once approved, the same call is sent again and runs. */
  private async brain(tool: OfferTool, callId: string, input: JsonValue): Promise<CallResult> {
    const { offer, client } = this.deps;
    if (tool.effect !== "read") await this.deps.syncState();
    const request = { fence: offer.fence, callId, tool: tool.name, input, baseCommits: this.deps.baseCommits(), stateCommits: this.deps.stateCommits() };
    const first = await client.brainTool(offer.attemptId, request);
    if (first.state !== "pending") return this.brainAnswer(first, tool.name);
    // A proposal being tried on past work cannot be approved for a while, and its replays may need this very slot: the wait is not begun.
    const verdict: ApprovalVerdict = first.evaluating ? { state: "held" } : await this.wait(first.approvalId);
    return verdict.state === "approved" ? this.brainAnswer(await client.brainTool(offer.attemptId, request), tool.name) : this.notApproved(verdict, first.approvalId);
  }
}
