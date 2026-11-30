import { modelsOf } from "../workspace/platform";
import { routesAmong } from "../attempts/offer";
import { updatesOf } from "../workspace/packs";
import { readiness } from "./readiness";
import { secretName, type Health } from "@brain/contracts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Governor } from "../app";
import { listRunners } from "../attempts/runners";
import type { Gov } from "../dispatch";
import { deliveryHealth } from "../integrations/outbox";
import { UNKNOWN_CALL } from "../tasks/reconcile";
import type { Db } from "../db";
import { verify } from "../trust/audit";
import { archivedGoals, isArchived } from "../trust/retention";
import { hasSecret, readSecret } from "../trust/secrets";
import { lastPush } from "../workspace/push";
import { activeManifest, invalidFolder } from "../workspace/store";
import { metricsResponse } from "./metrics";

/** What the Health screen shows (docs/architecture.md section 10): runners, whether each model answers, the state of the audit log, and the last backup. */
const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
/** The commit this build was made from, as the deploy or `pnpm brain start` names it; empty when nothing says. */
const commit = (): string => process.env["BRAIN_COMMIT"] ?? "";
const FRESH_FOR_MS = 60_000;
type ModelHealth = Pick<Health["models"][number], "name" | "reachable" | "detail">;
const probes = new WeakMap<Gov, Map<string, { at: number; answer: ModelHealth }>>();
const audits = new WeakMap<Gov, { at: number; problem: string | null }>();
const proofs = new WeakMap<Gov, Map<string, { at: number; bytes: number }>>();
const archives = new WeakMap<Gov, Map<string, { at: number; archived: Health["archived"] }>>();

/** The bytes the proofs of a workspace's goals hold, each stored thing once. */
const PROOF_BYTES = `SELECT COALESCE(SUM(a.bytes), 0) AS n FROM artifacts a WHERE a.digest IN (SELECT l.digest FROM tasks t JOIN artifact_links l ON l.task_id = t.id
  WHERE t.workspace_id=? AND t.parent_id IS NULL AND l.kind IN ('proof','proven'))`;
/** Read at most once a minute: the app asks for Health whenever something changes. */
function proofBytes(gov: Gov, workspaceId: string, now: number): number {
  const known = proofs.get(gov) ?? new Map<string, { at: number; bytes: number }>();
  proofs.set(gov, known);
  let found = known.get(workspaceId);
  if (!found || now - found.at >= FRESH_FOR_MS) known.set(workspaceId, (found = { at: now, bytes: (gov.db.prepare(PROOF_BYTES).get(workspaceId) as { n: number }).n }));
  return found.bytes;
}
/** The archived goals, read at most once a minute too, and again once one of them was taken up or closed, so a goal let go is no longer named. */
function archived(gov: Gov, workspaceId: string, now: number): Health["archived"] {
  const known = archives.get(gov) ?? new Map<string, { at: number; archived: Health["archived"] }>();
  archives.set(gov, known);
  let found = known.get(workspaceId);
  if (!found || now - found.at >= FRESH_FOR_MS || !found.archived.goals.every((goal) => isArchived(gov.db, goal.taskId))) known.set(workspaceId, (found = { at: now, archived: archivedGoals(gov.db, workspaceId) }));
  return found.archived;
}

/** The unknown calls of a workspace's tasks that have not ended: those of an ended task are only on its record. */
const unsettled = (db: Db, workspaceId: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM tool_calls
  WHERE task_id IN (SELECT id FROM tasks WHERE workspace_id=? AND state IN ('waiting','ready','running','needs_you')) AND ${UNKNOWN_CALL}`).get(workspaceId) as { n: number }).n;

/** Asks a model server for its list of models: any answer but a refusal of the key or a server error means it is reachable. */
async function probe(gov: Gov, workspaceId: string, model: ReturnType<typeof activeManifest>["models"][number]): Promise<ModelHealth> {
  const key = model.key ? readSecret(gov, workspaceId, secretName(model.key)) : undefined;
  if (model.key && key === undefined) return { name: model.name, reachable: false, detail: `The secret ${secretName(model.key)} is not set` };
  const base = model.url.replace(/\/+$/u, "");
  try {
    const response = model.provider === "anthropic"
      ? await gov.fetch(`${base.replace(/\/v1$/u, "")}/v1/models`, { headers: { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) }, signal: AbortSignal.timeout(4_000) })
      : await gov.fetch(`${base}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(4_000) });
    const refused = response.status === 401 || response.status === 403;
    return { name: model.name, reachable: !refused && response.status < 500, detail: refused ? "The model server refused the key" : response.status >= 500 ? `The model server answered ${response.status}` : "" };
  } catch {
    return { name: model.name, reachable: false, detail: "The model server did not answer" };
  }
}

