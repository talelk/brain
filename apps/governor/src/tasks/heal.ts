import { OPTIMIZE_PLAY, SET_UP_PLAY, type Actor, type ApprovalSubject, type AttemptFailure, type SnapshotManifest } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { currentText } from "../tools/fix";
import { hiddenValue, hiderOf } from "../tools/hider";
import { outcomeSaid } from "../tools/schema";
import { activeManifest, getWorkspace } from "../workspace/store";
import { startRefusal } from "./starters";
import { fixesOf, isReplay, taskOf, type TaskRow, NOTE_FROM_BRAIN, writeNote } from "./rows";
import { insertTask } from "./store";
import { utcDay } from "../ids";
import { learnedBy } from "./learn";
import { revertedBy } from "./optimize";
import { readArtifact } from "../trust/artifacts";

/**
 * Healing (docs/model.md, "When a task fails"): a task that failed all its attempts gets one goal, run by `workspace-healer`, that finds why and proposes a fix.
 * A task that fails again after a fix of that goal was applied gets another, which is told what did not help. The goal's `created_by` is
 * `heal:<failed task id>`, which is all that links the two.
 */
export const HEAL = "heal:";
const HEALER = "workspace-healer";
/** The id of the task a heal task heals; undefined for any other task. */
export const healedBy = (task: Pick<TaskRow, "created_by">): string | undefined => (task.created_by.startsWith(HEAL) ? task.created_by.slice(HEAL.length) : undefined);

/** The most heal goals one task gets, each after the fix of the one before did not help. */
const HEALS_PER_TASK = 3;

export const cut = (value: string | null, max: number): string => (value === null ? "" : value.length <= max ? value : `${value.slice(0, max)} [cut: ${value.length - max} more characters]`);
const FILE_MAX = 6000;
const TOTAL_MAX = 40_000;

/** What is written on the failed task's goal when no heal task is started, so a person knows why. */
export function note(gov: Gov, failed: TaskRow, text: string): void {
  // The same words once: a task that fails again for the same reason does not write them again.
  if (gov.db.prepare("SELECT 1 FROM notes WHERE root_id=? AND author=? AND text=?").get(failed.root_id, NOTE_FROM_BRAIN, text)) return;
  writeNote(gov, failed, NOTE_FROM_BRAIN, null, text);
  append(gov.db, { type: "task.noted", workspaceId: failed.workspace_id, subject: `task:${failed.id}`, payload: { rootId: failed.root_id, author: "Brain" }, actor: SYSTEM });
}

export interface Row { readonly [column: string]: string | number | null }

/** A task's title for people: a step nobody titled is named by its id, read as words. */
export const inWords = (title: string, stepId: string | null): string => (title === stepId ? title.replace(/[-_]+/gu, " ").replace(/^./u, (first) => first.toUpperCase()) : title);

const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";

/** The tasks of a goal, one line each, `marked` named beside it. */
export function chainOf(gov: Gov, rootId: string, marked?: { readonly id: string; readonly said: string }, hidden = hiderOf(gov)): string {
  return (gov.db.prepare(`${TREE} SELECT t.id, t.workspace_id, t.title, t.agent, t.state, t.result FROM tasks t WHERE t.id IN (SELECT id FROM tree) ORDER BY t.rowid LIMIT 40`).all(rootId) as Row[])
    .map((row) => {
      const hide = (text: string): string => hidden(row["workspace_id"] as string, text);
      return `- ${row["id"] as string} "${hide(row["title"] as string)}" agent ${(row["agent"] as string | null) ?? "none"}, ${row["state"] as string}${marked !== undefined && row["id"] === marked.id ? ` (${marked.said})` : ""}${row["result"] ? `: ${cut(hide(row["result"] as string), 300)}` : ""}`;
    }).join("\n");
}

/**
 * What a task and everything under it did, for the agent that looks into it: its latest attempts, calls and checks, and which agents and
 * tools they involve. The workspace's secrets leave every recorded value before it is cut.
 */
