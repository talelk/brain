import { hostCapability, NO_SIZE, sandboxOf, speaks, steppedUp, TOOL_SANDBOX, type ModelRoute, type RunnerResources, type Size, type SnapshotManifest, type VerifyItem } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { payloadOf, replayOf, type AttemptRow, type TaskRow } from "../tasks/rows";
import { namedModel } from "../tasks/routing";
import { levelOf, modelsAt, type LeveledTask } from "./cleared";
import { routesAmong } from "./models";

/**
 * Where an attempt fits (docs/architecture.md section 6, "Placement" and "Resources"): what a runner must have to take it, what its sandbox
 * takes of a runner, and what the attempts a runner holds already take. A runner is never given an attempt that would pass what it may hold.
 */

/**
 * The longest work waits for room while smaller work passes it. After that a runner that could hold it takes nothing behind it, until what
 * it runs has made the room.
 */
export const STARVED_AFTER_MS = 10 * 60_000;
/** Whether an attempt has waited so long since it could start that nothing behind it may be given to a runner that could hold it. */
export const starved = (attempt: Pick<AttemptRow, "created_at_ms" | "available_at_ms">, now: number): boolean => now - Math.max(attempt.created_at_ms, attempt.available_at_ms) >= STARVED_AFTER_MS;

/** What a runner said it may hold; null for one that has not said hello since it was enrolled. */
export const resourcesOf = (stored: string): RunnerResources | null => { const said = JSON.parse(stored) as Partial<RunnerResources>; return said.sandbox ? (said as RunnerResources) : null; };

const smaller = (a: Size, b: Size): Size => ({ memoryMb: Math.min(a.memoryMb, b.memoryMb), cpuMillicores: Math.min(a.cpuMillicores, b.cpuMillicores) });
const larger = (a: Size, b: Size): Size => ({ memoryMb: Math.max(a.memoryMb, b.memoryMb), cpuMillicores: Math.max(a.cpuMillicores, b.cpuMillicores) });

/**
 * What an attempt reserves of a runner: its engine sandbox (the agent's, one size up once the sandbox ran out of memory), a tool sandbox for
 * an approved script call or a verification that runs a tool, and nothing for a call that runs in no sandbox (Brain's own, a host command).
 * Null when this runner can give it no more memory than it already ran out of.
 */
export function reservationOf(manifest: SnapshotManifest, attempt: Pick<AttemptRow, "agent" | "payload_json">, runner: RunnerResources): Size | null {
  const most = smaller(runner.sandbox, runner);
  const { act, verify, recovery } = payloadOf(attempt as AttemptRow);
  const scripted = (name: string): boolean => { const tool = manifest.tools[name]; return tool !== undefined && tool.runs !== "brain" && tool.host_command === undefined; };
  const toolSize = smaller(TOOL_SANDBOX, most);
  if (act) return scripted(act.tool) ? toolSize : NO_SIZE;
  const agent = manifest.agents[attempt.agent];
  const engine = (): Size | null => {
    if (!agent) return NO_SIZE;
    const asked = sandboxOf(agent, most);
    if (recovery?.over === undefined) return asked;
    return most.memoryMb > recovery.over ? steppedUp(asked, recovery.over, most) : null;
  };
  if (!verify) return engine();
  const commands = verify.items.some((item) => item.kind === "command") ? engine() : NO_SIZE;
  const tools = verify.items.some((item) => (item.kind === "tool" || item.kind === "proof") && scripted(item.tool)) ? toolSize : NO_SIZE;
  return commands && larger(commands, tools);
}

/** What the offered and running attempts of each runner hold, along `attempts_queue`. */
export const RESERVED = `SELECT runner_id AS runner, COALESCE(SUM(json_extract(payload_json, '$.reserve.memoryMb')), 0) AS memoryMb, COALESCE(SUM(json_extract(payload_json, '$.reserve.cpuMillicores')), 0) AS cpuMillicores
  FROM attempts WHERE state IN ('offered', 'running') GROUP BY runner_id`;

export function reservedByRunner(db: Db): Map<string, Size> {
  return new Map((db.prepare(RESERVED).all() as Array<Size & { runner: string }>).map(({ runner, memoryMb, cpuMillicores }) => [runner, { memoryMb, cpuMillicores }]));
}

/** What is left of a runner for another attempt. */
export const freeOf = (runner: Size, held: Size | undefined): Size => ({ memoryMb: runner.memoryMb - (held?.memoryMb ?? 0), cpuMillicores: runner.cpuMillicores - (held?.cpuMillicores ?? 0) });

