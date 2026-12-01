import { hmacSha256Hex, secretName, type GoalProgress } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { readSecret } from "../trust/secrets";

/**
 * The workspace's webhook (docs/model.md, "Systems that follow work"): what Teams is told, as a CloudEvent another system reads, signed
 * with the webhook's secret over the exact bytes sent. When it is sent, and sent again, is the outbox's to decide (outbox.ts).
 */
export interface Happened {
  /** The position of the event in the audit log: the same event is the same id, however often it is sent. */
  readonly id: number;
  readonly type: string;
  readonly atMs: number;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly taskId: string;
  /** `inPart`: a done goal with a call that did not go through, or that may not have ("Done in part"). */
  readonly data: { readonly title: string; readonly goal: boolean; readonly need?: string; readonly inPart?: true; readonly progress?: GoalProgress; readonly url: string };
}

/** Sends one event once; the reason when the receiver did not take it. */
export async function sendEvent(gov: Gov, to: { readonly url: string; readonly secret: string }, happened: Happened): Promise<string | null> {
  const signing = readSecret(gov, happened.workspaceId, secretName(to.secret));
  if (signing === undefined) return `the secret ${secretName(to.secret)} is not set`;
  const body = JSON.stringify({
    specversion: "1.0", id: String(happened.id), source: `${gov.baseUrl}/w/${happened.workspaceSlug}`, type: `brain.${happened.type}`, subject: happened.taskId,
    time: new Date(happened.atMs).toISOString(), datacontenttype: "application/json", data: { workspaceId: happened.workspaceId, taskId: happened.taskId, ...happened.data },
  });
  const headers = { "content-type": "application/cloudevents+json", "user-agent": "Brain", "x-brain-signature-256": `sha256=${hmacSha256Hex(Buffer.from(signing, "utf8"), Buffer.from(body, "utf8"))}` };
  try {
    const answer = await gov.fetch(to.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000) });
    return answer.ok ? null : `it answered ${answer.status}`;
  } catch {
    return "it did not answer";
  }
}
