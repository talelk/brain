import { domainDigest, similar, slugify, wordsOf, type SnapshotManifest, type Suggestion, SET_UP_PLAY } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { activeManifest } from "../workspace/store";
import { offsetAt } from "./zone";

/**
 * Suggestions (docs/model.md, "Suggestions"): what the history of a workspace shows is worth saving, found with no model. The same goal typed
 * again and again is worth a Play; a Play started by hand at the same weekday and hour is worth a schedule. Worked out at most every ten
 * minutes for a workspace and kept in memory.
 */
const DAY_MS = 86_400_000;
const FRESH_FOR_MS = 10 * 60_000;
/** The goals read of one workspace: the newest that ended well in these days. */
const GOAL_DAYS = 30;
const GOALS_READ = 500;
const REPEATS = 3;
/** How far back a weekly habit is looked for, and the weeks of them it takes. */
const HABIT_DAYS = 42;
const HABIT_WEEKS = 3;
const STEPS = 12;

interface Typed { readonly id: string; readonly title: string; readonly goal: string; readonly agent: string | null }
/** A person's goal is no Play when a Play already says it: its title, what it is for or what a step is asked. */
function covered(manifest: SnapshotManifest, words: ReadonlySet<string>): boolean {
  return Object.values(manifest.plays).some((play) => [play.title, play.description, ...play.step.map((step) => step.goal ?? "")].some((text) => text !== "" && similar(words, wordsOf(text))));
}

/** The steps of a goal's latest successful run: the sub-tasks its plan made, or the goal itself when it was one agent's work. */
function stepsOf(db: Db, goal: Typed, manifest: SnapshotManifest): Extract<Suggestion, { kind: "make-play" }>["steps"] {
  const rows = db.prepare("SELECT id, title, goal, agent FROM tasks WHERE parent_id=? AND agent IS NOT NULL AND state='done' ORDER BY position, rowid LIMIT ?").all(goal.id, STEPS) as Array<Typed & { agent: string }>;
  const made = rows.length > 0 ? rows : goal.agent === null ? [] : [{ ...goal, title: goal.agent, agent: goal.agent }];
  // An agent the workspace no longer has cannot be a step of a Play.
  if (made.length === 0 || made.some((row) => !manifest.agents[row.agent as string])) return [];
  const ids = new Map<string, string>();
  return made.map((row) => {
    const base = slugify(row.title).slice(0, 40).replace(/-+$/u, "") || "step";
    let id = base;
    for (let n = 2; [...ids.values()].includes(id); n += 1) id = `${base}-${n}`;
    ids.set(row.id, id);
    const after = (db.prepare("SELECT waits_for AS id FROM task_deps WHERE task_id=?").all(row.id) as Array<{ id: string }>).flatMap((dep) => ids.get(dep.id) ?? []);
    return { id, agent: row.agent as string, goal: row.goal, after };
  });
}

/** The same goal, typed three times or more: grouped by their words, read along `tasks_workspace_finished`. */
function playsWorthMaking(db: Db, workspaceId: string, manifest: SnapshotManifest, now: number): Suggestion[] {
  const goals = db.prepare(`SELECT id, title, goal, agent FROM tasks INDEXED BY tasks_workspace_finished WHERE workspace_id=? AND finished_at_ms >= ? AND parent_id IS NULL AND play IS NULL AND state='done'
    AND created_by NOT LIKE 'heal:%' AND created_by NOT LIKE 'learn:%' AND created_by NOT LIKE 'eval:%' AND created_by NOT LIKE 'trigger:%' ORDER BY finished_at_ms DESC, rowid DESC LIMIT ?`).all(workspaceId, now - GOAL_DAYS * DAY_MS, GOALS_READ) as Typed[];
  // Newest first, so a group's first goal is its latest run and the words that stand for it.
  const groups: Array<{ words: ReadonlySet<string>; goals: Typed[] }> = [];
  for (const goal of goals) {
    const words = wordsOf(goal.goal);
    if (words.size === 0) continue;
    const group = groups.find((one) => similar(one.words, words));
    if (group) group.goals.push(goal);
    else groups.push({ words, goals: [goal] });
  }
  return groups.filter((group) => group.goals.length >= REPEATS && !covered(manifest, group.words)).sort((a, b) => b.goals.length - a.goals.length).flatMap((group): Suggestion[] => {
    const latest = group.goals[0] as Typed;
    const oldest = group.goals.at(-1) as Typed;
    const steps = stepsOf(db, latest, manifest);
    if (steps.length === 0) return [];
    // Named by the words of its oldest run, so that a dismissal holds while more of the same are typed.
    const id = `make-play:${workspaceId}:${domainDigest("brain:suggestion:v1", [...wordsOf(oldest.goal)].sort()).slice(-16)}`;
    return [{ id, kind: "make-play", workspaceId, title: latest.title, count: group.goals.length, lastTaskId: latest.id, goals: [...new Set(group.goals.map((goal) => goal.goal))].slice(0, 3).map((goal) => goal.slice(0, 2000)), steps }];
  });
}