export function recordOf(gov: Gov, taskId: string, most: { readonly attempts: number; readonly calls: number; readonly checks: number }, hidden = hiderOf(gov)): { readonly attempts: string; readonly calls: string; readonly checks: string; readonly agents: string[]; readonly tools: string[] } {
  const { db } = gov;
  const { workspace_id: workspaceId } = taskOf(db, taskId);
  const hide = (text: string): string => hidden(workspaceId, text);
  /** A recorded JSON text with the secrets taken out of its values, as a value is written: escaped text would hide one. */
  const shown = (text: string | null): string | null => (text === null ? null : JSON.stringify(hiddenValue(JSON.parse(text) as unknown, hide)));
  const below = (db.prepare(`${TREE} SELECT id FROM tree`).all(taskId) as Array<{ id: string }>).map((row) => row.id);
  const marks = below.map(() => "?").join(",");
  const attempts = (db.prepare(`SELECT id, task_id, kind, agent, state, round, failure_json, result FROM attempts WHERE task_id IN (${marks}) ORDER BY rowid DESC LIMIT ${most.attempts}`).all(...below) as Row[]).reverse();
  const calls = (db.prepare(`SELECT tool, effect, outcome, input_json, output_json FROM tool_calls WHERE task_id IN (${marks}) ORDER BY rowid DESC LIMIT ${most.calls}`).all(...below) as Row[]).reverse();
  const checks = db.prepare(`SELECT round, by_id, pass, findings FROM checks WHERE task_id IN (${marks}) ORDER BY id DESC LIMIT ${most.checks}`).all(...below) as Row[];
  return {
    attempts: attempts.map((row) => {
      const failure = row["failure_json"] ? (JSON.parse(row["failure_json"] as string) as AttemptFailure) : undefined;
      return `- ${row["id"] as string} ${row["kind"] as string} by ${row["agent"] as string} on task ${row["task_id"] as string}, ${row["state"] as string}${failure ? `, failure ${failure.reason}${failure.infrastructure ? " (infrastructure)" : ""}: ${cut(hide(failure.detail), 1500)}` : ""}${row["result"] ? `\n  said: ${cut(hide(row["result"] as string), 800)}` : ""}`;
    }).join("\n") || "none",
    calls: calls.map((row) => `- ${row["tool"] as string} (${row["effect"] as string}) ${outcomeSaid(row["outcome"] as string, row["output_json"] as string | null)}\n  input: ${cut(shown(row["input_json"] as string), 800)}\n  output: ${cut(shown(row["output_json"] as string | null), 1500)}`).join("\n") || "none",
    checks: checks.map((row) => `- round ${row["round"] as number} by ${row["by_id"] as string}: ${row["pass"] === 1 ? "passed" : "failed"}: ${cut(hide(row["findings"] as string), 1000)}`).join("\n") || "none",
    agents: [...new Set(attempts.map((row) => row["agent"] as string))],
    tools: [...new Set(calls.map((row) => row["tool"] as string))],
  };
}

/** The current text of the workspace files named, cut to what the evidence may hold. */
export function filesOf(gov: Gov, workspaceId: string, manifest: SnapshotManifest, paths: readonly string[]): string {
  const slug = getWorkspace(gov.db, workspaceId).slug;
  let budget = TOTAL_MAX;
  const files: string[] = [];
  for (const path of [...new Set(paths)]) {
    const content = currentText(gov, slug, manifest, path);
    if (content === undefined || budget <= 0) continue;
    const shown = cut(content, Math.min(FILE_MAX, budget));
    budget -= shown.length;
    files.push(`### ${path}${shown !== content ? " (CUT: do not rewrite this file; ask a person instead)" : ""}\n\`\`\`\n${shown}\n\`\`\``);
  }
  return `## The workspace files involved, as they are now\n${files.join("\n\n")}`;
}

/** The files of the agents named and of the tools named, as a manifest holds them. */
export const pathsOf = (manifest: SnapshotManifest, agents: readonly string[], tools: readonly string[]): string[] => [
  ...agents.filter((name) => manifest.agents[name]).flatMap((name) => [`agents/${name}/agent.toml`, `agents/${name}/prompt.md`]),
  ...tools.filter((name) => manifest.tools[name]).flatMap((name) => [`tools/${name}/tool.toml`, ...(manifest.tools[name]?.files ?? []).map((file) => `tools/${name}/${file.path}`)]),
];

