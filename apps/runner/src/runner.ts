import { HOST_CAPABILITY, hostCapability, type RunnerState } from "@brain/contracts";
import { StartRefusal } from "@brain/contracts/startup";
import { join } from "node:path";
import { type AttemptContext, runAttempt } from "./attempt";
import { clearStaleLocks, sweepCaches } from "./cache";
import { resourcesOf, type RunnerConfig } from "./config";
import type { AbortCause } from "./engines/run";
import { Yields } from "./engines/yields";
import { callWithinMs } from "./tools/calls";
import { brokenLibraries } from "./engines/library";
import { ENGINE_SANDBOX_IMAGE } from "./engines/sandboxed";
import { createEngine, engineHosting, nativeToolsAllowed } from "./engines/select";
import { GovernorClient, GovernorError } from "./governor-client";
import { loadOrCreateKeys, readCredential, type RunnerKeys, signNonce, writeCredential } from "./keys";

/** The reason a request did not get through, as one short phrase: the error code of the connection (ECONNREFUSED, ETIMEDOUT) before its message. */
function causeOf(error: unknown): string {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return error instanceof Error ? error.message : String(error);
}

/** What stopped a runner connecting, as what to do about it; `enrolled` says whether it already had a credential. Any other error stays as it is. */
export function connectRefusal(cfg: Pick<RunnerConfig, "governorUrl" | "stateDir">, enrolled: boolean, error: unknown): unknown {
  // A TypeError of the code's own is no failure to reach anyone: only the one `fetch` throws is.
  const away = isUnreachable(error) && !(error instanceof TypeError && error.message !== "fetch failed");
  if (away) return new StartRefusal(`the Governor at ${cfg.governorUrl} does not answer (${causeOf(error)})`, "check that it runs and that BRAIN_GOVERNOR_URL names it, then start the runner again.", { cause: error });
  if (!(error instanceof GovernorError)) return error;
  if (error.status === 404) return new StartRefusal(`nothing at ${cfg.governorUrl} answers as a Brain Governor`, "set BRAIN_GOVERNOR_URL to the address of the Governor.", { cause: error });
  if (error.status !== 401 && error.status !== 403) return error;
  return enrolled
    ? new StartRefusal(`the Governor at ${cfg.governorUrl} does not accept this runner: it was removed there, or the Governor's data was replaced`, `delete ${join(cfg.stateDir, "credential")}, then start the runner once with BRAIN_RUNNER_ENROLL_TOKEN set to a new token (Health, in Brain, makes one).`, { cause: error })
    : new StartRefusal(`the Governor at ${cfg.governorUrl} refused the enrolment token: it is wrong, used or older than 15 minutes`, "make a new one on Brain's Health screen and set BRAIN_RUNNER_ENROLL_TOKEN to it.", { cause: error });
}

/** The Governor being unreachable, told once: one line when it begins, one when it ends, and the pause between tries grows meanwhile. */
export class Outage {
  private since: number | undefined;
  private failures = 0;
  constructor(private readonly governorUrl: string, private readonly nowMs: () => number = Date.now, private readonly write: (line: string) => void = console.error) {}
  /** What went wrong, from where; logged only when it is the first failure of an outage. Returns how long to wait before trying again. */
  failed(source: string, error: unknown, attemptId?: string): number {
    this.failures++;
    if (this.since === undefined) {
      this.since = this.nowMs();
      this.write(`runner ${source} failed: ${causeOf(error)} at ${this.governorUrl}${attemptId ? ` (attempt ${attemptId})` : ""}; retrying with backoff`);
    }
    return Math.min(30_000, 3000 * 2 ** Math.min(this.failures - 1, 4));
  }
  /** A request got through. */
  ok(): void {
    if (this.since !== undefined) this.write(`runner reconnected after ${Math.round((this.nowMs() - this.since) / 1000)} s`);
    this.since = undefined;
    this.failures = 0;
  }
}

const RUNNER_VERSION = "brain-runner/0.1.0";
/** The capability a runner states itself, never the operator: an agent's native tools can run here. */
const NATIVE_TOOLS = "native-tools";
const SWEEP_EVERY_MS = 6 * 3_600_000;
/** What of the drain time is kept for ending the sessions that reached no turn boundary: their save point and completion. At most a quarter of it. */
const DRAIN_MARGIN_MS = 15_000;
/** How long attempts stopped at once are given to clear their folders. */
const STOP_GRACE_MS = 5_000;

