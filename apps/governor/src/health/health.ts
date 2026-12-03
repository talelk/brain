import { modelsAt } from "../attempts/cleared";
import { namedModel } from "../tasks/routing";
import { modelsOf } from "../workspace/platform";
import { routesAmong } from "../attempts/offer";
import { updatesOf } from "../workspace/packs";
import { readiness } from "./readiness";
import { dataOf, GOVERNOR_MEMORY_BUDGET_MB, MEGABYTE, secretName, type AuditVerifyResult, type Health } from "@brain/contracts";
import { existsSync, readdirSync, statSync } from "node:fs";
import pkg from "../../package.json" with { type: "json" };
import { join } from "node:path";
import type { Governor } from "../app";
import { listRunners } from "../attempts/runners";
import type { Gov } from "../dispatch";
import { deliveryHealth } from "../integrations/outbox";
import { UNKNOWN_CALL } from "../tasks/reconcile";
import { getInstance, setInstance, type Db } from "../db";
import { markChanged, markEveryWorkspace } from "../events";
import { knownIn, lately, type Known } from "../lately";
import { log } from "../log";
import { revisionsOf } from "../revisions";
import { isArchived } from "../trust/retention";
import { hasSecret, readSecret } from "../trust/secrets";
import { lastPush } from "../workspace/push";
import { activeManifest, getWorkspace, invalidFolder, workspaceDir } from "../workspace/store";
import { ATTACHED_DIR } from "@brain/contracts/documents";
import { metricsResponse } from "./metrics";

/** What the Health screen shows (docs/architecture.md section 10): runners, whether each model answers, the state of the audit log, and the last backup. */
const VERSION: string = pkg.version;
/** The commit this build was made from, as the deploy or `pnpm brain start` names it; empty when nothing says. */
const commit = (): string => process.env["BRAIN_COMMIT"] ?? "";
type ModelHealth = Pick<Health["models"][number], "name" | "reachable" | "detail">;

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

const probes = new WeakMap<Gov, Map<string, Known<ModelHealth>>>();
const held = new WeakMap<Gov, Map<string, Known<Held>>>();
/** The latest verification of each Governor: the first problem it found, or null. */
const audits = new WeakMap<Gov, Known<string | null>>();

type Held = { readonly proofBytes: number; readonly archived: Health["archived"] };
const of = <T>(all: WeakMap<Gov, Map<string, Known<T>>>, gov: Gov): Map<string, Known<T>> => {
  let mine = all.get(gov);
  if (!mine) all.set(gov, (mine = new Map()));
  return mine;
};
/** Says that Health of a workspace has a newer answer, so that open pages read it again. */
const newer = (gov: Gov, workspaceId: string) => (): void => {
  if (!gov.db.open) return;
  revisionsOf(gov.db).touch();
  markChanged(gov.db, workspaceId);
};

/** Whether a model answers, asked at most once a minute. */
function modelHealth(gov: Gov, workspaceId: string, model: ReturnType<typeof activeManifest>["models"][number], now: number): Promise<ModelHealth> {
  return lately(knownIn(of(probes, gov), `${workspaceId}\n${model.name}\n${model.url}`), { now, ask: () => probe(gov, workspaceId, model), changed: newer(gov, workspaceId) });
}

/**
 * A model's answer if it comes within `wait`, else undefined; the probe goes on, and when its answer comes the pages are told to read again.
 */
export function modelAnswer(gov: Gov, workspaceId: string, model: ReturnType<typeof activeManifest>["models"][number], now: number, wait: number): Promise<ModelHealth | undefined> {
  const answer = modelHealth(gov, workspaceId, model, now);
  let waiting = true;
  return Promise.race([
    answer.then((found) => { if (!waiting) newer(gov, workspaceId)(); return found; }),
    new Promise<undefined>((done) => setTimeout(() => { waiting = false; done(undefined); }, wait).unref()),
  ]);
}