/** What of a runner decides which attempts it may take. */
export interface Placeable { readonly capabilities: ReadonlySet<string>; readonly engines: ReadonlySet<string>; readonly domains: ReadonlySet<string> }
export const placeable = (runner: { capabilities: readonly string[]; engines: readonly string[]; domains: readonly string[] }): Placeable => ({ capabilities: new Set(runner.capabilities), engines: new Set(runner.engines), domains: new Set(runner.domains) });

/** Whether a runner of these trust domains takes the work of a workspace that names `domain`, or none. */
export const serves = (domains: ReadonlySet<string>, domain: string | undefined): boolean => (domain === undefined ? domains.size === 0 : domains.has(domain));

/**
 * What a runner lacks to take an attempt, or null when it can. First its trust domain (docs/model.md, "Trust domains"), read from `now`,
 * the workspace as it is now, so a tightening holds for queued work at once: a workspace that names one is served by the runners enrolled for it,
 * one that names none by the runners enrolled without any. Then one of the agent's engines, everything the agent's tools need, and
 * `native-tools` when the agent uses the engine's own. An `act` attempt runs one tool and no engine; a host command must be one the
 * runner's host offers. A check that runs verifications needs what its tools need and, for a command, a sandbox of one of the agent's
 * engines (`native-tools`); it calls no model.
 */
export function missing(gov: Gov, now: SnapshotManifest, manifest: SnapshotManifest, attempt: AttemptRow, task: LeveledTask & Pick<TaskRow, "created_by">, runner: Placeable): { what: "domain" | "agent" | "engine" | "capability"; name: string } | null {
  if (!serves(runner.domains, now.runner_domain)) return { what: "domain", name: now.runner_domain ?? "" };
  const agent = manifest.agents[attempt.agent];
  if (!agent) return { what: "agent", name: attempt.agent };
  // A replay makes no call of a tool, so nothing a tool needs is needed of its runner.
  const replayed = replayOf(task)?.name !== undefined;
  const lacks = (needs: readonly string[] | undefined): string | undefined => (needs ?? []).find((capability) => !runner.capabilities.has(capability));
  const act = payloadOf(attempt).act;
  const toolNeeds = (name: string): string[] => { const tool = manifest.tools[name]; return replayed ? [] : [...(tool?.needs ?? []), ...(tool?.host_command === undefined ? [] : [hostCapability(tool.host_command)])]; };
  if (act) return capability(lacks(toolNeeds(act.tool)));
  const verify = payloadOf(attempt).verify;
  if (verify) {
    const runsCommands = verify.items.some((item) => item.kind === "command");
    if (runsCommands && !agent.engine.some((engine) => runner.engines.has(engine))) return { what: "engine", name: agent.engine.join(" or ") };
    return capability(lacks([...(runsCommands ? ["native-tools"] : []), ...verifyTools(verify.items).flatMap(toolNeeds)]));
  }
  const { allowed } = modelsAt(gov, attempt.workspace_id, manifest, levelOf(gov, task, now), now);
  return agentLacks(manifest, agent, routesAmong(allowed, namedModel(agent, allowed)), runner, replayed);
}

/**
 * What a runner lacks to run an agent's own work: one of its engines that speaks a model API the workspace has, what its tools need and, for
 * the engine's own tools, `native-tools`. `replayed` work makes no call of a tool, so needs none of what they need.
 */
export function agentLacks(manifest: SnapshotManifest, agent: SnapshotManifest["agents"][string], routes: readonly ModelRoute[], runner: Placeable, replayed = false): { what: "engine" | "capability"; name: string } | null {
  const speaking = agent.engine.filter((engine) => speaks(engine, routes));
  // An agent none of whose engines speaks the model's API waits as unready (preflight.ts), not for a runner.
  const usable = speaking.length > 0 ? speaking : agent.engine;
  if (!usable.some((engine) => runner.engines.has(engine))) return { what: "engine", name: usable.join(" or ") };
  const needed = replayed ? [] : agent.tools.flatMap((name) => manifest.tools[name]?.needs ?? []);
  return capability(needed.find((name) => !runner.capabilities.has(name)) ?? (agent.native !== "none" && !runner.capabilities.has("native-tools") ? "native-tools" : undefined));
}
export const verifyTools = (items: readonly VerifyItem[]): string[] => items.flatMap((item) => (item.kind === "tool" || item.kind === "proof" ? [item.tool] : []));
const capability = (name: string | undefined): { what: "capability"; name: string } | null => (name === undefined ? null : { what: "capability", name });