/**
 * A runner: one enrolled identity, its session with the Governor, and the attempts it runs. `Runner.connect` enrols on the first start
 * (a one-use token and the runner's public key), then proves the key by signing a challenge and says hello. `run` keeps the session
 * alive, heartbeats and claims work in as many loops as the runner has slots; `runOnce` claims and runs a single attempt, which is how a
 * test drives a runner step by step. A runner that is stopping drains first: it claims nothing more and asks what runs to save and yield.
 */
export class Runner {
  /** `callMs`, of an `act` attempt: how long its one call and the report of it may take. */
  private readonly running = new Map<string, { readonly abort: AbortController; readonly yields: Yields; readonly ended: Promise<unknown>; readonly callMs?: number }>();
  private draining = false;
  private sessionExpiresAt = 0;
  private heartbeatMs = 15_000;
  private sweptAt = 0;
  private sandboxAvailable = false;
  private readonly outage: Outage;
  private readonly failedAttempts = new WeakMap<object, string>();
  private readonly unavailable = new Map<string, string>();

  private constructor(readonly cfg: RunnerConfig, readonly client: GovernorClient, private readonly keys: RunnerKeys, readonly runnerId: string) { this.outage = new Outage(cfg.governorUrl); }

  static async connect(cfg: RunnerConfig): Promise<Runner> {
    const keys = loadOrCreateKeys(cfg.stateDir);
    clearStaleLocks(cfg.stateDir);
    const client = new GovernorClient({ governorUrl: cfg.governorUrl, blobDir: join(cfg.stateDir, "blobs"), ...(cfg.transport ? { transport: cfg.transport } : {}) });
    let runnerId = readCredential(cfg.stateDir);
    if (!runnerId) {
      if (!cfg.enrollToken) throw new StartRefusal("this runner is not enrolled yet", "start it once with BRAIN_RUNNER_ENROLL_TOKEN set to a token from Brain's Health screen.");
      runnerId = (await client.enroll({ token: cfg.enrollToken, name: cfg.name, publicKeyPem: keys.publicKeyPem })).runnerId;
      writeCredential(cfg.stateDir, runnerId);
    }
    const runner = new Runner(cfg, client, keys, runnerId);
    await runner.hello();
    client.reauthenticate = () => runner.hello();
    return runner;
  }

  /** What the launcher offers right now: engine sandboxes (it answers, with Docker up and the engine image built) and the host commands its operator declared. */
  private async probeLauncher(): Promise<{ sandbox: boolean; hostCommands: readonly string[] }> {
    const none = { sandbox: false, hostCommands: [] };
    if (!this.cfg.launcher) return none;
    try { const health = await this.cfg.launcher.health(); return { sandbox: health.docker && !health.missingImages.includes(ENGINE_SANDBOX_IMAGE), hostCommands: health.hostCommands ?? [] }; } catch { return none; }
  }

  /**
   * What the runner tells the Governor it is: the engines that can start here, the operator's capabilities, `native-tools` when at
   * least one of those engines can be given its own tools (it runs sandboxed, or it is the fixture), and one `host:<name>` for each host
   * command the launcher offers.
   */
  private async state(): Promise<RunnerState> {
    const launcher = await this.probeLauncher();
    this.sandboxAvailable = launcher.sandbox;
    const engines: string[] = [];
    for (const id of this.cfg.engines) {
      const hosting = engineHosting(id, this.sandboxAvailable);
      // An engine that runs in a sandbox is in the sandbox image; one that runs here is asked whether it can start.
      if (hosting === "sandboxed") { if (createEngine(id) !== undefined) engines.push(id); continue; }
      if (hosting === "unavailable") continue;
      const probe = await createEngine(id)?.probe().catch(() => undefined);
      if (probe?.ready === true) engines.push(id);
      this.sayUnavailable(id, probe?.why);
    }
    const native = engines.some((id) => nativeToolsAllowed(engineHosting(id, this.sandboxAvailable)));
    // The fixture answers for the engines it stands in for: the Governor offers this runner the agents written for them.
    if (engines.includes("fixture")) engines.push(...(this.cfg.fixtureFor ?? []).filter((id) => !engines.includes(id)));
    const declared = this.cfg.capabilities.filter((name) => name !== NATIVE_TOOLS && !name.startsWith(HOST_CAPABILITY));
    // The Governor takes at most a hundred capabilities: a longer list of host commands is cut rather than refused with the whole heartbeat.
    const capabilities = [...new Set([...declared, ...(native ? [NATIVE_TOOLS] : []), ...launcher.hostCommands.map(hostCapability)])].slice(0, 100);
    return { capabilities, engines, slots: this.cfg.slots, freeSlots: this.draining ? 0 : Math.max(0, this.cfg.slots - this.running.size), version: RUNNER_VERSION, resources: resourcesOf(this.cfg) };
  }