/** What a workspace's proofs hold and which of its goals are archived: read beside the Governor, and anew once a goal named there is no longer archived. */
function heldBy(gov: Gov, workspaceId: string, now: number): Promise<Held> {
  const known = knownIn(of(held, gov), workspaceId);
  const stale = known.answer?.archived.goals.some((goal) => !isArchived(gov.db, goal.taskId)) === true;
  return lately(known, { now, stale, ask: () => gov.reader.run("workspaceHeld", { workspaceId }), changed: newer(gov, workspaceId) });
}

/** Where the verdict of the latest verification is kept, so that a Brain that starts again answers it while it verifies anew. */
const VERDICT = "audit_problem";
const auditKnown = (gov: Gov): Known<string | null> => {
  let known = audits.get(gov);
  if (!known) {
    const kept = getInstance(gov.db, VERDICT);
    audits.set(gov, (known = { at: -Infinity, ...(kept === undefined ? {} : { answer: JSON.parse(kept) as string | null }) }));
  }
  return known;
};

const problemOf = (result: AuditVerifyResult): string | null => (result.ok ? null : (result.break?.detail ?? "The audit log does not verify"));

/** Keeps a verdict, for this Brain and the next start; one other than the one before is told to the open pages. */
function keep(gov: Gov, known: Known<string | null>, now: number, problem: string | null): void {
  const changed = problem !== (known.answer ?? null);
  Object.assign(known, { at: now, answer: problem });
  if (getInstance(gov.db, VERDICT) !== JSON.stringify(problem)) setInstance(gov.db, VERDICT, JSON.stringify(problem));
  if (!changed) return;
  revisionsOf(gov.db).touch();
  markEveryWorkspace(gov.db);
  if (problem !== null) log("error", "audit.broken", { problem });
}

/**
 * Verifies the log beside the Governor, from its first event (`whole`) or on from where the last pass got to, and keeps what it found. A
 * pass that cannot be made leaves no verdict that all is well: the log then could not be verified, unless a break found before says more.
 */
export async function verifyLog(gov: Gov, whole: boolean): Promise<AuditVerifyResult> {
  const now = gov.clock.nowMs();
  const known = auditKnown(gov);
  let result: AuditVerifyResult;
  try {
    result = await gov.reader.run("verify", { whole });
  } catch (error) {
    if (gov.db.open && (known.answer ?? null) === null) keep(gov, known, now, UNVERIFIED);
    throw error;
  }
  if (gov.db.open) keep(gov, known, now, problemOf(result));
  return result;
}

/**
 * The first problem of the audit log, or null. A pass more than a minute old is followed by one over what was added since, and a daily one
 * reads the whole log again. Nobody waits for either: the verdict there is stands meanwhile, and a pass that changes it tells the open
 * pages. A Brain that never verified its log waits a moment for the first pass, and says nothing is wrong until that ends; a pass
 * that could not be made is said as a problem, since a log nobody can verify is not one to trust.
 */
export function auditProblem(gov: Gov, now: number): Promise<string | null> {
  const known = auditKnown(gov);
  const kept = known.answer;
  const pass = lately(known, { now, ask: () => verifyLog(gov, false).then(problemOf) }).catch(() => (known.answer === undefined ? UNVERIFIED : known.answer));
  return kept === undefined ? Promise.race([pass, new Promise<null>((done) => setTimeout(done, FIRST_WAIT_MS, null).unref())]) : Promise.resolve(kept);
}

const UNVERIFIED = "The audit log could not be verified: the Governor's log says why";
/** How long the first reader of a log never verified waits. */
const FIRST_WAIT_MS = 1500;

/** How long Health waits for a model's answer; one that has not answered by then is said to be pending (its probe goes on and is kept). */
const MODEL_WAIT_MS = 1500;

/** What the documents attached to goals weigh in the workspace's folder: one folder a digest under `attached/`, a few files each. */
function attachedBytes(gov: Gov, workspaceId: string): number {
  const root = join(workspaceDir(gov, getWorkspace(gov.db, workspaceId).slug), ATTACHED_DIR);
  if (!existsSync(root)) return 0;
  let bytes = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) if (entry.isFile()) bytes += statSync(join(entry.parentPath, entry.name)).size;
  return bytes;
}

