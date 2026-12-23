import { NO_SIZE, sandboxOf, steppedUp, TOOL_SANDBOX, type RunnerResources, type Size, type SnapshotManifest } from "@brain/contracts";
import type { Db } from "../db";
import { payloadOf, type AttemptRow } from "../tasks/rows";

/**
 * Where an attempt fits (docs/architecture.md section 6, "Resources"): what its sandbox takes of a runner, and what the attempts a runner
 * holds already take. A runner is never given an attempt that would pass what it may hold.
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
