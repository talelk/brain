import { hostname } from "node:os";
import { join } from "node:path";
import { DEFAULT_SANDBOX, LEAST_SANDBOX, type RunnerResources, type Size } from "@brain/contracts";
import { ENGINE_NAMES } from "@brain/contracts/engines";
import { addressSetting, countSetting, StartRefusal } from "@brain/contracts/startup";
import { type Launcher, LauncherClient } from "./launcher-client";
import type { ApprovalWait } from "./tools/approval";

/** Everything a runner is configured with. `main.ts` reads it from the environment (`configFromEnv`); tests build it by hand. */
export interface RunnerConfig {
  readonly governorUrl: string;
  /** The runner's folder (docs/architecture.md section 8): its key and credential, cached blobs, repository mirrors and attempt folders. */
  readonly stateDir: string;
  /** The name this runner enrols under. */
  readonly name: string;
  /** The one-use enrolment token; needed only until the runner holds a credential. */
  readonly enrollToken?: string;
  /** The plain capability names the operator declares (`bash`, `python3`, `curl`, `docker`). `native-tools` is never declared: the runner states it itself. */
  readonly capabilities: readonly string[];
  readonly engines: readonly string[];
  /** Engines the fixture stands in for, so that agents written for them run with no model. Only where `engines` has `fixture`. */
  readonly fixtureFor?: readonly string[];
  readonly slots: number;
  /** How long one engine session may run: one slice of the work. A goal that limits its active time may give an attempt less. */
  readonly attemptTimeoutMs: number;
  /** How long a stopping runner gives what it runs to save and yield. */
  readonly drainMs: number;
  /** The most one engine sandbox may use; an offer says how much of it an attempt gets. */
  readonly sandbox: Size;
  /** What the runner may hold at once; left out, room for a full sandbox in every slot. */
  readonly capacity?: Size;
  /**
   * How long an engine that cannot end between two turns is given to finish once its call waits for a person, before it is ended where it
   * is and its slot freed; two minutes when unset. Tests shorten it.
   */
  readonly heldGraceMs?: number;
  /** The trusted launcher. Without one, Pi and Claude run in the runner with their own tools off, an ACP agent does not run, and no tool script or host command runs. */
  readonly launcher?: Launcher;
  /** Transport seam for the Governor client; tests hand in a Governor that runs in the same process. */
  readonly transport?: typeof fetch;
  /** The least time between two save points taken at turn boundaries; a minute when unset. Tests shorten it. */
  readonly savepointEveryMs?: number;
  /** How often a running attempt renews its lease; a test setting. */
  readonly renewEveryMs?: number;
  /** The clock and length of the approval wait; tests shorten it or move the clock by hand. */
  readonly approval?: ApprovalWait;
  /** TEST ONLY: with no launcher, run tool scripts and project setup commands directly on this host. `configFromEnv` never sets it. */
  readonly unsandboxedForTests?: boolean;
}

/** What a runner says it may hold: its capacity, and the most one sandbox of it gets, which is never more than that. */
export function resourcesOf(cfg: Pick<RunnerConfig, "slots" | "sandbox" | "capacity">): RunnerResources {
  const capacity = cfg.capacity ?? { memoryMb: cfg.slots * cfg.sandbox.memoryMb, cpuMillicores: cfg.slots * cfg.sandbox.cpuMillicores };
  return { ...capacity, sandbox: { memoryMb: Math.min(cfg.sandbox.memoryMb, capacity.memoryMb), cpuMillicores: Math.min(cfg.sandbox.cpuMillicores, capacity.cpuMillicores) } };
}

/** The sandbox an attempt is given: what its offer reserves, within what this runner gives one and what the launcher takes. */
export function sandboxSize(cfg: Pick<RunnerConfig, "slots" | "sandbox" | "capacity">, reserve: Size): Size {
  const most = resourcesOf(cfg).sandbox;
  return { memoryMb: Math.max(LEAST_SANDBOX.memoryMb, Math.min(reserve.memoryMb, most.memoryMb)), cpuMillicores: Math.max(LEAST_SANDBOX.cpuMillicores, Math.min(reserve.cpuMillicores, most.cpuMillicores)) };
}

/** The runner's configuration from its environment; the variables are listed in docs/environment.md (packages/contracts/src/env.ts). */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const list = (name: string, fallback: string): string[] => (env[name] ?? fallback).split(",").map((entry) => entry.trim()).filter(Boolean);
  const positive = (name: string, fallback: number): number => countSetting(env, name, fallback);
  const engines = (name: string, fallback: string): string[] => {
    const named = list(name, fallback);
    const unknown = named.find((engine) => engine !== "fixture" && !ENGINE_NAMES.includes(engine));
    if (unknown !== undefined) throw new StartRefusal(`${name} names "${unknown}", which no runner knows`, `name engines among fixture, ${ENGINE_NAMES.join(", ")}, comma-separated.`);
    return named;
  };
  const socket = env["BRAIN_LAUNCHER_SOCKET"];
  const slots = positive("BRAIN_RUNNER_SLOTS", 1);
  const sandbox = { cpuMillicores: positive("BRAIN_RUNNER_SANDBOX_CPU_MILLICORES", DEFAULT_SANDBOX.cpuMillicores), memoryMb: positive("BRAIN_RUNNER_SANDBOX_MEMORY_MB", DEFAULT_SANDBOX.memoryMb) };
  return {
    governorUrl: addressSetting(env, "BRAIN_GOVERNOR_URL") ?? "http://127.0.0.1:3100",
    stateDir: env["BRAIN_RUNNER_STATE_DIR"] ?? join(process.cwd(), ".runner-state"),
    name: env["BRAIN_RUNNER_NAME"] ?? hostname(),
    ...(env["BRAIN_RUNNER_ENROLL_TOKEN"] ? { enrollToken: env["BRAIN_RUNNER_ENROLL_TOKEN"] } : {}),
    capabilities: list("BRAIN_RUNNER_CAPABILITIES", "bash"),
    engines: engines("BRAIN_RUNNER_ENGINES", "fixture"),
    ...(env["BRAIN_RUNNER_FIXTURE_FOR"] ? { fixtureFor: engines("BRAIN_RUNNER_FIXTURE_FOR", "") } : {}),
    slots,
    attemptTimeoutMs: positive("BRAIN_RUNNER_ATTEMPT_TIMEOUT_SECONDS", 3600) * 1000,
    drainMs: positive("BRAIN_RUNNER_DRAIN_SECONDS", 90) * 1000,
    sandbox,
    capacity: { memoryMb: positive("BRAIN_RUNNER_MEMORY_MB", slots * sandbox.memoryMb), cpuMillicores: positive("BRAIN_RUNNER_CPU_MILLICORES", slots * sandbox.cpuMillicores) },
    ...(socket ? { launcher: new LauncherClient(socket, env) } : {}),
  };
}
