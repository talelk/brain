import { levelOf, modelsAt } from "./cleared";
import { namedModel, readingAhead, routeOf } from "../tasks/routing";
import {
  ATTEMPT_COMPLETED_EVENT, BrainError, fits, hmacSha256Hex, isDigest, MAX_ATTEMPTS, receiptShapeProblem, receiptSignatureOk, REPLAY_LIVE_TOOLS, resultDigest, RUNNER_REQUESTS, RUNNER_ROUTES, secretName,
  type AckResponse, type ApprovalPollResponse, type AttemptEventBody, type ArtifactUploadResponse, type AttemptFailure, type ClaimResponse, type CompleteResponse, type EventsResponse, type JsonValue, type LeaseResponse, type ModelTokenResponse,
  type ReportedOutcome, type RunReceipt, type SavePoint, type SecretResponse, type ToolCallResponse, type JobOffer, type Size,
} from "@brain/contracts";
import type { Context } from "hono";
import { timingSafeEqual } from "node:crypto";
import type { Governor } from "../app";
import { tx } from "../db";
import type { Gov } from "../dispatch";
import { log } from "../log";
import { draftsOf } from "./drafts";
import { append, markChanged, SYSTEM } from "../events";
import { recoveryOf } from "../tasks/decide";
import { advanceReconcile, callOf, endCalls, isExecuting, isIdempotent, markUnknown, openTwin, operationIdOf, reported, type CallRow } from "../tasks/reconcile";
import { withLimit } from "./limits";
import { attemptEnded, closeAttempt, settle } from "../tasks/orchestrator";
import { refuseUpload } from "../tasks/storage";
import { directionsAfter } from "../tasks/steer";
import { documentOfGoal } from "../tasks/documents";
import { attemptOf, isReplay, payloadOf, queueAttempt, setState, taskOf, type AttemptRow } from "../tasks/store";
import { isCase } from "../evaluation/case";
import { runBrainTool } from "../tools/brain";
import { cachedCall } from "../tools/cache";
import { authorizeCall, callRowId, expireApprovals, finishCall, openCall } from "../trust/approvals";
import { isSetUp, mayRevise } from "../tasks/setup";
import { discardStaged, keepStaged, linkArtifact, openArtifact, stageStream } from "../trust/artifacts";
import { readSecret } from "../trust/secrets";
import { reserveUsage, settleUsage } from "../trust/usage";
import { allowanceFor, goalOf } from "../tasks/budget";
import { manifestOf } from "../workspace/store";
import { buildOffer, credentialOf, OFFER_FOR_MS, placeable, serves, storeTokenOf } from "./offer";
import { noteChanged, noteLost, noteSavepoint } from "./savepoint";
import { blockOf, dispatchOrder, heldAtOnce, isPaused, lacks, passOver, standing, type Entry, type Standing } from "../tasks/queue";
import { body, resourcesOf, runnerOf } from "./runners";
import { freeOf, reservationOf, reservedByRunner, starved } from "./placement";
import { schemaProblem } from "@brain/contracts/validate";

/** The queue and the life of an attempt on a runner (docs/architecture.md section 6): claim, lease, events, tool calls, completion. */
const LEASE_MS = 60_000;
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

/** The attempt a request is about, when the caller is the runner that holds it under the fence it names. */
function heldAttempt(gov: Gov, c: Context, fenceGiven: number): AttemptRow {
  const runnerId = runnerOf(gov, c);
  const attempt = gov.db.prepare("SELECT * FROM attempts WHERE id=?").get(c.req.param("id")) as AttemptRow | undefined;
  if (!attempt) throw new BrainError("NOT_FOUND", "Attempt not found");
  if (attempt.runner_id !== runnerId || attempt.fence !== fenceGiven || (attempt.state !== "offered" && attempt.state !== "running")) throw new BrainError("LEASE_LOST", "This attempt is no longer this runner's to run");
  return attempt;
}

/**
 * Keeps the commits a runner says its attempt's working copy stands on, from the first call that carries them: the goal's other tasks are
 * then given the same commits without waiting for this attempt to end.
 */
function noteCommits(gov: Gov, attempt: AttemptRow, baseCommits: Readonly<Record<string, string>> | undefined): void {
  if (baseCommits && Object.keys(baseCommits).length > 0) gov.db.prepare("UPDATE attempts SET base_commits_json=? WHERE id=? AND base_commits_json IS NULL").run(JSON.stringify(baseCommits), attempt.id);
}

const setStates = (gov: Gov, attempt: AttemptRow, stateCommits: Readonly<Record<string, string>>): void =>
  void gov.db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.stateCommits', json(?)) WHERE id=?").run(JSON.stringify(stateCommits), attempt.id);
/**
 * Keeps the state commits an attempt has pushed so far: a pull request can be opened from them before the attempt ends, and the work goes on
 * from them if the attempt is lost. A call that names none says nothing: an attempt offered again has pushed nothing yet.
 */