/** How long Health waits for a model's answer; one that has not answered by then is said to be pending (its probe goes on and is kept). */
const MODEL_WAIT_MS = 1500;
/** A model's answer if it comes in time, else that it is not known yet. */
const inTime = (answer: Promise<ModelHealth>, name: string, wait: number): Promise<ModelHealth & { pending?: true }> =>
  Promise.race([answer, new Promise<ModelHealth & { pending: true }>((done) => setTimeout(() => done({ name, reachable: false, detail: "", pending: true }), wait).unref())]);

/** Whether a model answers, asked at most once a minute. */
export function modelHealth(gov: Gov, workspaceId: string, model: ReturnType<typeof activeManifest>["models"][number], now: number): Promise<ModelHealth> {
  const known = probes.get(gov) ?? new Map<string, { at: number; answer: ModelHealth }>();
  probes.set(gov, known);
  const id = `${workspaceId}\n${model.name}\n${model.url}`;
  const recent = known.get(id);
  if (recent && now - recent.at < FRESH_FOR_MS) return Promise.resolve(recent.answer);
  return probe(gov, workspaceId, model).then((answer) => { known.set(id, { at: now, answer }); return answer; });
}

/** The first problem the audit log's verification found, or null; verifying reads the whole log, so one verification serves a minute of readers. */
export function auditProblem(gov: Gov, now: number): string | null {
  let audit = audits.get(gov);
  if (!audit || now - audit.at >= FRESH_FOR_MS) {
    const result = verify(gov.db);
    audits.set(gov, (audit = { at: now, problem: result.ok ? null : (result.break?.detail ?? "The audit log does not verify") }));
  }
  return audit.problem;
}

export function registerHealth({ gov, app }: Governor): void {
  // The container's health check: the process answers and its database reads.
  app.get("/health/ready", (c) => {
    gov.db.prepare("SELECT 1").get();
    return c.json({ ready: true });
  });

  // For a scraper beside the Governor; not a command, not a person's route.
  app.get("/metrics", (c) => metricsResponse(gov, c, { version: VERSION, commit: commit() }));

  gov.registry.query("health", async (ctx, input) => {
    const now = ctx.now();
    const manifest = activeManifest(gov, input.workspaceId);
    const own = modelsOf(gov, input.workspaceId, manifest);
    const inherited = own.from ? { inherited: { workspace: ctx.user?.instanceAdmin ? own.from.slug : "" } } : {};
    const holder = own.from?.id ?? input.workspaceId;
    const models = await Promise.all(own.models.map(async (model) => ({ ...(await inTime(modelHealth(gov, holder, model, now), model.name, MODEL_WAIT_MS)), model: model.model, ...inherited, priced: model.input_usd_per_mtok !== undefined || model.output_usd_per_mtok !== undefined })));
    const marker = join(gov.dataDir, "backup.marker");
    const runners = listRunners(gov);
    const backupAt = existsSync(marker) ? Math.round(statSync(marker).mtimeMs) : null;
    const problem = auditProblem(gov, now);
    const push = manifest.git ? lastPush(gov, input.workspaceId) : undefined;
    return {
      version: commit() ? `${VERSION}+${commit().slice(0, 12)}` : VERSION, runners: runners.map((runner) => (ctx.user?.instanceAdmin ? runner : { ...runner, engines: [], capabilities: [] })), models,
      readiness: readiness({
        manifest, models, routes: (named) => routesAmong(own.models, named), runners, now, admin: ctx.role === "admin",
        modelKeysUnset: new Map(own.models.flatMap((model) => (model.key && !hasSecret(gov, holder, secretName(model.key)) ? [[model.name, secretName(model.key)] as const] : []))),
        hasSecret: (name) => hasSecret(gov, input.workspaceId, name),
        triggers: ctx.db.prepare("SELECT play, next_run_at_ms AS nextRunAtMs FROM triggers WHERE workspace_id=?").all(input.workspaceId) as Array<{ play: string; nextRunAtMs: number | null }>,
        backupAt, auditProblem: problem, invalid: invalidFolder(gov, input.workspaceId), updates: updatesOf(gov, manifest).length, push,
        unpriced: models.some((model) => !model.priced), store: gov.store !== undefined,
      }),
      audit: {
        events: (ctx.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events").get() as { n: number }).n,
        lastCheckpointAt: (ctx.db.prepare("SELECT MAX(created_at_ms) AS at FROM audit_checkpoints").get() as { at: number | null }).at, problem,
      },
      // The backup command leaves this file; its time is when the last backup finished.
      backup: { lastAt: backupAt },
      proofBytes: proofBytes(gov, input.workspaceId, now),
      archived: archived(gov, input.workspaceId, now),
      unknownCalls: unsettled(ctx.db, input.workspaceId),
      deliveries: deliveryHealth(gov, input.workspaceId),
      ...(push === undefined ? {} : { folderPush: push }),
    };
  });
}
