import { BrainError, domainDigest, EVALUATION_TYPE, isReserved, isSlug, mayReceive, type BrainToolRequest, type BrainToolResponse, type JsonValue, type ToolOutcome } from "@brain/contracts";
import { tx } from "../db";
import type { Gov } from "../dispatch";
import { openPullRequest, pullRequestChange, pushable } from "../integrations/pull-request";
import { postTeams, teamsAddress } from "../integrations/teams";
import { proposeMemory, searchMemory } from "../memory/memory";
import { capProblem } from "../tasks/budget";
import { continueAfter, settle } from "../tasks/orchestrator";
import { callOf, isExecuting, markUnknown } from "../tasks/reconcile";
import { startWait, WAIT_TOOL, wakeUrl } from "../tasks/wait";
import { running } from "./running";
import { startableBy, startRefusal, starterOfAgent } from "../tasks/starters";
import { callRowId, isReplay, taskOf, type AttemptRow, type TaskRow, writeNote } from "../tasks/rows";
import { insertTask } from "../tasks/store";
import { assertSameCall, authorizeCall, finishCall, openCall, type PullRequestChange } from "../trust/approvals";
import { activeManifest, getWorkspace, manifestOf, type Committed } from "../workspace/store";
import { levelOf } from "../attempts/cleared";
import { applyFix, commitFix, planFix, WorkspaceChanged, type FixPlan } from "./fix";
import { isSetUp, mayRevise } from "../tasks/setup";
import { isTrying, startProposal } from "../evaluation/proposal";
import { runGoals } from "./ask";
import { runHistory, sourcesOf } from "./history";
import { clearanceOf, runPlatform } from "./platform";
import { statsAnswer } from "../tasks/strategy";
import { ToolRefusal, UnknownOutcome } from "./schema";
import { errorFields, log } from "../log";
import { schemaProblem } from "@brain/contracts/validate";

/**
 * The tools the Governor carries out itself, as the attempt that calls them (docs/architecture.md section 7; inputs and outputs in
 * packs/README.md). Every call is recorded; one with an effect waits for its approval like any other.
 */
type Input = { readonly [name: string]: JsonValue };