/** The fixes of earlier heals of a task that did not help, with what each changed. */
function failedFixes(gov: Gov, failed: TaskRow): string {
  const said = fixesOf(gov.db, failed.id).filter((fix) => fix.outcome === "failed").map((fix) => {
    const row = gov.db.prepare("SELECT subject_json AS subject FROM approvals WHERE id=?").get(fix.approvalId) as { subject: string } | undefined;
    const subject = row ? (JSON.parse(row.subject) as ApprovalSubject) : undefined;
    const input = (subject?.input ?? {}) as { message?: string; why?: string };
    const patch = subject?.patchDigest === undefined ? "" : new TextDecoder().decode(readArtifact(gov, subject.patchDigest));
    return `### ${cut(input.message ?? "A change", 200)} (commit ${fix.commit.slice(0, 12)})\nReason given: ${cut(input.why ?? "", 800)}\n\`\`\`diff\n${cut(patch, FILE_MAX)}\n\`\`\``;
  });
  return said.length === 0 ? "" : `## Fixes already applied that did not help\nThe task failed again after each of these. Do not propose the same change again: find what they missed, or ask a person.\n\n${said.join("\n\n")}\n\n`;
}

/** The evidence of a failure: the chain, every attempt, every call, every check, and the files of the agents, tools and Play involved. */
function evidenceOf(gov: Gov, failed: TaskRow, manifest: SnapshotManifest): string {
  const root = taskOf(gov.db, failed.root_id);
  const hidden = hiderOf(gov);
  const hide = (text: string | null): string | null => (text === null ? null : hidden(failed.workspace_id, text));
  const record = recordOf(gov, failed.id, { attempts: 12, calls: 20, checks: 6 }, hidden);
  const lines = [
    `## The failed task\nid ${failed.id}, "${hide(failed.title)}", agent ${failed.agent ?? "none"}, round ${failed.round}, Play ${root.play ?? "none"}${failed.step_id ? `, step ${failed.step_id}` : ""}\nGoal:\n${cut(hide(failed.goal), 4000)}\nHow it ended: ${cut(hide(failed.result), 1500)}`,
    `## The goal's tasks\n${chainOf(gov, root.id, { id: failed.id, said: "THE FAILED TASK" }, hidden)}`,
    `## Attempts, oldest first\n${record.attempts}`,
    `## Tool calls, oldest first\n${record.calls}`,
    `## Checks\n${record.checks}`,
  ];
  // The files the failure may come from: the agents that attempted, their tools that were called, the Play, and brain.toml.
  const paths = [
    "brain.toml", ...(root.play && manifest.plays[root.play] ? [`plays/${root.play}.toml`] : []),
    ...pathsOf(manifest, [...new Set([...(failed.agent ? [failed.agent] : []), ...record.agents])], record.tools),
  ];
  return `${failedFixes(gov, failed)}${lines.join("\n\n")}\n\n${filesOf(gov, failed.workspace_id, manifest, paths)}`;
}

/**
 * Whether a task that failed may be looked into: never looked into before, or the fix of its latest heal goal was applied and did not help,
 * up to `HEALS_PER_TASK`.
 */
function mayHeal(gov: Gov, failed: TaskRow): boolean {
  const heals = gov.db.prepare("SELECT id FROM tasks INDEXED BY tasks_created_by WHERE created_by=? AND parent_id IS NULL ORDER BY rowid").all(`${HEAL}${failed.id}`) as Array<{ id: string }>;
  if (heals.length === 0) return true;
  const fix = fixesOf(gov.db, failed.id).at(-1);
  return heals.length < HEALS_PER_TASK && fix?.outcome === "failed" && fix.heal === heals.at(-1)!.id;
}

/**
 * Called in the transaction that failed a task. Starts its heal task, unless healing is off or the workspace has no healer, the task is itself a heal or learning
 * task or was healed (`mayHeal`), the day's heal tasks are used up, or only infrastructure failed it (the failed task's goal says so).
 */