/** A Play started by hand at the same weekday and hour in three different weeks, which has no trigger and needs no input. */
function habits(db: Db, workspaceId: string, manifest: SnapshotManifest, now: number): Suggestion[] {
  const starts = db.prepare(`SELECT play, created_at_ms AS at FROM tasks INDEXED BY tasks_workspace_created WHERE workspace_id=? AND created_at_ms >= ? AND parent_id IS NULL AND play IS NOT NULL
    AND instr(created_by, ':') = 0 ORDER BY created_at_ms DESC LIMIT ?`).all(workspaceId, now - HABIT_DAYS * DAY_MS, GOALS_READ) as Array<{ play: string; at: number }>;
  const slots = new Map<string, { play: string; weekday: number; hour: number; weeks: Set<number> }>();
  for (const start of starts) {
    const local = new Date(start.at + offsetAt(manifest.timezone, start.at));
    const [weekday, hour] = [local.getUTCDay(), local.getUTCHours()];
    const key = `${start.play}\n${weekday}\n${hour}`;
    const slot = slots.get(key) ?? { play: start.play, weekday, hour, weeks: new Set<number>() };
    // Starts of one day count once: the habit is of weeks.
    slot.weeks.add(Math.floor((local.getTime() / DAY_MS - weekday) / 7));
    slots.set(key, slot);
  }
  const taken = new Set<string>();
  return [...slots.values()].sort((a, b) => b.weeks.size - a.weeks.size).flatMap((slot): Suggestion[] => {
    const play = manifest.plays[slot.play];
    if (slot.weeks.size < HABIT_WEEKS || taken.has(slot.play) || !play || play.trigger || slot.play === SET_UP_PLAY || Object.values(play.inputs).some((input) => input.required)) return [];
    taken.add(slot.play);
    const cron = `0 ${slot.hour} * * ${slot.weekday}`;
    return [{ id: `schedule:${workspaceId}:${slot.play}:${cron}`, kind: "schedule", workspaceId, play: slot.play, title: play.title, count: slot.weeks.size, cron, timezone: manifest.timezone }];
  });
}

const kept = new WeakMap<Gov, Map<string, { at: number; digest: string; suggestions: Suggestion[] }>>();

/** The most workspaces one answer looks at anew, so that an administrator of many never waits for all of them at once. */
const ANEW = 3;

/** The suggestions of these workspaces, each named with its snapshot; what is not looked at anew this time stands as it was last found. */
export function suggestionsFor(gov: Gov, workspaces: ReadonlyArray<{ readonly id: string; readonly digest: string }>, now: number): Suggestion[] {
  const left = { anew: ANEW };
  const looked = (id: string): number => kept.get(gov)?.get(id)?.at ?? 0;
  // Those looked at longest ago are looked at first, so that every workspace has its turn.
  const found = new Map([...workspaces].sort((a, b) => looked(a.id) - looked(b.id)).map((workspace) => [workspace.id, suggestionsOf(gov, workspace.id, workspace.digest, now, left)]));
  return workspaces.flatMap((workspace) => found.get(workspace.id) ?? []);
}

/** The suggestions of one workspace, most frequent first; found anew when its files changed, else at most every ten minutes. */
function suggestionsOf(gov: Gov, workspaceId: string, digest: string, now: number, left: { anew: number }): Suggestion[] {
  const known = kept.get(gov) ?? new Map<string, { at: number; digest: string; suggestions: Suggestion[] }>();
  kept.set(gov, known);
  let found = known.get(workspaceId);
  if (!found || found.digest !== digest || now - found.at >= FRESH_FOR_MS) {
    if (left.anew === 0) return found?.digest === digest ? found.suggestions : [];
    left.anew -= 1;
    const manifest = activeManifest(gov, workspaceId);
    const suggestions = [...playsWorthMaking(gov.db, workspaceId, manifest, now), ...habits(gov.db, workspaceId, manifest, now)].sort((a, b) => b.count - a.count);
    known.set(workspaceId, (found = { at: now, digest, suggestions }));
  }
  return found.suggestions;
}
