import { plainPaths } from "@brain/contracts/came";
import { OPTIMIZE_PLAY, OPTIMIZER_AGENT } from "@brain/contracts/strategy";
import { tKey, tn } from "../i18n";
import { isolate } from "./format";

/**
 * Sentences the Governor sends as fixed strings, in the interface's language. An answer that matches one is shown through `said.<id>`;
 * anything else (a pack's own message, an engine's) is shown as it came.
 */
const SAID: readonly (readonly [string, RegExp])[] = [
  ["signin", /^Sign in first\.?$/u],
  ["login", /^The email or the password is wrong\.?$/u],
  ["workspace404", /^Workspace not found\.?$/u],
  ["task404", /^Task not found\.?$/u],
  ["attempt404", /^Attempt not found\.?$/u],
  ["approval404", /^Approval not found\.?$/u],
  ["proposal404", /^Proposal not found\.?$/u],
  ["runner404", /^Runner not found\.?$/u],
  ["file404", /^No such file\.?$/u],
  ["address404", /^There is nothing at this address\.?$/u],
  ["play404", /^The workspace has no Play (?<play>.+)\.?$/u],
  ["path404", /^The workspace has no file (?<path>.+)\.?$/u],
  ["teamsSecret", /^The secret (?<name>\S+) that holds the Teams webhook is not set$/u],
  ["teamsNone", /^This workspace has no Teams channel: brain\.toml has no \[teams\] webhook$/u],
  ["teamsAddress", /^The secret (?<name>\S+) does not hold the address of a Teams webhook$/u],
  ["teamsSilent", /^Teams did not answer, so whether the message was posted is not known$/u],
  ["teamsUnsure", /^Teams answered (?<status>\d+), so whether the message was posted is not known$/u],
  ["teamsRefused", /^Teams answered (?<status>\d+); the message was not posted$/u],
  ["prCredential", /^The project (?<project>\S+) has no credential set, so its branch cannot be pushed$/u],
  ["prStore", /^This Governor has no git store \(BRAIN_STORE_URL\), so the state of the change cannot be read$/u],
  ["noStore", /the Governor has no git store \(BRAIN_STORE_URL\), so an attempt on a project cannot hand its work on/u],
  ["handOwn", /^(?<agent>\S+) is one of Brain's own agents: .+$/u],
  ["heldAside", /^A direction an API token gave was set aside: the goal ended before a person allowed it\.$/u],
  ["staleChange", /^The change is not the one you were shown: read the goal again$/u],
  ["planMoved", /^"(?<title>.+)" goes to (?<taker>\S+) instead of (?<agent>\S+): it has (?<tools>.+)$/u],
  ["secret404", /^The secret (?<name>.+) is not set\.?$/u],
  ["member404", /^This person is not a member of the workspace\.?$/u],
  ["subtask404", /^(?<id>.+) is not a sub-task of this task\.?$/u],
  ["setupDone", /^This Brain is already set up\.?$/u],
  ["setupBusy", /^Setup is already in progress\.?$/u],
  ["lastAdmin", /^A workspace keeps at least one admin\.?$/u],
  ["invalidLink", /^This link is not valid, or it has expired or been used\.?$/u],
  ["tooManyAttempts", /^Too many attempts: wait a minute and try again\.?$/u],
  ["hasAccount", /^This address already has an account\.?$/u],
  ["lastInstanceAdmin", /^Brain keeps at least one active instance admin\.?$/u],
  ["deactivateSelf", /^Ask another admin to deactivate you\.?$/u],
  ["wrongPassword", /^The current password is wrong\.?$/u],
  ["groupTaken", /^A group has this name already\.?$/u],
  ["noGroup", /^There is no such group\.?$/u],
  ["noPerson", /^There is no such person\.?$/u],
  ["noInvitation", /^There is no pending invitation like this\.?$/u],
  ["fromProfile", /^This is done from the Profile page\.?$/u],
  ["needsRole", /^This needs the (?<role>.+) role in the workspace\.?$/u],
  ["needsAdmin", /^This needs an administrator of this Brain\.?$/u],
  ["trustDomain", /^Only a platform administrator can set, change or remove a workspace's trust domain \(runner_domain in brain\.toml\)\.?$/u],
  ["setupToken", /^The setup token is wrong\.?$/u],
  ["askAdmin", /^Ask an admin of a workspace to add you\.?$/u],
  ["enrol", /^The enrolment token is wrong, used or expired\.?$/u],
  ["staleCall", /^The call is not the one you were shown; read the approval again\.?$/u],
  ["setupNothing", /^No change of the workspace's files was made\. Read the answer, then accept it or say what you want instead\.?$/u],
  ["noAgent", /^There is no agent (?<agent>.+)\.?$/u],
  ["inputsPlay", /^The inputs of (?<play>\S+) are not valid: (?<problem>.+)\.?$/u],
  ["inputTool", /^The input of (?<tool>\S+) is not valid: (?<problem>.+)\.?$/u],
  ["noAccount", /^(?<email>\S+) has no account yet: give a name and a first password\.?$/u],
  ["circle", /^Sub-tasks cannot wait for each other in a circle\.?$/u],
  ["address", /^Give the workspace an address\.?$/u],
  ["tooLarge", /^The request is too large\.?$/u],
  ["badRequest", /^The request is not valid\.?$/u],
  ["fileCannot", /^The files cannot be written\.?$/u],
  ["fileLarge", /^The file is too large to keep\.?$/u],
  ["changeNames", /^The change names files that cannot be written or removed\.?$/u],
  ["taskAlready", /^This task is already (?<state>.+)\.?$/u],
  ["proposalAlready", /^This proposal is already (?<state>.+)\.?$/u],
  ["approvalAlready", /^This approval is already (?<state>.+)\.?$/u],
  ["slugTaken", /^A workspace already has the address (?<slug>.+)\.?$/u],
  ["noPlanner", /^This workspace has no planner agent: start a Play, or add the base pack\.?$/u],
  ["noQuestion", /^This task has no question waiting for an answer\.?$/u],
  ["noPlanWaiting", /^This task has no plan waiting to be confirmed\.?$/u],
  ["expired", /^This approval expired; the call did not happen\.?$/u],
  ["proposalTrying", /^This change is still being tried on past work: wait for the result, or reject it\.?$/u],
  ["proposalWorse", /^This change did worse than before: say why you approve it anyway\.?$/u],
  ["tried.improved", /^The change did better on past work\.?$/u],
  ["tried.unchanged", /^Nothing did worse with the change\.?$/u],
  ["tried.regressed", /^The change did worse than before\.?$/u],
  ["tried.unverified", /^Nothing of the change could be tried\.?$/u],
  ["archived", /^The workspace is archived\.?$/u],
  ["shownOnce", /^The answer to this command was shown once; send it again with a new key\.?$/u],
  ["idempotency", /^This idempotency key was used for a different command\.?$/u],
  ["subtaskChange", /^Sub-tasks can be changed on a task that groups them and has not ended\.?$/u],
  ["retryOnly", /^Only a task that failed or was stopped, or whose sub-task did, can be tried again\.?$/u],
  ["retryForgotten", /^This goal cannot be tried again: its saved changes to the projects were forgotten, as the workspace's retention says\. Start it again as a new goal$/u],
  ["acknowledge", /^Acknowledge the offer first\.?$/u],
  ["modelKey", /^The model server refused the key\.?$/u],
  ["modelDown", /^The model server did not answer\.?$/u],
  ["modelStatus", /^The model server answered (?<status>\d+)\.?$/u],
  ["auditUnverified", /^The audit log does not verify\.?$/u],
  ["auditNotRun", /^The audit log could not be verified: .*/u],
  ["stopped", /^The task was stopped\.?$/u],
  ["noCandidate", /^No candidate produced a result\.?$/u],
  ["attemptFailed", /^The attempt failed\.?$/u],
  ["planMade", /^The plan could not be made: (?<why>.+)\.?$/u],
  ["planUsed", /^The plan could not be used: (?<why>.+)\.?$/u],
  ["audit.sequence-gap", /^event (?<seq>\d+) \(.*\) is where position \d+ was expected: .*/u],
  ["audit.broken-link", /^event (?<seq>\d+) \(.*\) does not continue the event before it: .*/u],
  ["audit.payload-edited", /^event (?<seq>\d+) \(.*\) (?:has a payload that is not valid JSON|was edited: its payload no longer matches .*)/u],
  ["audit.event-edited", /^event (?<seq>\d+) \(.*\) was edited: what it records no longer matches .*/u],
  ["audit.key-mismatch", /^key \S+ (?:is not the key its id was derived from|differs from the key the audit log recorded under that id)/u],
  ["audit.checkpoint-unknown-key", /^.* was signed by key \S+, which is not an audit key of this Governor/u],
  ["audit.checkpoint-unsigned", /^.* does not carry a valid signature from key \S+/u],
  ["audit.tail-truncated", /^.* covers events beyond the last one present \(\d+\): the end of the log was cut/u],
  ["audit.checkpoint-mismatch", /^.* signed a different history than the log now holds at that position: .*/u],
  ["audit.receipt", /^event (?<seq>\d+) .*(?:receipt|runner).*/u],
  ["problemNoBrain", /^the workspace has no brain\.toml$/u],
  ["problemToml", /^not valid TOML(?<at>[^:]*): (?<why>.+)$/u],
  ["problemNoTool", /^tool "(?<name>[^"]+)" has no tool\.toml$/u],
  ["problemNoAgentToml", /^agent "(?<name>[^"]+)" has no agent\.toml$/u],
  ["problemNoPrompt", /^agent "(?<name>[^"]+)" has no prompt\.md$/u],
  ["problemPromptEmpty", /^the prompt is empty$/u],
  ["problemToolMissing", /^tool "(?<name>[^"]+)" does not exist$/u],
  ["problemModelMissing", /^model "(?<name>[^"]+)" is not a \[\[model\]\] of brain\.toml$/u],
  ["problemNoScript", /^the tool needs a run\.sh beside it \(or runs = "brain", or host_command\)$/u],
  ["problemScriptBrain", /^a tool Brain runs has no run\.sh$/u],
  ["problemScriptHost", /^a host command tool has no run\.sh$/u],
  ["problemTwoModels", /^two models are named "(?<name>[^"]+)"$/u],
  ["problemTwoProjects", /^two projects are named "(?<name>[^"]+)"$/u],
  ["problemApprovalTool", /^approvals names tool "(?<name>[^"]+)", which does not exist$/u],
  ["problemMemoryFrontmatter", /^a memory entry starts with frontmatter that says its kind \(a line ---, then type: <kind>, then a line ---\): (?<why>.+)$/u],
  ["problemMemoryLongTitle", /^a memory entry's title is at most 200 characters$/u],
  ["problemMemoryTitle", /^the translation of a memory entry starts with its title, written as a line `# Title`$/u],
  ["problemMemoryTranslation", /^translates the memory entry (?<name>\S+), which does not exist$/u],
  ["deliveryStatus", /^it answered (?<status>\d+)$/u],
  ["deliverySilent", /^it did not answer$/u],
  ["deliverySecret", /^the secret (?<name>\S+) is not set$/u],
  ["teamsStatus", /^Teams answered (?<status>\d+); the message was not posted$/u],
  ["workspaceInvalid", /^The workspace would not be valid, so nothing was changed$/u],
  ["auditUnverifiedDetail", /^The audit log does not verify$/u],
  ["memory", /^the sandbox ran out of memory: it had (?<mb>\d+) MB$/u],
  ["idle", /^Archived: nothing happened for (?<days>\d+) days?\. Retry to continue$/u],
  ["noChangeWaiting", /^This is the goal's first plan, with no change to set aside: change it, or stop the goal\.?$/u],
  ["nothingWaits", /^Nothing of this task waits for something outside Brain\.?$/u],
  ["needsPersonFirst", /^This goal waits for a person: a direction from an API token needs one to allow it, so give it once they have answered$/u],
  ["goalEnded", /^The goal has ended: try it again first$/u],
  ["handLacks", /^"(?<title>.+)" cannot go to (?<agent>\S+): it lacks (?<needs>.+), which the task needs: .+$/u],
  ["handNot", /^"(?<title>.+)" cannot be handed over: .+$/u],
  ["handAlready", /^"(?<title>.+)" is (?<agent>\S+)'s already$/u],
  ["handed", /^(?<by>.+) handed "(?<title>.+)" from (?<from>\S+) to (?<to>\S+)\. \S+ goes on from the work \S+ left\.$/u],
  ["setAside", /^(?<by>.+) set the proposed change aside: the plan stays as it was\.$/u],
  ["planStays", /^The plan stays as it is: (?<why>.+)\.$/su],
  ["planNoChange", /^The plan stays as it is\. (?<why>.+)\.$/su],
  ["dropped", /^Dropped "(?<title>.+)": (?<why>.+)\.$/su],
  ["planUnusable", /^The planner's change could not be used: (?<why>.+)$/su],
  ["planSilent", /^The planner did not answer: (?<why>.+)$/su],
  ["closed", /^Closed for good after it was archived$/u],
  ["evalAsked", /^A replay asks no person, and this one would have: (?<what>.+)$/su],
  ["evalAdmin", /^Only an admin can start an evaluation$/u],
  ["evalOnly", /^This task is part of an evaluation: run the evaluation again instead\. It can only be stopped$/u],
  ["evalEnded", /^A case is drawn from a task that has ended$/u],
  ["evalOfReplay", /^This task replays a case already: open the case itself$/u],
  ["evalNothing", /^There is nothing to evaluate$/u],
  ["evalNothingPack", /^(?<pack>\S+) has no script tool and no evaluation case: there is nothing to test$/u],
  ["evalNoCase", /^There is no evaluation case (?<name>\S+)$/u],
  ["releaseFirst", /^Release (?<names>.+) first: a release of (?<pack>\S+) names the release of each pack it requires, so .+$/u],
  ["releaseFailed", /^The latest test of (?<pack>\S+) as it is now failed, so nothing was released\. .+$/u],
  ["releaseUntested", /^(?<pack>\S+) has evaluation cases and was not tested as it is now, so nothing was released\. .+$/u],
  ["noReplayCall", /^This is a replay: there is no recording of (?<tool>\S+) for this call, and nothing is run for real\.$/u],
];

/** The names Brain gives the goals of an evaluation, in the interface's words; the case's or the pack's own name stands in them. */
const EVALUATION_NAMES: readonly (readonly [string, RegExp])[] = [
  ["eval.name.pack", /^Test of the pack (?<pack>\S+)$/u], ["eval.name.proposal", /^Evaluation of a proposal: (?<title>.+)$/u], ["eval.name.cases", /^Evaluation: (?<n>\d+) cases$/u], ["eval.name.run", /^Evaluation: (?<title>.+)$/u], ["eval.name.replay", /^Replay: (?<title>.+)$/u],
];
/** The names of the goals Brain starts to look into a failed task or to learn from a goal, and of its own Play that looks for improvements. */
const MADE_NAMES: readonly (readonly [string, RegExp])[] = [["heal.name", /^Heal: (?<title>.+)$/u], ["learn.name", /^Learn: (?<title>.+)$/u], ["revert.name", /^Revert: (?<title>.+)$/u], ["optimize.name", /^Optimize$/u]];
type Named = { readonly title: string; readonly evaluation?: "run" | "case" | true | undefined; readonly made?: true | undefined; readonly heals?: unknown; readonly learns?: unknown; readonly play?: string | null | undefined };
/** A goal's name for people: one Brain gave it is said in the page's language, any other as it was written. */
export function goalName(task: Named): string {
  const names = task.evaluation ? EVALUATION_NAMES : task.made || task.heals || task.learns || task.play === OPTIMIZE_PLAY ? MADE_NAMES : [];
  for (const [key, pattern] of names) {
    const found = pattern.exec(task.title);
    if (found) return tKey(key, task.title, Object.fromEntries(Object.entries(found.groups ?? {}).map(([name, value]) => [name, isolate(value)])));
  }
  return plainPaths(task.title);
}

/** The same of an entry of a list that names the goal beside the task. One of Brain's Optimize says so by its one step and agent. */
export const goalNameOf = (item: { readonly goalTitle: string; readonly evaluation?: true | undefined; readonly made?: true | undefined; readonly stepId?: string | null | undefined; readonly agent?: string | null | undefined }): string =>
  goalName({ title: item.goalTitle, evaluation: item.evaluation, made: item.made, play: item.stepId === OPTIMIZE_PLAY && item.agent === OPTIMIZER_AGENT ? OPTIMIZE_PLAY : undefined });

/** The sentences of a change of a plan, whose parts are another sentence of the Governor or words that keep their own direction. */
const OF_CHANGE = new Set(["planStays", "planNoChange", "planUnusable", "planSilent", "dropped", "handed", "planMoved"]);
const part = (value: string): string => isolate(said(value));

/** A state word inside a sentence, translated: a task state, or an approval or proposal state. */
const word = (value: string): string => tKey(`state.${value}`, tKey(`said.word.${value}`, value));

/** The lines of the note a change of a plan leaves, each said in the interface's words: its start names what the line lists. */
const CHANGE: readonly (readonly [string, RegExp])[] = [
  ["change.made", /^The plan was changed\.(?<what>.*)$/u], ["change.kept", /^Kept: (?<what>.+)\.$/u], ["change.again", /^Done again: (?<what>.+)\.$/u], ["change.dropped", /^Dropped: (?<what>.+)\.$/u],
  ["change.added", /^Added: (?<what>.+)\.$/u], ["change.effects", /^Done already and not undone: (?<what>.+)\.$/u],
];
function changeNote(message: string): string | undefined {
  if (!message.startsWith("The plan was changed.")) return undefined;
  return message.split("\n").map((line) => {
    const found = CHANGE.map(([id, pattern]) => [id, pattern.exec(line)] as const).find(([, match]) => match);
    return found ? tKey(`said.${found[0]}`, line, { what: isolate((found[1]?.groups?.["what"] ?? "").trim()) }).trim() : line;
  }).join("\n");
}

/** The note a planner leaves with its plan: its summary as written, and each agent Brain changed said in the interface's words. */
function planNote(message: string): string | undefined {
  if (!message.startsWith("Plan: ")) return undefined;
  const [summary = "", moved] = message.slice("Plan: ".length).split(" Agents changed to fit what they can do: ");
  const moves = moved?.replace(/\.$/u, "").split("; ").map(said).join(" ");
  return [tKey("said.plan", message, { summary: isolate(summary) }), ...(moves ? [`${tKey("goal.plan.moved", "")} ${moves}`] : [])].join("\n");
}

/** The interface's own sentence for the Governor's words; undefined when it has none. */
export function knownSentence(message: string): string | undefined {
  const change = changeNote(message) ?? planNote(message);
  if (change !== undefined) return change;
  for (const [id, pattern] of SAID) {
    const found = pattern.exec(message.trim());
    if (!found) continue;
    if (id === "idle") return tn("said.idle", Number(found.groups?.["days"]));
    if (id === "problemToml") return tKey("said.problemToml", message, { at: /\d+/u.exec(found.groups?.["at"] ?? "")?.[0] ? tKey("said.problemToml.at", found.groups?.["at"] ?? "", { line: /\d+/u.exec(found.groups?.["at"] ?? "")?.[0] ?? "" }) : "", why: found.groups?.["why"] ?? "" });
    const params = Object.fromEntries(Object.entries(found.groups ?? {}).map(([name, value]) => [name, name === "state" ? word(value) : OF_CHANGE.has(id) ? part(value) : value]));
    return tKey(`said.${id}`, message, params);
  }
  return undefined;
}

export const said = (message: string): string => knownSentence(message) ?? message;

/** The graph's and the Health screen's own phrase for a place the audit chain broke. */
export const auditBreak = (kind: string, seq: number | null, detail: string): string => tKey(`said.audit.${kind}`, detail, { seq: seq ?? 0 });
