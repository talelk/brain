import { secretName, type DailyDigest, type TaskNeed } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { mayHaveHappened, ToolRefusal, UnknownOutcome } from "../tools/schema";
import { readSecret } from "../trust/secrets";
import { activeManifest } from "../workspace/store";

/** Teams (docs/architecture.md section 9): the cards the outbox sends when a task needs a person or a goal ends (outbox.ts), and the `message.send` tool. */

/** The address of the workspace's Teams webhook, read now. Refuses, in plain words, when there is none to post to. */
export function teamsAddress(gov: Gov, workspaceId: string): string {
  const teams = activeManifest(gov, workspaceId).teams;
  if (!teams) throw new ToolRefusal("This workspace has no Teams channel: brain.toml has no [teams] webhook");
  const url = readSecret(gov, workspaceId, secretName(teams.webhook));
  if (url === undefined) throw new ToolRefusal(`The secret ${secretName(teams.webhook)} that holds the Teams webhook is not set`);
  if (!/^https?:\/\//iu.test(url)) throw new ToolRefusal(`The secret ${secretName(teams.webhook)} does not hold the address of a Teams webhook`);
  return url;
}

/** Posts one card to the workspace's Teams webhook. Refuses, in plain words, when the workspace has none. */
export async function postTeams(gov: Gov, workspaceId: string, text: string, link?: string): Promise<void> {
  const url = teamsAddress(gov, workspaceId);
  const card = {
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text, wrap: true }],
      ...(link ? { actions: [{ type: "Action.OpenUrl", title: "Open in Brain", url: link }] } : {}),
    } }],
  };
  // The address is a secret: neither a failure of the request nor an answer is said in its words.
  const response = await gov.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(card), redirect: "error", signal: AbortSignal.timeout(10_000) })
    .catch(() => { throw new UnknownOutcome("Teams did not answer, so whether the message was posted is not known"); });
  if (mayHaveHappened(response.status)) throw new UnknownOutcome(`Teams answered ${response.status}, so whether the message was posted is not known`);
  if (!response.ok) throw new ToolRefusal(`Teams answered ${response.status}; the message was not posted`);
}

const NEEDS: Record<Exclude<TaskNeed["kind"], "checkpoint">, string> = {
  "confirm-plan": "has a plan to confirm", approval: "has a call waiting for approval", answer: "has a question for you", check: "has a result to check", "sign-off": "is waiting for your sign-off",
  judge: "has candidates to choose from", "failed-subtask": "has a sub-task that failed", reconcile: "needs to know whether a call happened",
};
const CHECKPOINTS: Record<Extract<TaskNeed, { kind: "checkpoint" }>["reason"], string> = {
  scheduled: "reached its checkpoint: continue, change the goal or stop it", budget: "used up a limit of its goal or its storage: raise it, or stop the goal", stalled: "does not seem to move on: continue, change the goal or stop it",
};
const said = (need: TaskNeed): string => (need.kind === "checkpoint" ? CHECKPOINTS[need.reason] : need.kind === "confirm-plan" && need.replan ? "has a change of its plan to confirm" : NEEDS[need.kind]);

/** Sends the card of one event once; the reason when Teams did not take it. The channel's address is a secret, so no reason holds it. */
export async function sendCard(gov: Gov, workspaceId: string, event: { readonly type: string; readonly title: string; readonly need?: TaskNeed; readonly inPart?: true; readonly progress?: string; readonly url: string }): Promise<string | null> {
  const ended = event.type !== "task.done" ? "failed." : event.inPart ? "is done in part: a call with an effect did not go through, or may not have." : "is done.";
  const happened = event.type === "task.needs_you" ? `"${event.title}" ${event.need ? said(event.need) : "needs you"}.` : `"${event.title}" ${ended}`;
  const text = event.progress ? `${happened}\n\n${event.progress}` : happened;
  try {
    await postTeams(gov, workspaceId, text, event.url);
    return null;
  } catch (e) {
    return e instanceof ToolRefusal ? e.message : "it did not answer";
  }
}

/** The words of a daily digest, as its Teams card says them. */
function digestWords(digest: DailyDigest): string {
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const parts = [
    `${plural(digest.finished, "goal", "goals")} finished`, `${digest.failed} failed`,
    ...(digest.learned > 0 ? [`Brain learned ${plural(digest.learned, "thing", "things")} by itself`] : []),
    `cost $${(digest.microUsd / 1_000_000).toFixed(2)}`,
  ];
  return `Yesterday (${digest.day}): ${parts.join(", ")}. ${digest.waiting === 0 ? "Nothing waits for a person." : `${plural(digest.waiting, "decision waits", "decisions wait")} for a person.`}`;
}

/** Sends the daily digest of a workspace once; the reason when Teams did not take it. */
export async function sendDigest(gov: Gov, workspaceId: string, digest: DailyDigest, url: string): Promise<string | null> {
  try {
    await postTeams(gov, workspaceId, digestWords(digest), url);
    return null;
  } catch (e) {
    return e instanceof ToolRefusal ? e.message : "it did not answer";
  }
}
