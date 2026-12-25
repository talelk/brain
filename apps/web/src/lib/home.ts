import { ASK_PLAY, SET_UP_PLAY } from "@brain/contracts/setup";
import { OPTIMIZE_PLAY } from "@brain/contracts/strategy";
import { wordsOf } from "@brain/contracts/words";
import type { OverviewGoal, SnapshotManifest, TaskSummary, WorkspaceSummary } from "@brain/contracts";
import { roleAtLeast } from "./model";

/** What Home works out from what the Governor answers (docs/model.md, "Where things are in the app"). Pure, so it is tested by itself. */

/** The most Plays Home suggests; the rest are behind "All Plays". */
export const SUGGESTED = 4;
/** The most goals Home shows as cards: of those under way, and of those that ended lately. */
const CARDS = 6;
const ENDED_CARDS = 4;

/**
 * Every Play of a workspace, the most useful to start first: those a person started here most recently, then the workspace's own, then each
 * pack's in the order `brain.toml` lists them, with `base` (which every other pack builds on) last. `set-up` is not among them: an admin
 * starts it from the composer's card; nor `ask`, which a question starts; nor `optimize`, Brain's own upkeep, which Insights starts.
 */
export function orderedPlays(snapshot: Pick<SnapshotManifest, "plays" | "packs">, recent: readonly Pick<TaskSummary, "play" | "createdAt" | "createdByName">[]): string[] {
  const names = Object.keys(snapshot.plays).filter((name) => name !== SET_UP_PLAY && name !== OPTIMIZE_PLAY && name !== ASK_PLAY);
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

/** The goals of Home apart: those under way, waiting ones included, and those that ended lately, each in the order given. One that waits for the person's own decision is said by the line above them and by the Inbox, and is no card. */
export function splitGoals<T extends Pick<OverviewGoal, "state" | "doing">>(goals: readonly T[]): { readonly ongoing: T[]; readonly ended: T[] } {
  const over = (goal: T): boolean => goal.state === "done" || goal.state === "failed" || goal.state === "stopped";
  return { ongoing: goals.filter((goal) => !over(goal) && !(goal.doing?.kind === "needs" && goal.doing.mine)).slice(0, CARDS), ended: goals.filter(over).slice(0, ENDED_CARDS) };
}

/** The words a person typed that a Play shares before it is offered, and how much of its title they must say. */
const SHARED = 2;
const OF_TITLE = 0.5;
/**
 * The Play that already does what a person is typing, if one clearly does: it shares two words or more with its title and description, and
 * at least half of its title's words (or three words in all). Several in the same words: the one that shares most.
 */
export function playFor(typed: string, plays: ReadonlyArray<{ readonly name: string; readonly title: string; readonly description: string }>): string | undefined {
  const words = wordsOf(typed);
  if (words.size < SHARED) return undefined;
  const found = plays.filter((play) => play.name !== SET_UP_PLAY && play.name !== OPTIMIZE_PLAY && play.name !== ASK_PLAY).map((play) => {
    const title = wordsOf(play.title);
    const all = new Set([...title, ...wordsOf(play.description)]);
    const shared = [...words].filter((word) => all.has(word)).length;
    const ofTitle = title.size === 0 ? 0 : [...title].filter((word) => words.has(word)).length / title.size;
    return { name: play.name, shared, fits: shared >= SHARED && (ofTitle >= OF_TITLE || shared > SHARED) };
  }).filter((play) => play.fits).sort((a, b) => b.shared - a.shared);
  return found[0]?.name;
}

/** The workspaces a person can start a goal in: active ones where they are at least a member. */
export const startable = <T extends Pick<WorkspaceSummary, "status" | "role">>(workspaces: readonly T[]): T[] =>
  workspaces.filter((workspace) => workspace.status === "active" && roleAtLeast(workspace.role, "member"));

/** The workspace Home starts goals in across all workspaces: the one chosen last in this browser, else the one the person last started a goal in, else the first. */
export function homeWorkspace<T extends Pick<WorkspaceSummary, "id" | "status" | "role">>(workspaces: readonly T[], last: string | undefined, startedIn?: string): T | undefined {
  const choices = startable(workspaces);
  return choices.find((workspace) => workspace.id === last) ?? choices.find((workspace) => workspace.id === startedIn) ?? choices[0];
}
