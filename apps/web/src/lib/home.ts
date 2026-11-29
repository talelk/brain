import type { Health, SnapshotManifest, TaskState, TaskSummary, WorkspaceSummary } from "@brain/contracts";
import { roleAtLeast } from "./model";

/** What Home works out from what the Governor answers (docs/model.md, "Where things are in the app"). Pure, so it is tested by itself. */

/** The most Plays Home suggests; the rest are behind "All Plays". */
export const SUGGESTED = 4;
/** The most goals Home shows as cards: of those under way, and of those that ended lately. */
const CARDS = 6;
const ENDED_CARDS = 4;

/**
 * Every Play of a workspace, the most useful to start first: those a person started here most recently, then the workspace's own, then each
 * pack's in the order `brain.toml` lists them, with `base` (which every other pack builds on) last.
 */
export function orderedPlays(snapshot: Pick<SnapshotManifest, "plays" | "packs">, recent: readonly Pick<TaskSummary, "play" | "createdAt" | "createdByName">[]): string[] {
  const names = Object.keys(snapshot.plays);
  const started = [...recent].filter((task) => task.play !== null && task.createdByName !== undefined).sort((a, b) => b.createdAt - a.createdAt).map((task) => task.play as string);
  const place = (name: string): number => {
    const source = snapshot.plays[name]?.source ?? "";
    if (source === "workspace") return -1;
    if (source === "base") return snapshot.packs.length + 1;
    const at = snapshot.packs.indexOf(source);
    return at < 0 ? snapshot.packs.length : at;
  };
  const rest = [...names].sort((a, b) => place(a) - place(b) || a.localeCompare(b));
  return [...new Set([...started.filter((name) => names.includes(name)), ...rest])];
}

/** The goals of Home apart: those under way, waiting ones included, and those that ended lately, each in the order given. */
export function splitGoals<T extends { readonly state: TaskState }>(goals: readonly T[]): { readonly ongoing: T[]; readonly ended: T[] } {
  const over = (goal: T): boolean => goal.state === "done" || goal.state === "failed" || goal.state === "stopped";
  return { ongoing: goals.filter((goal) => !over(goal)).slice(0, CARDS), ended: goals.filter(over).slice(0, ENDED_CARDS) };
}

/** What is wrong enough that work waits or the record is in doubt; each is one part of Home's single warning strip. */
export type Trouble = "runner" | "model" | "audit";
export function troublesOf(health: Pick<Health, "runners" | "models" | "audit">): Trouble[] {
  return [
    ...(health.runners.some((runner) => runner.online) ? [] : ["runner" as const]),
    ...(health.models.some((model) => !model.reachable) ? ["model" as const] : []),
    ...(health.audit.problem === null ? [] : ["audit" as const]),
  ];
}

/** The workspaces a person can start a goal in: active ones where they are at least a member. */
export const startable = <T extends Pick<WorkspaceSummary, "status" | "role">>(workspaces: readonly T[]): T[] =>
  workspaces.filter((workspace) => workspace.status === "active" && roleAtLeast(workspace.role, "member"));

/** The workspace Home starts goals in across all workspaces: the one used last, else the first. */
export function homeWorkspace<T extends Pick<WorkspaceSummary, "id" | "status" | "role">>(workspaces: readonly T[], last: string | undefined): T | undefined {
  const choices = startable(workspaces);
  return choices.find((workspace) => workspace.id === last) ?? choices[0];
}