function noteStates(gov: Gov, attempt: AttemptRow, stateCommits: Readonly<Record<string, string>> | undefined): void {
  if (stateCommits && Object.keys(stateCommits).length > 0) setStates(gov, attempt, stateCommits);
}

/** A token for the model gateway, bound to the attempt and its fence, good for as long as that run does. It holds its own proof, so nothing is stored. */
function modelToken(gov: Gov, attemptId: string, attemptFence: number): string {
  const bound = `${attemptId}.${attemptFence}`;
  return `bmt_${bound}.${hmacSha256Hex(gov.keys.digests, Buffer.from(`model-token\n${bound}`))}`;
}
/** The running attempt a model token speaks for; undefined when the token is not valid any more. */
export function attemptOfModelToken(gov: Gov, token: string): AttemptRow | undefined {
  const [attemptId = "", attemptFence = "", proof = ""] = token.startsWith("bmt_") ? token.slice(4).split(".") : [];
  const expected = Buffer.from(modelToken(gov, attemptId, Number(attemptFence)));
  if (proof === "" || expected.length !== token.length || !timingSafeEqual(expected, Buffer.from(token))) return undefined;
  const attempt = gov.db.prepare("SELECT * FROM attempts WHERE id=?").get(attemptId) as AttemptRow | undefined;
  return attempt?.state === "running" && attempt.fence === Number(attemptFence) ? attempt : undefined;
}

/**
 * Records how a runner says a call ended. The Governor knows better of a call it is carrying out itself. Of a call made again to settle it,
 * only a success says anything: whatever else the repeat came to, the first call may have happened, so it stays unknown.
 */
function runnerResult(gov: Gov, attempt: AttemptRow, callId: string, outcome: ReportedOutcome, output: JsonValue): void {
  const call = callOf(gov.db, callId);
  if (!call || isExecuting(call)) return;
  const act = payloadOf(attempt).act;
  if (act?.how === "repeat" && act.callId === callId && outcome !== "succeeded") {
    const error = output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { error?: unknown }).error : output;
    return markUnknown(gov, callId, `it was made again and that did not succeed${typeof error === "string" && error !== "" ? ` (${error})` : ""}.`);
  }
  const said = reported(call.effect, outcome, output);
  finishCall(gov, callId, said.outcome, said.output);
}

/** What only the runner knows of what the agent was given: something it could not place, and how many of its tools the model was presented. */
function noteGiven(gov: Gov, attemptId: string, { omitted, tools }: Extract<AttemptEventBody, { kind: "status" }>): void {
  const set = (change: string, value: object): void => void gov.db.prepare(`UPDATE attempts SET payload_json=${change} WHERE id=? AND json_type(payload_json, '$.context') IS NOT NULL`).run(JSON.stringify(value), attemptId);
  if (omitted) set("json_insert(payload_json, '$.context.omitted[#]', json(?))", omitted);
  if (tools) set("json_set(payload_json, '$.context.tools', json(?))", tools);
}