/** The tools that only touch Brain's own record: they run inside the transaction that records the call. */
function runNow(gov: Gov, attempt: AttemptRow, task: TaskRow, tool: string, input: Input): JsonValue {
  const { db } = gov;
  const actor = { kind: "agent" as const, id: attempt.agent, attemptId: attempt.id };
  if (tool === "task.note") {
    const id = writeNote(gov, task, attempt.agent, attempt.id, input["text"] as string);
    return { id: String(id) };
  }
  if (tool === "memory.search") return { results: searchMemory(gov, task.workspace_id, input["query"] as string, (input["limit"] as number | undefined) ?? 5) };
  if (tool === "memory.propose") {
    if (!isSlug(input["name"] as string)) throw new ToolRefusal("The name must be lower-case words joined by hyphens, such as release-checklist");
    if (isReserved(input["name"] as string)) throw new ToolRefusal("index and log are kept for the memory's listing and history: choose another name");
    if (typeof input["type"] === "string" && input["type"].trim() === EVALUATION_TYPE) throw new ToolRefusal("An evaluation case is saved by a person, who reviews what it expects: it cannot be proposed here");
    return { id: proposeMemory(gov, attempt, { name: input["name"] as string, title: input["title"] as string, ...(typeof input["type"] === "string" ? { type: input["type"] } : {}), text: input["text"] as string, sources: sourcesOf(gov, attempt, task, input["sources"]) }), status: "proposed" };
  }
  if (tool.startsWith("platform.")) return runPlatform(gov, attempt, task, tool, input);
  if (tool.startsWith("goal.")) return runGoals(gov, attempt, task, tool, input);
  if (tool.startsWith("history.")) return runHistory(gov, attempt, task, tool, input);
  // What the workspace's own record says could be done better.
  if (tool === "workspace.stats") {
    const clearance = clearanceOf(gov, attempt, task);
    const active = activeManifest(gov, task.workspace_id);
    return statsAnswer(gov, task.workspace_id, (goal) => mayReceive(clearance, levelOf(gov, { workspace_id: task.workspace_id, ...goal }, active)));
  }
  // The three below change the course of the task itself, so only its own work may use them.
  if (attempt.kind !== "work" || attempt.candidate !== null) throw new ToolRefusal(`${tool} is only for the attempt that does a task's work, and not for one of several candidates`);
  if (tool === "task.ask") return { status: "waiting" };
  if (tool === WAIT_TOOL) return startWait(gov, attempt, task, input, manifestOf(gov, task.snapshot_digest));
  const agent = input["agent"] as string;
  const all = manifestOf(gov, task.snapshot_digest).agents;
  const agents = startableBy(all, starterOfAgent(attempt.agent)).map(([name]) => name);
  if (!all[agent]) throw new ToolRefusal(`There is no agent "${agent}". The agents of this workspace are: ${agents.join(", ")}`);
  // A replay runs as it was: nothing starts differently there.
  const refused = isReplay(task) ? undefined : startRefusal(all, agent, starterOfAgent(attempt.agent));
  if (refused !== undefined) throw new ToolRefusal(`${refused}. The agents you may give work to are: ${agents.join(", ")}`);
  const after = (input["after"] as string[] | undefined) ?? [];
  const siblings = new Set((db.prepare("SELECT id FROM tasks WHERE parent_id=?").all(task.id) as Array<{ id: string }>).map((row) => row.id));
  const unknown = after.find((id) => !siblings.has(id));
  if (unknown !== undefined) throw new ToolRefusal(`"${unknown}" is not a sub-task of your task; after takes ids that earlier task.create calls returned`);
  const capped = capProblem(gov, task, 1);
  if (capped) throw new ToolRefusal(`${capped.said}. Do the rest of the work yourself.`);
  const child = insertTask(gov, actor, {
    workspaceId: task.workspace_id, parent: task, snapshotDigest: task.snapshot_digest, title: (input["title"] as string).trim().slice(0, 200) || "Sub-task", goal: input["goal"] as string, agent, state: "waiting",
    createdBy: isReplay(task) ? task.created_by : `agent:${attempt.id}`, after, starter: starterOfAgent(attempt.agent),
  });
  // The calling task waits for its sub-task: when its attempt ends it is run again, with the sub-task's result in its context.
  db.prepare("INSERT INTO task_deps(task_id, waits_for) VALUES (?,?)").run(task.id, child.id);
  settle(gov, task.root_id);
  return { id: child.id };
}

/** The tools that reach another server. They run after the call is recorded and approved, outside any transaction. */
async function runOutside(gov: Gov, attempt: AttemptRow, task: TaskRow, tool: string, input: Input, change: PullRequestChange): Promise<JsonValue> {
  if (tool === "message.send") {
    await postTeams(gov, task.workspace_id, input["text"] as string);
    return { sent: true };
  }
  const { patchDigest, stateCommit } = change;
  if (patchDigest === undefined || stateCommit === undefined) throw new Error("a pull request call has no diff and state commit in its approval subject");
  return { ...(await openPullRequest(gov, attempt, task, { project: input["project"] as string, title: input["title"] as string, body: input["body"] as string }, { ...change, patchDigest, stateCommit })) };
}

/**
 * What Brain knows an effect tool of its own needs before it can succeed. A call that lacks it is refused with the reason and asks nobody;
 * the tool looks again when the approved call is made. `workspace.fix` is checked whole before it is asked (`planFix`).
 */
function prerequisites(gov: Gov, task: TaskRow, tool: string, input: Input): void {
  if (tool === "message.send") teamsAddress(gov, task.workspace_id);
  if (tool === "git.open-pr") pushable(gov, task, input["project"] as string);
}

const words = (e: unknown): string => {
  if (e instanceof ToolRefusal || e instanceof BrainError) return e.message;
  log("error", "tool.failed", errorFields(e));
  return "Brain could not carry out the call";
};
const inFlight = new Map<string, Promise<BrainToolResponse>>();