export function healFailed(gov: Gov, failed: TaskRow): void {
  const { db } = gov;
  // A replay that fails is the answer an evaluation asked for: nothing is looked into.
  const root = taskOf(db, failed.root_id);
  // A set-up is an admin's own conversation about the files, and a goal of the optimizer proposes changes of its own: a healer proposing
  // others beside them would not help.
  if (isReplay(failed) || healedBy(root) !== undefined || learnedBy(root) !== undefined || revertedBy(root) !== undefined || root.play === SET_UP_PLAY || root.play === OPTIMIZE_PLAY || !mayHeal(gov, failed)) return;
  const workspace = getWorkspace(db, failed.workspace_id);
  const active = activeManifest(gov, workspace.id);
  if (active.healing.mode === "off" || !active.agents[HEALER]) return;
  const refused = startRefusal(active.agents, HEALER, "heal");
  if (refused !== undefined) return note(gov, failed, `"${failed.title}" was not analysed: ${refused}.`);
  // An attempt that ended held may carry the limit that ended its task's work.
  const failures = (db.prepare("SELECT failure_json FROM attempts WHERE task_id=? AND (state='failed' OR (state='held' AND failure_json IS NOT NULL))").all(failed.id) as Array<{ failure_json: string | null }>).map((row) => (row.failure_json ? (JSON.parse(row.failure_json) as AttemptFailure) : undefined));
  if (failures.length > 0 && failures.every((failure) => failure?.infrastructure === true)) return note(gov, failed, `"${failed.title}" failed only for infrastructure reasons (${failures.at(-1)?.reason ?? "runner"}: ${cut(failures.at(-1)?.detail ?? "", 300)}); no change of the workspace would help, so it was not analysed. Try it again once the cause is gone.`);
  const today = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE workspace_id=? AND parent_id IS NULL AND created_by LIKE 'heal:%' AND created_at_ms>=?").get(workspace.id, Date.parse(utcDay(gov.clock.nowMs()))) as { n: number };
  if (active.healing.per_day > 0 && today.n >= active.healing.per_day) return note(gov, failed, `"${failed.title}" was not analysed: the workspace already started ${active.healing.per_day} heal tasks today (healing.per_day in brain.toml).`);
  insertTask(gov, SYSTEM, {
    workspaceId: workspace.id, parent: null, snapshotDigest: workspace.snapshotDigest, title: healTitle(root, failed).slice(0, 200), agent: HEALER, state: "ready", createdBy: `${HEAL}${failed.id}`,
    goal: `The task "${hiderOf(gov)(workspace.id, failed.title)}" (id ${failed.id}) failed all its attempts. Find the cause of the repeated failure and either propose a fix with workspace.fix (task: "${failed.id}") or ask a person with task.ask. A task that is retried or healed runs on the workspace snapshot recorded when the task started, unless workspace.fix moved it; the files below are the workspace as it is now, so an older snapshot may have differed (for example a task started before the workspace had a model).\n\n${evidenceOf(gov, failed, active)}`,
  });
}

/** "Heal: Import · Weekly report": the failed task as people call it, with its goal where it is a step nobody titled that the goal's name does not say. */
function healTitle(root: TaskRow, failed: TaskRow): string {
  const task = inWords(failed.title, failed.step_id);
  const goal = failed.title === failed.step_id && root.id !== failed.id && root.title.toLowerCase() !== task.toLowerCase() ? ` · ${root.title}` : "";
  return `Heal: ${task}${goal}`;
}

/**
 * A heal task that waits for a person (a question, an approval) ends when the task it heals is `done`, whatever made it so (a retry, a person, a fix that came
 * from elsewhere): there is nothing left to find. One that is working finishes by itself. Looks at the heal goals among `goals` (a heal goal counts
 * against the budget of the goal it heals, so the two are looked at together) and returns how many it stopped. `stopTask` is the orchestrator's,
 * which ends a goal and everything under it.
 */
export function closeHealed(gov: Gov, goals: readonly string[], stopTask: (gov: Gov, task: TaskRow, actor: Actor) => number): number {
  const { db } = gov;
  const heals = db.prepare(`SELECT h.* FROM json_each(?) j CROSS JOIN tasks h ON h.id = j.value WHERE h.parent_id IS NULL AND h.created_by GLOB '${HEAL}*' AND h.state = 'needs_you'
    AND EXISTS (SELECT 1 FROM tasks f WHERE f.id = substr(h.created_by, ${HEAL.length + 1}) AND f.state='done')`).all(JSON.stringify(goals)) as TaskRow[];
  for (const heal of heals) {
    stopTask(gov, heal, SYSTEM);
    append(db, { type: "task.heal-closed", workspaceId: heal.workspace_id, subject: `task:${heal.id}`, payload: { healed: healedBy(heal) ?? null }, actor: SYSTEM });
  }
  return heals.length;
}