  /** One line when an engine this runner was given cannot start here, and again only when why it cannot changes. */
  private sayUnavailable(engine: string, why: string | undefined): void {
    if (this.unavailable.get(engine) === why) return;
    if (why === undefined) { this.unavailable.delete(engine); return; }
    this.unavailable.set(engine, why);
    console.error(`runner engine ${engine} is unavailable: ${why}`);
  }

  /** Proves the enrolled key by challenge and takes a new session token. Running attempts keep running: only the token changes. */
  async hello(): Promise<void> {
    const challenge = await this.client.challenge({ runnerId: this.runnerId });
    const session = await this.client.hello({ ...(await this.state()), runnerId: this.runnerId, challengeId: challenge.challengeId, signature: signNonce(challenge.nonce, this.keys.privateKeyPem) });
    this.client.setToken(session.sessionToken);
    this.sessionExpiresAt = session.expiresAt;
    this.heartbeatMs = Math.max(1000, session.heartbeatMs);
  }

  /** One heartbeat: what the runner is and runs; the attempts the Governor names in its answer are stopped. */
  async heartbeat(): Promise<void> {
    // What the runner keeps between attempts is a cache, forgotten after a week, and only while nothing runs.
    if (this.running.size === 0 && Date.now() - this.sweptAt > SWEEP_EVERY_MS) { this.sweptAt = Date.now(); sweepCaches(this.cfg.stateDir); }
    // The session is renewed well before it ends, so no request of a running attempt meets an expired token.
    if (Date.now() > this.sessionExpiresAt - Math.max(60_000, this.heartbeatMs * 3)) await this.hello();
    const answer = await this.client.heartbeat({ ...(await this.state()), running: [...this.running.keys()] });
    for (const attemptId of answer.stop) this.running.get(attemptId)?.abort.abort("stopped" satisfies AbortCause);
  }

  /** Claims one attempt and runs it to its end. False when there was no work. */
  async runOnce(): Promise<boolean> {
    if (this.draining) return false;
    const { offer } = await this.client.claim({ freeSlots: Math.max(0, this.cfg.slots - this.running.size) });
    if (!offer) return false;
    // The same attempt offered to this runner again, before its earlier run noticed its lease was lost: that run ends first, as both use one folder.
    const earlier = this.running.get(offer.attemptId);
    if (earlier) { earlier.abort.abort("lease" satisfies AbortCause); await earlier.ended; }
    const abort = new AbortController();
    const context: AttemptContext = { cfg: this.cfg, client: this.client, privateKeyPem: this.keys.privateKeyPem, sandboxAvailable: this.sandboxAvailable };
    const yields = new Yields();
    // Claimed while the runner began to drain: it is given back at once.
    if (this.draining) yields.ask("drain");
    const run = runAttempt(context, offer, abort, yields);
    const tool = offer.act && offer.tools.find((one) => one.name === offer.act?.tool);
    const callMs = tool ? callWithinMs(tool) : undefined;
    const entry = { abort, yields, ended: run.catch(() => undefined), ...(callMs === undefined ? {} : { callMs }) };
    this.running.set(offer.attemptId, entry);
    const broken = brokenLibraries();
    try { await run; }
    catch (error) { if (typeof error === "object" && error !== null) this.failedAttempts.set(error, offer.attemptId); throw error; }
    finally { if (this.running.get(offer.attemptId) === entry) this.running.delete(offer.attemptId); }
    // An engine whose library did not load in this attempt is said to be gone at once, before the work is offered here again.
    if (brokenLibraries() > broken) await this.heartbeat();
    return true;
  }