/** The unknown calls of a workspace's tasks that have not ended: those of an ended task are only on its record. */
const unsettled = (db: Db, workspaceId: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM tool_calls
  WHERE task_id IN (SELECT id FROM tasks WHERE workspace_id=? AND state IN ('waiting','ready','running','needs_you')) AND ${UNKNOWN_CALL}`).get(workspaceId) as { n: number }).n;

export function registerHealth({ gov, app, atStart, every }: Governor): void {
  // The whole log is verified when Brain starts to serve and once a day, beside the Governor.
  atStart("audit.verify", () => verifyLog(gov, true));
  every("audit.verify_whole", 24 * 3_600_000, () => verifyLog(gov, true));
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
    const level = dataOf(manifest);
    const usable = modelsAt(gov, input.workspaceId, manifest, level).allowed;
    const inherited = own.from ? { inherited: { workspace: ctx.user?.instanceAdmin ? own.from.slug : "" } } : {};
    const holder = own.from?.id ?? input.workspaceId;
    const models = await Promise.all(own.models.map(async (model) => ({ ...(await modelAnswer(gov, holder, model, now, MODEL_WAIT_MS) ?? { name: model.name, reachable: false, detail: "", pending: true as const }), model: model.model, ...inherited, priced: model.input_usd_per_mtok !== undefined || model.output_usd_per_mtok !== undefined })));
    const marker = join(gov.dataDir, "backup.marker");
    const runners = listRunners(gov);
    const backupAt = existsSync(marker) ? Math.round(statSync(marker).mtimeMs) : null;
    const [problem, kept] = await Promise.all([auditProblem(gov, now), heldBy(gov, input.workspaceId, now)]);
    const push = manifest.git ? lastPush(gov, input.workspaceId) : undefined;
    return {
      ...(ctx.user?.instanceAdmin ? { resources: { governorMb: Math.round(process.memoryUsage.rss() / MEGABYTE), budgetMb: GOVERNOR_MEMORY_BUDGET_MB } } : {}),
      version: commit() ? `${VERSION}+${commit().slice(0, 12)}` : VERSION, runners: runners.map((runner) => (ctx.user?.instanceAdmin ? runner : { ...runner, engines: [], capabilities: [] })), models,
      readiness: readiness({
        manifest, models, routes: (agent) => routesAmong(usable, namedModel(agent, usable)), level, cleared: new Set(usable.map((model) => model.name)), runners, now, admin: ctx.role === "admin",
        modelKeysUnset: new Map(own.models.flatMap((model) => (model.key && !hasSecret(gov, holder, secretName(model.key)) ? [[model.name, secretName(model.key)] as const] : []))),
        hasSecret: (name) => hasSecret(gov, input.workspaceId, name),
        triggers: ctx.db.prepare("SELECT play, next_run_at_ms AS nextRunAtMs FROM triggers WHERE workspace_id=?").all(input.workspaceId) as Array<{ play: string; nextRunAtMs: number | null }>,
        backupAt, auditProblem: problem, invalid: invalidFolder(gov, input.workspaceId), updates: updatesOf(gov, manifest).length, push,
        unpriced: models.some((model) => !model.priced), store: gov.store !== undefined, attachedBytes: attachedBytes(gov, input.workspaceId),
      }),
      audit: {
        events: (ctx.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events").get() as { n: number }).n,
        lastCheckpointAt: (ctx.db.prepare("SELECT MAX(created_at_ms) AS at FROM audit_checkpoints").get() as { at: number | null }).at, problem,
      },
      // The backup command leaves this file; its time is when the last backup finished.
      backup: { lastAt: backupAt },
      proofBytes: kept.proofBytes,
      archived: kept.archived,
      unknownCalls: unsettled(ctx.db, input.workspaceId),
      deliveries: deliveryHealth(gov, input.workspaceId),
      ...(push === undefined ? {} : { folderPush: push }),
    };
  });
}
