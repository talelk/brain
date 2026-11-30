import type { Governor } from "../app";
import { append } from "../events";
import { verifyLog } from "../health/health";
import { retryNow } from "../integrations/outbox";
import { referencedSecrets } from "../workspace/load";
import { activeManifest } from "../workspace/store";
import { deleteSecret, listSecrets, setSecret } from "./secrets";

export function registerTrust({ gov: { registry } }: Governor): void {
  registry.command("secret.set", (ctx, input) => {
    setSecret(ctx.gov, ctx.db, { workspaceId: input.workspaceId, name: input.name, value: input.value, by: ctx.actor.id });
    append(ctx.db, { type: "secret.set", workspaceId: input.workspaceId, subject: `secret:${input.name}`, payload: { name: input.name }, actor: ctx.actor });
    retryNow(ctx.gov, input.workspaceId);
    return {};
  });
  registry.command("secret.delete", (ctx, input) => {
    if (deleteSecret(ctx.db, input.workspaceId, input.name)) append(ctx.db, { type: "secret.deleted", workspaceId: input.workspaceId, subject: `secret:${input.name}`, payload: { name: input.name }, actor: ctx.actor });
    return {};
  });
  registry.query("secrets.list", (ctx, input) => {
    const secrets = listSecrets(ctx.db, input.workspaceId);
    const set = new Set(secrets.map((secret) => secret.name));
    return { secrets, missing: referencedSecrets(activeManifest(ctx.gov, input.workspaceId)).filter((name) => !set.has(name)) };
  });
  // The whole log, from its first event, read beside the Governor: it takes as long as the log is long and holds nothing else up.
  registry.query("audit.verify", (ctx) => verifyLog(ctx.gov, true));
}