  /** Claims nothing more and asks every running attempt to yield; one that reaches no turn boundary in time is ended where it is. */
  private drain(): void {
    this.draining = true;
    for (const { yields } of this.running.values()) yields.ask("drain");
    const wait = this.cfg.drainMs - Math.min(DRAIN_MARGIN_MS, this.cfg.drainMs / 4);
    setTimeout(() => { for (const { yields } of this.running.values()) yields.force("drain"); }, wait).unref();
  }

  /** Resolves once no approved call is being carried out: a stop does not cut one off, which would leave it unknown, while it is within its own time. */
  private async callsOver(): Promise<void> {
    const calls = [...this.running.values()].flatMap(({ callMs, yields, ended }) => { const within = callMs ?? yields.busyForMs; return within === undefined ? [] : [{ within, ended }]; });
    if (calls.length === 0) return;
    await Promise.race([Promise.all(calls.map((call) => call.ended)), new Promise<void>((resolve) => setTimeout(resolve, Math.max(...calls.map((call) => call.within))).unref())]);
  }

  /**
   * Heartbeats and claims until it is told to stop. `drain` stops claiming and lets what runs save and yield; `run` returns once it has, or
   * after the drain time and the end of any approved call then running. `now` stops what runs at once and says nothing more about it: the
   * Governor takes it back when its lease runs out.
   */
  async run(drain: AbortSignal, now: AbortSignal = new AbortController().signal): Promise<void> {
    const claiming = AbortSignal.any([drain, now]);
    const over = new AbortController();
    const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => { if (signal.aborted) { resolve(); return; } const timer = setTimeout(done, ms); function done(): void { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); } signal.addEventListener("abort", done, { once: true }); });
    const beat = async (): Promise<void> => {
      const stopped = AbortSignal.any([over.signal, now]);
      while (!stopped.aborted) {
        let wait = this.heartbeatMs;
        try { await this.heartbeat(); this.outage.ok(); }
        catch (error) {
          if (isUnreachable(error)) wait = Math.max(wait, this.outage.failed("heartbeat", error));
          else if (!(error instanceof GovernorError && error.status === 401)) console.error(`runner heartbeat failed: ${causeOf(error)}`);
        }
        await pause(wait, stopped);
      }
    };
    const slot = async (): Promise<void> => {
      while (!claiming.aborted) {
        try { const worked = await this.runOnce(); this.outage.ok(); if (!worked) await pause(2000, claiming); }
        catch (error) {
          if (isUnreachable(error)) await pause(this.outage.failed("attempt", error, typeof error === "object" && error !== null ? this.failedAttempts.get(error) : undefined), claiming);
          else { console.error(`runner attempt failed: ${error instanceof Error ? error.message : String(error)}`); await pause(3000, claiming); }
        }
      }
    };
    const gone = new Promise<void>((resolve) => {
      const drains = (): void => { this.drain(); setTimeout(() => void this.callsOver().then(resolve), this.cfg.drainMs).unref(); };
      const stops = (): void => {
        this.draining = true;
        for (const attempt of this.running.values()) attempt.abort.abort("lease" satisfies AbortCause);
        setTimeout(resolve, STOP_GRACE_MS).unref();
      };
      if (drain.aborted) drains(); else drain.addEventListener("abort", drains, { once: true });
      if (now.aborted) stops(); else now.addEventListener("abort", stops, { once: true });
    });
    const slots = Promise.all(Array.from({ length: this.cfg.slots }, () => slot()));
    await Promise.race([Promise.all([beat(), slots.then(() => over.abort())]), gone]);
    over.abort();
  }
}

/** A request that never reached the Governor (a refused or dropped connection, a timeout) rather than one it answered. */
const isUnreachable = (error: unknown): boolean => !(error instanceof GovernorError) && error instanceof Error && (error.name === "TypeError" || error.name === "TimeoutError" || error.name === "AbortError" || /fetch failed|ECONN|ETIMEDOUT/u.test(causeOf(error)));