/** The last event of an attempt the Governor holds; 0 for none. */
const lastSeq = (gov: Gov, attemptId: string): number => (gov.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM attempt_events WHERE attempt_id=?").get(attemptId) as { seq: number }).seq;

/**
 * Takes an attempt back from its runner, which is refused from then on, and puts it in the queue again as `recoveryOf` says for a lost
 * runner (its next offer moves the fence); tried too often, it fails. An `act` that had started and runs a call with an effect on the runner
 * is not put back: it fails, its call is unknown, and settling it is a matter of its own (tasks/reconcile.ts). A call Brain carries out
 * itself runs once however often it is asked, so its `act` is put back.
 */
export function releaseAttempt(gov: Gov, attemptId: string, why: string): void {
  const { db } = gov;
  const attempt = attemptOf(db, attemptId);
  const failure: AttemptFailure = { reason: "runner", cause: "runner-lost", detail: why, infrastructure: true };
  noteLost(gov, attempt, attempt.lease_expires_at_ms === null ? gov.clock.nowMs() : Math.min(gov.clock.nowMs(), attempt.lease_expires_at_ms - LEASE_MS));
  const payload = payloadOf(attempt);
  const act = payload.act;
  const call = act ? callOf(db, act.callId) : undefined;
  const effect = act ? manifestOf(gov, taskOf(db, attempt.task_id).snapshot_digest).tools[act.tool] : undefined;
  const cut = attempt.state === "running" && call !== undefined && call.effect !== "read" && effect?.runs !== "brain";
  const saved = payload.savepoint?.seq;
  const losses = payload.recovery?.losses ?? 0;
  const recovery = recoveryOf("runner-lost", attempt, { infrastructure: true, savedSince: (saved ?? 0) > (payload.recovery?.savepoint ?? 0), losses });
  if (cut || recovery.action !== "retry") {
    closeAttempt(gov, attempt, "failed", cut ? failure : { ...failure, limit: { name: "attempts", value: MAX_ATTEMPTS, used: attempt.tries + 1 } });
    return attemptEnded(gov, attempt.id);
  }
  const next = { ...payload.recovery, cause: "runner-lost" as const, losses: losses + 1, ...(saved === undefined ? {} : { savepoint: saved }) };
  db.prepare("UPDATE attempts SET state='queued', runner_id=NULL, tries=?, available_at_ms=?, offer_expires_at_ms=NULL, lease_expires_at_ms=NULL, payload_json=json_set(payload_json, '$.recovery', json(?)) WHERE id=?")
    .run(recovery.tries, gov.clock.nowMs() + recovery.delayMs, JSON.stringify(next), attempt.id);
  // Nothing is held for an attempt that waits to be claimed again: it reserves anew then.
  db.prepare("UPDATE usage SET reserved_micro_usd=0 WHERE attempt_id=?").run(attempt.id);
  expireApprovals(gov, { attemptId: attempt.id }, why);
  endCalls(gov, attempt, why, "released");
  append(db, { type: "attempt.requeued", workspaceId: attempt.workspace_id, subject: `attempt:${attempt.id}`, payload: { taskId: attempt.task_id, why, tries: recovery.tries }, actor: SYSTEM });
  const task = taskOf(db, attempt.task_id);
  if (attempt.kind === "work" && (task.state === "running" || task.state === "needs_you")) setState(gov, task, "ready");
  advanceReconcile(gov, taskOf(db, attempt.task_id));
  settle(gov, task.root_id);
}

/**
 * Gives every attempt that is offered or running one fresh offer or lease: called when the Governor starts, so that a restart shorter than a
 * lease takes nothing back from a runner that kept its attempt.
 */
export function renewLeases(gov: Gov): void {
  const now = gov.clock.nowMs();
  gov.db.prepare("UPDATE attempts SET lease_expires_at_ms=? WHERE state='running'").run(now + LEASE_MS);
  gov.db.prepare("UPDATE attempts SET offer_expires_at_ms=? WHERE state='offered'").run(now + OFFER_FOR_MS);
}

/** Takes back every attempt whose offer was not acknowledged or whose lease ran out. */
export function sweepAttempts(gov: Gov): void {
  const now = gov.clock.nowMs();
  const due = gov.db.prepare("SELECT id, state FROM attempts WHERE (state='offered' AND offer_expires_at_ms<=?) OR (state='running' AND lease_expires_at_ms<=?)").all(now, now) as Array<{ id: string; state: string }>;
  // One attempt at a time, each in its own transaction: one that cannot be released must not hold back the others.
  for (const row of due) {
    try { tx(gov.db, () => releaseAttempt(gov, row.id, row.state === "offered" ? "The runner did not acknowledge the offer" : "The runner stopped renewing its lease")); }
    catch (error) { log("error", "attempt.sweep_failed", { attemptId: row.id, error: String(error) }); }
  }
}

/** What steering asks of an attempt, for the answer that gives or keeps its lease: to yield, or to hear the directions given since its offer. */
function askedOf(gov: Gov, attempt: AttemptRow): Pick<LeaseResponse, "yield" | "steer"> {
  const { asked, direct, said } = payloadOf(attempt);
  if (asked) return { yield: asked === "redo" ? "steer" : asked };
  if (!direct) return {};
  const directions = directionsAfter(gov.db, taskOf(gov.db, attempt.task_id).root_id, said ?? 0);
  return directions.length > 0 ? { steer: directions } : {};
}

/**
 * Gives a runner the first queued attempt, in the order of `dispatchOrder` (tasks/queue.ts), that it can take and that nothing holds back
 * (`blockOf`), and builds its offer. An entry that cannot be read or offered is left out, so that it holds back none after it.
 */
function claim(gov: Gov, runnerId: string): JobOffer | null {
  const { db } = gov;
  const order = dispatchOrder(gov);
  if (order.length === 0) return null;
  const row = db.prepare("SELECT capabilities_json, engines_json, domains_json, resources_json FROM runners WHERE id=?").get(runnerId) as { capabilities_json: string; engines_json: string; domains_json: string; resources_json: string };
  const runner = { id: runnerId, places: placeable({ capabilities: JSON.parse(row.capabilities_json) as string[], engines: JSON.parse(row.engines_json) as string[], domains: JSON.parse(row.domains_json) as string[] }) };
  const resources = resourcesOf(row.resources_json);
  if (!resources) return null;
  const free = freeOf(resources, reservedByRunner(db).get(runnerId));
  const at = standing(gov, order);
  /** The workspaces this runner is given nothing of, whatever their attempts: those paused and those of a trust domain it does not serve. */
  const closed = new Set<string>();
  for (const entry of order) {
    const { attempt, task } = entry;
    if (closed.has(attempt.workspace_id)) continue;
    try {
      const active = at.active(attempt.workspace_id);
      if (isPaused(active) || !serves(runner.places.domains, active.runner_domain)) { closed.add(attempt.workspace_id); continue; }
      const manifest = manifestOf(gov, task.snapshot_digest);
      if (heldAtOnce(gov, entry, at) || !manifest.agents[attempt.agent] || lacks(gov, entry, runner, at) !== null || blockOf(gov, entry, at) !== null) continue;
      const reserve = reservationOf(manifest, attempt, resources);
      if (!reserve) continue;
      if (!fits(reserve, free)) {
        // Smaller work may pass it, but not for ever: after that this runner takes nothing behind it until it has made the room.
        if (starved(attempt, at.now)) return null;
        continue;
      }
      // A savepoint of its own: an offer that cannot be built takes nothing back from the claim but this entry.
      return tx(db, () => buildOffer(gov, take(gov, entry, runnerId, reserve, at)));
    } catch (error) { passOver(gov, attempt.id, error); }
  }
  return null;
}

/** Gives one attempt to a runner. What it may use is fixed here, in the transaction that gives it away: two claims never give away the same remainder. */
function take(gov: Gov, { attempt, task }: Entry, runnerId: string, reserve: Size, at: Standing): AttemptRow {
  const { db } = gov;
  const manifest = manifestOf(gov, task.snapshot_digest);
  const agent = manifest.agents[attempt.agent] as NonNullable<(typeof manifest.agents)[string]>;
  const { allowance, reserveMicroUsd } = allowanceFor(gov, attempt, manifest, goalOf(gov, task, at.now, at.goals, at), () => at.spent(attempt.workspace_id));
  // What was asked of an earlier offer is moot: this one is built with every direction given until now.
  db.prepare("UPDATE attempts SET state='offered', runner_id=?, fence=fence+1, offer_expires_at_ms=?, payload_json=json_remove(json_set(payload_json, '$.allowance', json(?), '$.reserve', json(?)), '$.asked', '$.direct', '$.heard') WHERE id=?").run(runnerId, at.now + OFFER_FOR_MS, JSON.stringify(allowance), JSON.stringify(reserve), attempt.id);
  // The usage row names the model the attempt is offered until the gateway says which one answered: never one that may not be sent its work.
  const active = at.active(attempt.workspace_id);
  const { allowed } = modelsAt(gov, attempt.workspace_id, manifest, levelOf(gov, task, active), active);
  // For an agent with `[routing]`, which model does this run, and why, is chosen here and kept: the offer, the usage row and the gateway read it.
  const route = routeOf(gov, task.id, attempt, manifest, allowed);
  if (route) db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.route', json(?)) WHERE id=?").run(JSON.stringify(route), attempt.id);
  else if (payloadOf(attempt).route) db.prepare("UPDATE attempts SET payload_json=json_remove(payload_json, '$.route') WHERE id=?").run(attempt.id);
  const named = route?.model ?? namedModel(agent, allowed);
  reserveUsage(gov, attempt, (allowed.find((model) => model.name === named) ?? allowed[0])?.name ?? null, reserveMicroUsd);
  db.prepare("UPDATE tasks SET started_at_ms=COALESCE(started_at_ms, ?) WHERE id=?").run(at.now, task.id);
  if (attempt.kind === "work" && task.state === "ready") setState(gov, taskOf(db, task.id), "running");
  append(db, { type: "attempt.offered", workspaceId: attempt.workspace_id, subject: `attempt:${attempt.id}`, payload: { taskId: task.id, runnerId, fence: attempt.fence + 1 }, actor: { kind: "runner", id: runnerId } });
  return attemptOf(db, attempt.id);
}

/** The stored bytes a runner may fetch: what the snapshots of the attempts it holds name, and what their offers named. */
function mayFetch(gov: Gov, runnerId: string, digest: string): boolean {
  for (const attempt of gov.db.prepare("SELECT * FROM attempts WHERE runner_id=? AND state IN ('offered','running')").all(runnerId) as AttemptRow[]) {
    // What its offer was built on, which its task may have moved from since.
    const { snapshot, offered } = payloadOf(attempt);
    if (snapshot === undefined) continue;
    const manifest = manifestOf(gov, snapshot);
    if (digest === snapshot || offered?.includes(digest) || Object.values(manifest.agents).some((agent) => agent.prompt.digest === digest)
      || Object.values(manifest.tools).some((tool) => tool.files.some((file) => file.digest === digest))
      || Object.values(manifest.skills ?? {}).some((skill) => skill.files.some((file) => file.digest === digest))
      // The definition files as written, which an agent that reads files is given; a snapshot stored before holds none.
      || (manifest.definitions ?? []).some((definition) => definition.digest === digest)
      || manifest.memory.some((entry) => entry.digest === digest && !isCase(entry)) || manifest.documents.some((document) => document.digest === digest)
      // The documents people gave the goal, which an attempt of it is given or hears of while it works.
      || documentOfGoal(gov.db, attempt.task_id, digest)) return true;
  }
  return false;
}

export function registerAttempts(governor: Governor): void {
  const { gov, app } = governor;
  const { db } = gov;

  app.post(RUNNER_ROUTES.claim, async (c) => {
    const runnerId = runnerOf(gov, c);
    const input = await body(c, RUNNER_REQUESTS.claim);
    // What a queued plan's catalogue will say of the agents is read beside the Governor first.
    await readingAhead(gov);
    return c.json(tx(db, (): ClaimResponse => ({ offer: input.freeSlots > 0 ? claim(gov, runnerId) : null }), "claim"));
  });

  app.post(RUNNER_ROUTES.ack, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.ack);
    const attempt = heldAttempt(gov, c, input.fence);
    const leaseExpiresAt = gov.clock.nowMs() + LEASE_MS;
    db.prepare("UPDATE attempts SET state='running', engine=?, lease_expires_at_ms=?, offer_expires_at_ms=NULL, started_at_ms=COALESCE(started_at_ms, ?), payload_json=CASE WHEN json_type(payload_json, '$.run') IS NULL OR json_type(payload_json, '$.run.startedAt') IS NOT NULL THEN payload_json ELSE json_set(payload_json, '$.run.startedAt', ?) END WHERE id=?").run(input.engine, leaseExpiresAt, gov.clock.nowMs(), gov.clock.nowMs(), attempt.id);
    markChanged(db, attempt.workspace_id);
    return c.json({ leaseExpiresAt, stop: false, ...askedOf(gov, attempt), lastSeq: lastSeq(gov, attempt.id) } satisfies AckResponse);
  });

  app.post(RUNNER_ROUTES.renew, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.fenced);
    const stopped = db.prepare("SELECT 1 FROM attempts WHERE id=? AND runner_id=? AND fence=? AND state='stopped'").get(c.req.param("id"), runnerOf(gov, c), input.fence);
    if (stopped) return c.json({ leaseExpiresAt: gov.clock.nowMs(), stop: true } satisfies LeaseResponse);
    const attempt = heldAttempt(gov, c, input.fence);
    if (attempt.state !== "running") throw new BrainError("CONFLICT", "Acknowledge the offer first");
    const leaseExpiresAt = gov.clock.nowMs() + LEASE_MS;
    db.prepare("UPDATE attempts SET lease_expires_at_ms=? WHERE id=?").run(leaseExpiresAt, attempt.id);
    // The store token the offer gave is short-lived: a lease that goes on brings a fresh one.
    const task = taskOf(db, attempt.task_id);
    const store = gov.store && manifestOf(gov, task.snapshot_digest).projects.length > 0 ? { storeToken: storeTokenOf(gov.store.privateKeyPem, { workspaceId: attempt.workspace_id, goalId: task.root_id, attemptId: attempt.id }, gov.clock.nowMs()) } : {};
    return c.json({ leaseExpiresAt, stop: false, ...askedOf(gov, attempt), ...store } satisfies LeaseResponse);
  });

  app.post(RUNNER_ROUTES.events, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.events);
    const attempt = heldAttempt(gov, c, input.fence);
    const drafts = draftsOf(db);
    // A draft comes alone and is kept in memory: nothing is written, so a Governor that restarts loses only the draft, and the record holds the message.
    if (input.draft && input.events.length === 0) {
      const through = lastSeq(gov, attempt.id);
      if (input.draft.after >= through) drafts.set(attempt.id, input.draft, gov.clock.nowMs()); else drafts.settle(attempt.id);
      // Only a page that reads this attempt's events is told: a draft nobody watches costs the pages nothing.
      if (drafts.watched(attempt.id, gov.clock.nowMs())) markChanged(db, attempt.workspace_id);
      return c.json({ through } satisfies EventsResponse);
    }
    return c.json(tx(db, (): EventsResponse => {
      for (const { seq, at, ...event } of input.events) {
        const text = JSON.stringify(event);
        if (db.prepare("INSERT OR IGNORE INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,?,?)").run(attempt.id, seq, at, event.kind, text).changes === 0) {
          // The same event sent again, because its answer was lost, is kept once; another event under its number is never dropped in silence.
          const kept = db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND seq=?").get(attempt.id, seq) as { body: string };
          if (kept.body !== text) throw new BrainError("CONFLICT", `Event ${seq} of this attempt is already another one`);
          continue;
        }
        // A call the runner ran itself (a `read` tool, or one approved at once) is recorded from what it reports.
        if (event.kind === "tool.call") openCall(gov, attempt, event.callId, event);
        else if (event.kind === "tool.result") runnerResult(gov, attempt, callRowId(attempt, event.callId), event.outcome, event.output);
        else if (event.kind === "savepoint") { const { kind: _kind, ...point } = event; noteSavepoint(gov, attempt, seq, point as SavePoint); }
        else if (event.kind === "status") noteGiven(gov, attempt.id, event as Extract<AttemptEventBody, { kind: "status" }>);
      }
      markChanged(db, attempt.workspace_id);
      const through = lastSeq(gov, attempt.id);
      // The event that records a message ends its draft.
      drafts.settle(attempt.id, through);
      return { through };
    }));
  });

  app.post(RUNNER_ROUTES.artifacts, async (c) => {
    const query = RUNNER_REQUESTS.artifacts.safeParse(c.req.query());
    if (!query.success) throw new BrainError("INVALID_INPUT", "An upload names fence, name, kind and mediaType");
    const attempt = heldAttempt(gov, c, query.data.fence);
    // The file is written as it arrives; it is kept only once the transaction below has taken it.
    const staged = await stageStream(gov.dataDir, c.req.raw.body, MAX_ARTIFACT_BYTES);
    if (!staged) throw new BrainError("INVALID_INPUT", "The file is too large to keep");
    try {
      // Receiving it took time: the attempt may be another runner's by now.
      heldAttempt(gov, c, query.data.fence);
      const answer = tx(db, (): ArtifactUploadResponse | { refused: string } => {
        // A file the goal has no room for is not stored: the refusal is recorded here, and the goal waits for a person at its next step.
        const refused = refuseUpload(gov, attempt.task_id, staged.digest, staged.bytes);
        if (refused !== null) { markChanged(db, attempt.workspace_id); return { refused }; }
        const digest = keepStaged(gov, staged);
        // An upload sent again, because its answer was lost, is linked once.
        const last = db.prepare("SELECT digest, name, kind FROM artifact_links WHERE attempt_id=? ORDER BY id DESC LIMIT 1").get(attempt.id) as { digest: string; name: string; kind: string } | undefined;
        const again = last?.digest === digest && last.name === query.data.name && last.kind === query.data.kind;
        if (!again) linkArtifact(db, { digest, workspaceId: attempt.workspace_id, taskId: attempt.task_id, attemptId: attempt.id, name: query.data.name, kind: query.data.kind, mediaType: query.data.mediaType }, gov.clock.nowMs());
        markChanged(db, attempt.workspace_id);
        return { digest, bytes: staged.bytes };
      });
      if ("refused" in answer) throw new BrainError("STORAGE_LIMIT", answer.refused);
      return c.json(answer);
    } finally {
      discardStaged(staged);
    }
  });

  app.post(RUNNER_ROUTES.toolCall, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.call);
    const attempt = heldAttempt(gov, c, input.fence);
    noteCommits(gov, attempt, input.baseCommits);
    noteStates(gov, attempt, input.stateCommits);
    const manifest = manifestOf(gov, taskOf(db, attempt.task_id).snapshot_digest);
    const tool = manifest.agents[attempt.agent]?.tools.includes(input.tool) ? manifest.tools[input.tool] : undefined;
    if (!tool || tool.runs === "brain") throw new BrainError("FORBIDDEN", `The agent ${attempt.agent} has no tool ${input.tool} that a runner runs`);
    const problem = schemaProblem(tool.input_schema, input.input);
    if (problem) throw new BrainError("INVALID_INPUT", `The input of ${input.tool} is not valid: ${problem}`);
    if (isReplay(taskOf(db, attempt.task_id))) throw new BrainError("FORBIDDEN", "This is a replay: its calls are answered from the recordings and none is made");
    if (tool.cache !== undefined) return c.json(tx(db, () => cachedCall(gov, attempt, { callId: input.callId, tool: input.tool, input: input.input }, tool)));
    const decision = tx(db, () => authorizeCall(gov, attempt, { callId: input.callId, tool: input.tool, effect: tool.effect, input: input.input }));
    const runs = !decision.answered && (decision.state === "approved" || decision.state === "pending") && tool.effect !== "read";
    return c.json({ callId: input.callId, state: decision.state, ...(decision.approvalId ? { approvalId: decision.approvalId } : {}), ...(decision.reason ? { reason: decision.reason } : {}), ...(decision.answered ? { answered: decision.answered } : {}), ...(runs ? { operationId: operationIdOf(db, decision.rowId) } : {}) } satisfies ToolCallResponse);
  });

  app.get(RUNNER_ROUTES.approval, (c) => {
    const attempt = heldAttempt(gov, c, Number(c.req.query("fence")));
    // An attempt reads the approvals of its own calls; an `act` attempt, the one approval it carries out.
    const approvalId = c.req.param("approvalId");
    const row = db.prepare("SELECT state, reason FROM approvals WHERE id=? AND (attempt_id=? OR ?)").get(approvalId, attempt.id, payloadOf(attempt).act?.approvalId === approvalId ? 1 : 0) as { state: ApprovalPollResponse["state"]; reason: string | null } | undefined;
    if (!row) throw new BrainError("NOT_FOUND", "Approval not found");
    // Approved, but an identical call has become unknown meanwhile: it is not made until that one is settled.
    const call = row.state === "approved" ? db.prepare("SELECT * FROM tool_calls WHERE approval_id=?").get(approvalId) as CallRow | undefined : undefined;
    if (call && openTwin(db, call.task_id, call.tool, call.input_digest, call.id) && !isIdempotent(gov, taskOf(db, call.task_id), call.tool)) {
      return c.json({ state: "rejected", reason: "An identical call was made and whether it happened is not known yet" } satisfies ApprovalPollResponse);
    }
    const task = taskOf(db, attempt.task_id);
    const revise = row.state === "rejected" && isSetUp(db, task) && mayRevise(db, task.id, row.reason);
    return c.json({ state: row.state, ...(row.reason ? { reason: row.reason } : {}), ...(revise ? { revise: true as const } : {}) } satisfies ApprovalPollResponse);
  });

  app.post(RUNNER_ROUTES.brainTool, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.call);
    const attempt = heldAttempt(gov, c, input.fence);
    noteCommits(gov, attempt, input.baseCommits);
    noteStates(gov, attempt, input.stateCommits);
    if (isReplay(taskOf(db, attempt.task_id)) && !REPLAY_LIVE_TOOLS.includes(input.tool)) throw new BrainError("FORBIDDEN", `This is a replay: ${input.tool} is answered from the recordings and never carried out`);
    const { baseCommits, stateCommits, ...request } = input;
    return c.json(await runBrainTool(gov, attempt, { ...request, ...(baseCommits ? { baseCommits } : {}), ...(stateCommits ? { stateCommits } : {}) }));
  });

  app.post(RUNNER_ROUTES.secret, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.secret);
    const attempt = heldAttempt(gov, c, input.fence);
    const manifest = manifestOf(gov, taskOf(db, attempt.task_id).snapshot_digest);
    // Only a secret a tool of this agent declares, or the credential of a project.
    const { act, verify } = payloadOf(attempt);
    const runs = (tool: string): boolean => (verify ? verify.items.some((item) => item.kind === "tool" && item.tool === tool) : manifest.agents[attempt.agent]?.tools.includes(tool) === true || act?.tool === tool);
    const allowed = "tool" in input.use
      ? runs(input.use.tool) && manifest.tools[input.use.tool]?.secrets.includes(input.name)
      : manifest.projects.some((project) => {
        const credential = credentialOf(manifest, project);
        return "project" in input.use && project.name === input.use.project && credential !== undefined && secretName(credential) === input.name;
      });
    if (!allowed) throw new BrainError("FORBIDDEN", `This attempt may not read the secret ${input.name}`);
    if (isReplay(taskOf(db, attempt.task_id))) throw new BrainError("FORBIDDEN", "A replay leases no secret");
    const value = readSecret(gov, attempt.workspace_id, input.name);
    if (value === undefined) throw new BrainError("NOT_FOUND", `The secret ${input.name} is not set`);
    tx(db, () => append(db, { type: "secret.leased", workspaceId: attempt.workspace_id, subject: `secret:${input.name}`, payload: { name: input.name, use: input.use, taskId: attempt.task_id }, actor: { kind: "agent", id: attempt.agent, attemptId: attempt.id } }));
    return c.json({ value } satisfies SecretResponse);
  });

  app.post(RUNNER_ROUTES.modelToken, async (c) => {
    const input = await body(c, RUNNER_REQUESTS.fenced);
    const attempt = heldAttempt(gov, c, input.fence);
    if (payloadOf(attempt).verify) throw new BrainError("FORBIDDEN", "A check that runs verifications calls no model");
    return c.json({ token: modelToken(gov, attempt.id, attempt.fence) } satisfies ModelTokenResponse);
  });

  app.post(RUNNER_ROUTES.complete, async (c) => {
    const runnerId = runnerOf(gov, c);
    const input = await body(c, RUNNER_REQUESTS.complete);
    const { receipt, signature } = input.receipt;
    const known = db.prepare("SELECT state, receipt_signature FROM attempts WHERE id=? AND runner_id=?").get(c.req.param("id"), runnerId) as { state: string; receipt_signature: string | null } | undefined;
    // A completion sent again, because its answer was lost, is accepted once more and changes nothing.
    if (known?.receipt_signature === signature && known.state === input.outcome) return c.json({ accepted: true } satisfies CompleteResponse);
    const attempt = heldAttempt(gov, c, input.fence);
    const task = taskOf(db, attempt.task_id);
    const output = input.output ?? null;
    const shape = receiptShapeProblem(receipt);
    if (shape) throw new BrainError("INVALID_INPUT", `The receipt is not valid: ${shape}`);
    const signed = receipt as RunReceipt;
    const key = (db.prepare("SELECT public_key_pem AS pem FROM runners WHERE id=?").get(runnerId) as { pem: string }).pem;
    if (signed.attemptId !== attempt.id || signed.fence !== attempt.fence || signed.snapshotDigest !== payloadOf(attempt).snapshot || signed.resultDigest !== resultDigest(input.result, output) || !receiptSignatureOk(signed, signature, key)) {
      throw new BrainError("FORBIDDEN", "The receipt does not match this attempt, its result, or the runner's key");
    }
    if (input.yield && input.outcome !== "held") throw new BrainError("INVALID_INPUT", "An attempt that yields completes held");
    if (input.workingCopy && !db.prepare("SELECT 1 FROM artifact_links WHERE digest=? AND attempt_id=?").get(input.workingCopy.digest, attempt.id)) throw new BrainError("INVALID_INPUT", "The working-copy patch was not uploaded by this attempt");
    const failure: AttemptFailure | null = input.outcome === "failed" ? withLimit(gov, attempt, input.failure ?? { reason: "engine", detail: input.result, infrastructure: false }, input.usage) : null;
    tx(db, () => {
      const now = gov.clock.nowMs();
      db.prepare("UPDATE attempts SET state=?, result=?, output_json=?, failure_json=?, receipt_json=?, receipt_signature=?, working_copy=?, base_commits_json=?, engine=?, finished_at_ms=?, lease_expires_at_ms=NULL, offer_expires_at_ms=NULL WHERE id=?").run(
        input.outcome, input.result, output === null ? null : JSON.stringify(output), failure ? JSON.stringify(failure) : null, JSON.stringify(signed), signature, input.workingCopy?.digest ?? null,
        Object.keys(input.baseCommits).length > 0 ? JSON.stringify(input.baseCommits) : null, input.engine, now, attempt.id,
      );
      db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.turns', ?) WHERE id=?").run(input.usage.turns, attempt.id);
      if (input.heard !== undefined) db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.heard', ?) WHERE id=?").run(input.heard, attempt.id);
      if (input.yield) db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.yield', json(?)) WHERE id=?").run(JSON.stringify(input.yield), attempt.id);
      // Work that came to its end says what it left, and nothing when it left no change; one that failed keeps what it had pushed. So does
      // one that yielded before it saved anything: what the work goes on from is still what was there before it.
      const saved = !input.yield || db.prepare("SELECT 1 FROM attempts WHERE id=? AND json_type(payload_json, '$.savepoint') IS NOT NULL").get(attempt.id) !== undefined;
      if (attempt.kind === "work" && input.outcome !== "failed" && saved) setStates(gov, attempt, input.stateCommits);
      else noteStates(gov, attempt, input.stateCommits);
      if (attempt.kind === "work") noteChanged(db, attempt.id, input.changed);
      settleUsage(gov, attempt.id, input.usage);
      // An `act` attempt ends with how its one call went, also when the call failed.
      const acted = payloadOf(attempt).act;
      const report = acted && output !== null && typeof output === "object" && !Array.isArray(output) ? (output as { outcome?: unknown; output?: JsonValue }) : undefined;
      if (acted && (report?.outcome === "succeeded" || report?.outcome === "failed" || report?.outcome === "rejected" || report?.outcome === "unknown")) runnerResult(gov, attempt, acted.callId, report.outcome, report.output ?? null);
      // A call still waiting for a person stays open only when the attempt ended `held` for it; anything else unfinished did not happen.
      const suspended = input.outcome === "held";
      if (suspended) {
        db.prepare("UPDATE tool_calls SET outcome='held' WHERE attempt_id=? AND outcome='pending' AND EXISTS (SELECT 1 FROM approvals p WHERE p.id = tool_calls.approval_id AND p.state IN ('pending','approved'))").run(attempt.id);
        // Approved in the moment the runner gave up waiting: the call is still carried out, as for an approval that comes later.
        for (const held of db.prepare("SELECT c.id, c.tool, c.input_json, c.approval_id FROM tool_calls c JOIN approvals p ON p.id = c.approval_id WHERE c.attempt_id=? AND c.outcome='held' AND p.state='approved'").all(attempt.id) as Array<{ id: string; tool: string; input_json: string; approval_id: string }>) {
          queueAttempt(gov, { task, kind: "act", agent: attempt.agent, payload: { act: { callId: held.id, approvalId: held.approval_id, tool: held.tool, input: JSON.parse(held.input_json) as JsonValue } } });
        }
      } else expireApprovals(gov, { attemptId: attempt.id }, "The attempt ended before a person decided");
      // What is still unfinished is unknown when it may have happened (a lost report), and did not happen otherwise.
      endCalls(gov, attempt, "The attempt ended before the call finished", suspended ? "suspended" : "completed");
      append(db, {
        type: ATTEMPT_COMPLETED_EVENT, workspaceId: attempt.workspace_id, subject: `attempt:${attempt.id}`,
        payload: { taskId: task.id, outcome: input.outcome, runnerId, receipt: signed as unknown as JsonValue, signature, usage: input.usage }, actor: { kind: "runner", id: runnerId },
      });
      attemptEnded(gov, attempt.id);
    });
    return c.json({ accepted: true } satisfies CompleteResponse);
  });

  app.get(RUNNER_ROUTES.blob, async (c) => {
    const digest = c.req.param("digest");
    if (!isDigest(digest) || !mayFetch(gov, runnerOf(gov, c), digest)) throw new BrainError("NOT_FOUND", "No such stored content for this runner");
    const { bytes, stream } = await openArtifact(gov, digest);
    return new Response(stream, { headers: { "content-type": "application/octet-stream", "content-length": String(bytes) } });
  });

  governor.every("attempts.sweep", 5_000, () => sweepAttempts(gov));
}
