import type { Governor } from "../app";
import { append } from "../events";
import { verifyLog } from "../health/health";
import { retryNow } from "../integrations/outbox";
import { referencedSecrets } from "../workspace/load";
import { activeManifest } from "../workspace/store";
import { deleteSecret, hasSecret, listSecrets, setSecret } from "./secrets";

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
    const { secrets, next, total } = listSecrets(ctx.db, input.workspaceId, input);
    // What the files refer to and the workspace lacks comes with the first page; the names are those of files, so there are few.
    return { secrets, next, total, missing: input.cursor === undefined ? referencedSecrets(activeManifest(ctx.gov, input.workspaceId)).filter((name) => !hasSecret(ctx.gov, input.workspaceId, name)) : [] };
  });
  // The whole log, from its first event, read beside the Governor: it takes as long as the log is long and holds nothing else up.
  registry.query("audit.verify", (ctx) => verifyLog(ctx.gov, true));
}
