import { domainDigest, wordsOf, type SnapshotManifest } from "@brain/contracts";
import { tx, type Db } from "../db";
import type { Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { SYSTEM } from "../events";
import { hiddenValue, hiderOf } from "../tools/hider";
import { leavesCallsOpen } from "../trust/proof";
import { BRAINS_OWN } from "../tools/repeats";
import { activeManifest, getWorkspace } from "../workspace/store";
import { chainOf, cut, note, filesOf, pathsOf, recordOf, type Row } from "./heal";
import { startRefusal } from "./starters";
import { taskOf, type TaskRow } from "./rows";
import { insertTask, queueAttempt } from "./store";
import { utcDay } from "../ids";

/**
 * Learning from success (docs/model.md, "When a goal succeeds"): a goal that succeeded at the first try after much work gets one goal, run by
 * `distiller`, that writes down how it was done as a skill an admin approves. Code alone decides whether a goal qualifies. The learning goal's
 * `created_by` is `learn:<goal id>`, and its inputs name the agent that did most of the work and a key of that agent and the goal's words, so
 * that the same job is learned from once.
 */
export const LEARN = "learn:";
const DISTILLER = "distiller";
/** The fewest tool and native calls a goal made for how it was done to be worth writing down. */
const LEARN_MIN_CALLS = 15;
const NATIVE_SHOWN = 60;

/** The id of the goal a learning goal learns from; undefined for any other task. */
export const learnedBy = (task: Pick<TaskRow, "created_by">): string | undefined => (task.created_by.startsWith(LEARN) ? task.created_by.slice(LEARN.length) : undefined);
/** The agent whose way of working a learning goal writes down. */
export const learnerOf = (goal: Pick<TaskRow, "inputs_json">): string => (JSON.parse(goal.inputs_json ?? "{}") as { learn?: { agent?: string } }).learn?.agent ?? "";

const TREE = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";

/**
 * Whether a goal succeeded at the first try and by itself: no check failed, nothing failed,
 * was stopped, waived or rejected, and no person changed its course. What it was to do outside must have been done (`leavesCallsOpen`).
 */
function firstTime(db: Db, rootId: string): boolean {
  const found = db.prepare(`${TREE} SELECT
    EXISTS (SELECT 1 FROM tree CROSS JOIN checks c ON c.task_id = tree.id WHERE c.pass = 1) AS checked,
    EXISTS (SELECT 1 FROM tree CROSS JOIN checks c ON c.task_id = tree.id WHERE c.pass = 0) OR
    EXISTS (SELECT 1 FROM tree CROSS JOIN events e ON e.subject = 'task:' || tree.id WHERE e.type IN ('task.failed','task.stopped','task.edited','task.instructed','task.replanned','task.handed_over','task.waived','task.sampled')) OR
    EXISTS (SELECT 1 FROM tree CROSS JOIN approvals p ON p.task_id = tree.id WHERE p.state = 'rejected') OR
    EXISTS (SELECT 1 FROM tree CROSS JOIN attempts a ON a.task_id = tree.id WHERE a.state = 'failed' AND NOT COALESCE(json_extract(a.failure_json, '$.infrastructure'), 0)) AS corrected`).get(rootId) as { checked: number; corrected: number };
  return found.checked === 1 && found.corrected === 0 && !leavesCallsOpen(db, rootId);
}

/** The calls that went through for each agent's work attempts of a goal, workspace tools and engine's own together: one that failed is no work to learn. */
function callsOfGoal(db: Db, rootId: string): { readonly total: number; readonly agents: ReadonlyArray<{ readonly agent: string; readonly calls: number }> } {
  const agents = db.prepare(`${TREE} SELECT a.agent, SUM(
      (SELECT COUNT(*) FROM tool_calls c WHERE c.attempt_id = a.id AND c.outcome = 'succeeded') + (SELECT COUNT(*) FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind = 'native.result' AND json_extract(e.body_json, '$.ok'))) AS calls
    FROM tree CROSS JOIN attempts a ON a.task_id = tree.id WHERE a.kind IN ('work', 'act') GROUP BY a.agent ORDER BY calls DESC, a.agent`).all(rootId) as Array<{ agent: string; calls: number }>;
  return { total: agents.reduce((sum, one) => sum + one.calls, 0), agents };
}

/** What the distiller reads: the goal, its tasks, what was called and checked, and the agent's and the skills' files as they are now. */
function evidenceOf(gov: Gov, root: TaskRow, agent: string, manifest: SnapshotManifest): string {
  const hidden = hiderOf(gov);
  // Secrets leave every value before it is cut: the goal is read by a model, and what it writes down may be committed.
  const hide = <T>(value: T): T => hiddenValue(value, (text) => hidden(root.workspace_id, text));
  const record = recordOf(gov, root.id, { attempts: 12, calls: 40, checks: 8 }, hidden);
  const native = (gov.db.prepare(`${TREE} SELECT e.body_json AS body FROM tree CROSS JOIN attempts a ON a.task_id = tree.id CROSS JOIN attempt_events e ON e.attempt_id = a.id AND e.kind = 'native.call'
    WHERE a.kind = 'work' ORDER BY a.rowid, e.seq LIMIT ${NATIVE_SHOWN}`).all(root.id) as Row[]).map((row) => {
    const call = JSON.parse(row["body"] as string) as { name?: string; input?: unknown };
    return `- ${call.name ?? "?"} ${cut(JSON.stringify(hide(call.input ?? null)), 300)}`;
  });
  const skills = Object.entries(manifest.skills ?? {}).map(([name, skill]) => `- ${name}: ${cut(skill.description, 300)}`);
  const lines = [
    `## The goal\nid ${root.id}, "${hide(root.title)}", Play ${root.play ?? "none"}\n${cut(hide(root.goal), 4000)}\nResult: ${cut(hide(root.result), 1500)}`,
    `## Its tasks\n${chainOf(gov, root.id, undefined, hidden)}`,
    `## Workspace tool calls, oldest first\n${record.calls}`,
    `## The engine's own tool calls, oldest first\n${native.join("\n") || "none"}`,
    `## Checks\n${record.checks}`,
    `## The skills the workspace has\n${skills.join("\n") || "none"}`,
  ];
  return `${lines.join("\n\n")}\n\n${filesOf(gov, root.workspace_id, manifest, pathsOf(manifest, [agent], record.tools))}`;
}

function learn(gov: Gov, rootId: string): void {
  const { db } = gov;
  const root = taskOf(db, rootId);
  // What Brain started itself, a replay among it, teaches nothing here.
  if (root.state !== "done" || /^(?:heal|learn|eval|revert):/u.test(root.created_by)) return;
  const workspace = getWorkspace(db, root.workspace_id);
  if (workspace.status !== "active") return;
  const active = activeManifest(gov, workspace.id);
  if (active.learning.mode === "off" || !active.agents[DISTILLER] || !firstTime(db, rootId)) return;
  const refused = startRefusal(active.agents, DISTILLER, "learn");
  if (refused !== undefined) return note(gov, root, `"${root.title}" was not learned from: ${refused}.`);
  const calls = callsOfGoal(db, rootId);
  if (calls.total < LEARN_MIN_CALLS) return;
  // The platform's upkeep is Brain's own, however well it went. Otherwise, the busiest agent that can read the skill it would be given.
  if (calls.agents.some((one) => BRAINS_OWN.includes(one.agent))) return;
  const agent = calls.agents.find((one) => active.agents[one.agent] !== undefined && active.agents[one.agent]!.native !== "none")?.agent;
  if (agent === undefined) return;
  const key = domainDigest("brain:learn:v1", { agent, words: [...wordsOf(root.goal)].sort() });
  const earlier = "FROM tasks INDEXED BY tasks_created_by WHERE created_by >= 'learn:' AND created_by < 'learn;' AND parent_id IS NULL AND workspace_id=?";
  if (db.prepare(`SELECT 1 ${earlier} AND json_extract(inputs_json, '$.learn.key')=?`).get(workspace.id, key)) return;
  const today = db.prepare(`SELECT COUNT(*) AS n ${earlier} AND created_at_ms>=?`).get(workspace.id, Date.parse(utcDay(gov.clock.nowMs()))) as { n: number };
  if (active.learning.per_day > 0 && today.n >= active.learning.per_day) return;
  const goal = insertTask(gov, SYSTEM, {
    workspaceId: workspace.id, parent: null, snapshotDigest: workspace.snapshotDigest, title: `Learn: ${root.title}`.slice(0, 200), agent: DISTILLER, state: "ready", createdBy: `${LEARN}${root.id}`,
    inputs: { learn: { agent, key } },
    goal: `The goal "${hiderOf(gov)(workspace.id, root.title)}" (id ${root.id}) succeeded at the first try: every check passed, nobody corrected it, and it made ${calls.total} calls. If how it was done would help the next goal like it, write it down as a skill and propose it with workspace.fix: skills/<name>/SKILL.md (frontmatter name and description, then the procedure) and, so that ${agent} reads it, ${agent}'s skills list in agents/${agent}/agent.toml with the name added and every other line as it is. If nothing here is worth keeping (a one-off, or a skill the workspace has already says it), say so and stop.\n\n${evidenceOf(gov, root, agent, active)}`,
  });
  queueAttempt(gov, { task: goal, kind: "work", agent: DISTILLER });
}

/** Looks at a goal that was just done, in the transaction that ended it. Learning never keeps a goal from ending: what fails here is logged. */
export function learnFrom(gov: Gov, rootId: string): void {
  try { tx(gov.db, () => learn(gov, rootId)); }
  catch (error) { log("error", "learn.failed", { taskId: rootId, ...errorFields(error) }); }
}
