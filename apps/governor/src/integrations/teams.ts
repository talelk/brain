import { secretName, type TaskNeed } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { ToolRefusal } from "../tools/schema";
import { readSecret } from "../trust/secrets";
import { activeManifest } from "../workspace/store";

/** Teams (docs/architecture.md section 9): the cards the outbox sends when a task needs a person or a goal ends (outbox.ts), and the `message.send` tool. */

/** Posts one card to the workspace's Teams webhook. Refuses, in plain words, when the workspace has none. */
export async function postTeams(gov: Gov, workspaceId: string, text: string, link?: string): Promise<void> {
  const teams = activeManifest(gov, workspaceId).teams;
  if (!teams) throw new ToolRefusal("This workspace has no Teams channel: brain.toml has no [teams] webhook");
  const url = readSecret(gov, workspaceId, secretName(teams.webhook));
  if (url === undefined) throw new ToolRefusal(`The secret ${secretName(teams.webhook)} that holds the Teams webhook is not set`);
  const card = {
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text, wrap: true }],
      ...(link ? { actions: [{ type: "Action.OpenUrl", title: "Open in Brain", url: link }] } : {}),
    } }],
  };
  const response = await gov.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(card), redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new ToolRefusal(`Teams answered ${response.status}; the message was not posted`);
}

const NEEDS: Record<TaskNeed["kind"], string> = {
  "confirm-plan": "has a plan to confirm", approval: "has a call waiting for approval", answer: "has a question for you", check: "has a result to check", "sign-off": "is waiting for your sign-off",
  judge: "has candidates to choose from", "failed-subtask": "has a sub-task that failed", checkpoint: "reached its checkpoint: continue, change the goal or stop it",
};

/** Sends the card of one event once; the reason when Teams did not take it. The channel's address is a secret, so no reason holds it. */
export async function sendCard(gov: Gov, workspaceId: string, event: { readonly type: string; readonly title: string; readonly need?: TaskNeed["kind"]; readonly url: string }): Promise<string | null> {
  const text = event.type === "task.needs_you" ? `"${event.title}" ${event.need ? NEEDS[event.need] : "needs you"}.` : `"${event.title}" ${event.type === "task.done" ? "is done." : "failed."}`;
  try {
    await postTeams(gov, workspaceId, text, event.url);
    return null;
  } catch (e) {
    return e instanceof ToolRefusal ? e.message : "it did not answer";
  }
}
