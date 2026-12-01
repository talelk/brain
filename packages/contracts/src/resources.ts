/**
 * What an attempt reserves of its runner (docs/model.md, "Where work runs"): the memory and CPU of its sandbox. This file runs in a
 * browser: it takes nothing.
 */
export interface Size { readonly memoryMb: number; readonly cpuMillicores: number }

/** What a runner may hold at once (`memoryMb`, `cpuMillicores`), and the most one sandbox of it gets. */
export interface RunnerResources extends Size { readonly sandbox: Size }

/** The most memory the Governor should hold resident while idle, in MB (docs/resources.json, which a test holds to it): what Health compares it with. */
export const GOVERNOR_MEMORY_BUDGET_MB = 150;

export const PROFILES = ["light", "standard", "build"] as const;
export type Profile = (typeof PROFILES)[number];
/** The two sizes Brain names; `build` is the most the runner gives a sandbox. */
export const PROFILE_SIZES: Readonly<Record<Exclude<Profile, "build">, Size>> = { light: { memoryMb: 512, cpuMillicores: 500 }, standard: { memoryMb: 1024, cpuMillicores: 1000 } };
/** The most an engine sandbox gets when its runner says nothing (`BRAIN_RUNNER_SANDBOX_MEMORY_MB`, `BRAIN_RUNNER_SANDBOX_CPU_MILLICORES`). */
export const DEFAULT_SANDBOX: Size = { memoryMb: 4096, cpuMillicores: 2000 };
/** A tool sandbox, whatever the agent (the launcher fixes it). */
export const TOOL_SANDBOX: Size = PROFILE_SIZES.standard;
/** An attempt that runs no sandbox. */
export const NO_SIZE: Size = { memoryMb: 0, cpuMillicores: 0 };
/** The least the launcher takes for a sandbox. */
export const LEAST_SANDBOX: Size = { memoryMb: 128, cpuMillicores: 100 };

/** `[resources]` of an `agent.toml`: a profile, or memory and CPU of its own. */
export interface AgentResources { readonly profile?: Profile | undefined; readonly memory_mb?: number | undefined; readonly cpus?: number | undefined }
export interface Sized { readonly native: "none" | "read" | "all"; readonly resources?: AgentResources | undefined }

/** The profile of an agent that names none, from the engine's own tools it uses. */
export const profileOfNative = (native: Sized["native"]): Profile => (native === "none" ? "light" : native === "read" ? "standard" : "build");

const profileSize = (profile: Profile, most: Size): Size => (profile === "build" ? most : PROFILE_SIZES[profile]);
const within = (size: Size, most: Size): Size => ({ memoryMb: Math.min(size.memoryMb, most.memoryMb), cpuMillicores: Math.min(size.cpuMillicores, most.cpuMillicores) });

/** What an agent's engine sandbox gets on a runner whose sandboxes get `most` at the most. */
export function sandboxOf(agent: Sized, most: Size): Size {
  const { profile, memory_mb: memory, cpus } = agent.resources ?? {};
  const base = profileSize(profile ?? profileOfNative(agent.native), most);
  return within({ memoryMb: memory ?? base.memoryMb, cpuMillicores: cpus === undefined ? base.cpuMillicores : Math.round(cpus * 1000) }, most);
}

/**
 * A sandbox that ran out of `over` MB is given the next size up, once: the smallest of the named sizes, or else the runner's most, that
 * holds more. The size itself when this runner has none that does.
 */
export function steppedUp(size: Size, over: number, most: Size): Size {
  const next = [PROFILE_SIZES.light, PROFILE_SIZES.standard, most].find((candidate) => candidate.memoryMb > over && candidate.memoryMb <= most.memoryMb);
  return next ? within({ memoryMb: next.memoryMb, cpuMillicores: Math.max(size.cpuMillicores, next.cpuMillicores) }, most) : within(size, most);
}

/** Whether `size` fits in what is `free`. */
export const fits = (size: Size, free: Size): boolean => size.memoryMb <= free.memoryMb && size.cpuMillicores <= free.cpuMillicores;