/** Runs a Brain-run tool for an attempt. Asking again with the same call id answers what the first call answered, or carries on once its approval is decided. */
export function runBrainTool(gov: Gov, attempt: AttemptRow, request: Omit<BrainToolRequest, "fence">): Promise<BrainToolResponse> {
  const { db } = gov;
  const task = taskOf(db, attempt.task_id);
  const manifest = manifestOf(gov, task.snapshot_digest);
  const tool = manifest.agents[attempt.agent]?.tools.includes(request.tool) ? manifest.tools[request.tool] : undefined;
  if (!tool || tool.runs !== "brain") throw new BrainError("FORBIDDEN", `The agent ${attempt.agent} has no tool ${request.tool} that Brain runs`);
  const rowId = callRowId(attempt, request.callId);
  // Before anything is answered or joined: the same call id with another tool or input gets nothing of the call that holds it.
  const same = (): void => assertSameCall(gov, rowId, request);
  tx(db, same);
  /** A callback wait is answered with the address that ends it. The record keeps none: it can be made again from the attempt. */
  const withAddress = (output: JsonValue): JsonValue => {
    const wait = output as { readonly [key: string]: JsonValue };
    return wait["status"] === "waiting" && wait["on"] === "callback" ? { ...wait, callbackUrl: wakeUrl(gov, attempt.id) } : output;
  };
  const answered = (outcome: ToolOutcome, output: JsonValue): BrainToolResponse => {
    const { error, unknown, replayed, refused } = (output ?? {}) as { error?: unknown; unknown?: unknown; replayed?: unknown; refused?: unknown };
    if (replayed !== undefined || refused !== undefined) return { state: "answered", outcome, output };
    if (outcome === "succeeded") return { state: "done", output: request.tool === WAIT_TOOL ? withAddress(output) : output };
    if (outcome === "failed" && unknown === true) return { state: "unknown", error: typeof error === "string" ? error : "Whether this call happened is not known" };
    return outcome === "failed" ? { state: "failed", error: typeof error === "string" ? error : "The call failed" } : { state: "rejected", reason: typeof error === "string" ? error : "The call did not happen" };
  };
  const finish = (outcome: "succeeded" | "failed", output: JsonValue): BrainToolResponse => {
    finishCall(gov, rowId, outcome, output);
    return answered(outcome, output);
  };

  const run = async (): Promise<BrainToolResponse> => {
    const input = request.input as Input;
    // A fix is checked, and stored as the diff the approver reads, before anyone is asked; that needs the folder, which only async code reads.
    let fix: FixPlan | undefined;
    const before = db.prepare("SELECT outcome, approval_id FROM tool_calls WHERE id=?").get(rowId) as { outcome: ToolOutcome | "pending"; approval_id: string | null } | undefined;
    if (request.tool === "workspace.fix" && before?.approval_id == null && (before === undefined || before.outcome === "pending" || before.outcome === "held")) {
      try {
        fix = await planFix(gov, attempt, task, rowId, tool.input_schema, request.input);
      } catch (e) {
        return tx(db, () => {
          same();
          openCall(gov, attempt, request.callId, { tool: request.tool, effect: tool.effect, input: request.input });
          return finish("failed", { error: words(e) });
        });
      }
    }
    const first = tx(db, (): BrainToolResponse | { change: PullRequestChange; approvalId?: string } => {
      // Looked at again: another request under this id may have been recorded while the fix was planned.
      same();
      const known = callOf(db, rowId);
      // A call the Governor already carried out is answered as it was; a runner that reported the call as held has not been answered yet.
      if (known && known.outcome !== "pending" && known.outcome !== "held") return answered(known.outcome, JSON.parse(known.output_json ?? "null") as JsonValue);
      // Recorded as being carried out, and not by this Governor any more: it was cut off, and it is never made again unasked.
      if (known && isExecuting(known) && !running.has(db, rowId)) {
        markUnknown(gov, rowId, "Brain stopped while it carried it out.");
        return { state: "unknown", error: "Whether this call happened is not known: Brain stopped while it carried it out." };
      }
      // Asked before: the approval stands for the input and the state it was asked with.
      const asked = known !== undefined && known.approval_id !== null;
      try {
        const problem = asked ? undefined : schemaProblem(tool.input_schema, request.input);
        if (problem) throw new ToolRefusal(`The input of ${request.tool} is not valid: ${problem}`);
        const change = !asked && request.tool === "git.open-pr" ? pullRequestChange(gov, attempt, task, input["project"] as string, request.baseCommits, request.stateCommits) : fix ?? {};
        const decision = authorizeCall(gov, attempt, { callId: request.callId, tool: request.tool, effect: tool.effect, input: request.input, ...change }, () => prerequisites(gov, task, request.tool, input));
        if (decision.answered) return { state: "answered", ...decision.answered };
        if (decision.state === "pending") {
          const approvalId = decision.approvalId as string;
          // A proposal asked for the first time is tried on past work while it waits for its approval.
          if (!asked && fix) startProposal(gov, { kind: "agent", id: attempt.agent, attemptId: attempt.id }, task, approvalId, (request.input as { message: string }).message.trim().slice(0, 160), fix.proposal);
          return { state: "pending", approvalId, ...(request.tool === "workspace.fix" && isTrying(gov, approvalId) ? { evaluating: true as const } : {}) };
        }
        if (decision.state !== "approved") return { state: "rejected", reason: decision.reason ?? "The call was not approved", ...(isSetUp(db, task) && mayRevise(db, task.id, decision.reason ?? null) ? { revise: true as const } : {}) };
        // What is opened is what was approved: the state and the commit of the subject, whoever asks again and whenever.
        if (request.tool === "git.open-pr" || request.tool === "message.send" || request.tool === "workspace.fix") {
          // Said before it is carried out: should Brain stop now, the record knows the call may have happened.
          db.prepare("UPDATE tool_calls SET output_json=? WHERE id=? AND outcome IN ('pending','held')").run(JSON.stringify({ executing: gov.clock.nowMs() }), rowId);
          running.add(db, rowId);
          return { change: { patchDigest: decision.subject?.patchDigest, stateCommit: decision.subject?.stateCommit, baseCommit: decision.subject?.baseCommit }, ...(decision.approvalId ? { approvalId: decision.approvalId } : {}) };
        }
        // In a transaction of its own inside this one: a tool that fails half-way leaves nothing behind.
        return finish("succeeded", tx(db, () => runNow(gov, attempt, task, request.tool, input)));
      } catch (e) {
        openCall(gov, attempt, request.callId, { tool: request.tool, effect: tool.effect, input: request.input });
        return finish("failed", { error: words(e) });
      }
    });
    if (!("change" in first)) return first;
    /** Records the end of a call Brain carried out. The attempt may have ended meanwhile: its task then goes on from here. */
    const ended = (work: () => BrainToolResponse): BrainToolResponse => tx(db, () => {
      running.delete(db, rowId);
      const response = work();
      if (!db.prepare("SELECT 1 FROM attempts WHERE id=? AND state IN ('offered','running')").get(attempt.id)) continueAfter(gov, task.id);
      return response;
    });
    let committed: Committed | undefined;
    try {
      if (request.tool === "workspace.fix") {
        committed = await commitFix(gov, task, request.input, first.change.baseCommit);
        const applied = committed;
        return ended(() => finish("succeeded", applyFix(gov, attempt, task, applied, first.approvalId as string)));
      }
      const output = await runOutside(gov, attempt, task, request.tool, input, first.change);
      return ended(() => finish("succeeded", output));
    } catch (e) {
      return ended(() => {
        // The agent that runs next reads the files as they are now, and is told to propose its fix again from them.
        if (e instanceof WorkspaceChanged) db.prepare("UPDATE tasks SET snapshot_digest=? WHERE id=?").run(getWorkspace(db, task.workspace_id).snapshotDigest, task.id);
        // A fix whose commit is made is not undone by a failure to record it: whether it holds is looked up.
        const uncertain = e instanceof UnknownOutcome || committed !== undefined;
        return finish("failed", uncertain ? { unknown: true, error: `Whether this call happened is not known: ${words(e)}` } : { error: words(e) });
      });
    } finally {
      running.delete(db, rowId);
    }
  };
  // The same call asked twice at once is carried out once.
  const key = `${rowId}\n${request.tool}\n${domainDigest("brain:tool-input:v1", request.input)}`;
  const shared = inFlight.get(key) ?? run().finally(() => inFlight.delete(key));
  inFlight.set(key, shared);
  return shared;
}
