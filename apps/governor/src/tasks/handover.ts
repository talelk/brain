import { BrainError, type Actor, type SnapshotManifest, type Task } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { BRAINS_OWN } from "../tools/repeats";
import { mayStart, PERSON_STARTER, startRefusal } from "./starters";
import { lostChanges } from "../trust/retention";
import { manifestOf } from "../workspace/store";
import { fitting } from "./decide";
import { closeAttempt, reviveTask } from "./orchestrator";
import { markCarried, openCalls } from "./reconcile";
import { declaredNeeds, dropOpen } from "./replan";
import { askToYield } from "./steer";
import { needOf, NOTE_FROM_BRAIN, taskOf, TERMINAL, writeNote, type AttemptRow, type TaskRow } from "./rows";
import { ACTIVE_ATTEMPT } from "./states";
import { agentCapsOf, setState } from "./store";

/**
 * Handing a task to another agent (docs/model.md, "Handing work to another agent"). The new agent goes on from the work the task left, in the
 * same round and with its own tools and limits; what the goal used stays the goal's. An agent that lacks what the task needs is refused.
 */

const WRITE_FILES = "files.write";

/** Whether a task is one agent's work that may go to another: it has started, it is not done, and nothing is under it. */
function handoverOpen(db: Db, task: TaskRow): boolean {
  return task.agent !== null && task.candidates_json === null && task.state !== "done" && db.prepare("SELECT 1 FROM tasks WHERE parent_id=? LIMIT 1").get(task.id) === undefined
    && db.prepare("SELECT 1 FROM attempts WHERE task_id=? LIMIT 1").get(task.id) !== undefined;
}
/** Whether trying a task that ended again would go on without changes retention forgot, as a retry refuses to. */
const forgotten = (db: Db, task: TaskRow): boolean => (task.state === "failed" || task.state === "stopped") && lostChanges(db, task.root_id);
const FORGOTTEN = "its saved changes to the projects were forgotten, as the workspace's retention says. Start it again as a new goal";

/**
 * What a task needs of whoever does it: what its plan declared, the tools it already asked to change something with, and writing files when
 * its work changed a project or its agent left files.
 */
function neededBy(gov: Gov, task: TaskRow): string[] {
  const { db } = gov;
  const manifest = manifestOf(gov, task.snapshot_digest);
  const called = (db.prepare("SELECT DISTINCT tool FROM tool_calls WHERE task_id=? AND effect != 'read'").all(task.id) as Array<{ tool: string }>).map((call) => call.tool).filter((tool) => manifest.tools[tool]);
  const wrote = (db.prepare(`SELECT a.agent, json_array_length(a.payload_json, '$.changed') AS changed, EXISTS (SELECT 1 FROM artifact_links l WHERE l.attempt_id = a.id AND l.kind='output') AS files FROM attempts a WHERE a.task_id=? AND a.kind='work'`)
    .all(task.id) as Array<{ agent: string; changed: number | null; files: number }>).some((work) => (work.changed ?? 0) > 0 || (work.files === 1 && manifest.agents[work.agent]?.native === "all"));
  return [...new Set([...(declaredNeeds(db, task.root_id).get(task.title) ?? []), ...called, ...(wrote ? [WRITE_FILES] : [])])];
}

/** The agents that may be given work: Brain's own are started by Brain and take no other. */
const takers = (manifest: SnapshotManifest, current: string | null): ReturnType<typeof agentCapsOf> => new Map([...agentCapsOf(manifest)].filter(([name]) => name === current || (!BRAINS_OWN.includes(name) && mayStart(manifest.agents, name, PERSON_STARTER))));

/** The agents a task may be handed to, each with what it lacks of what the task needs; null for a task that cannot be handed over. */
export function handoverOf(gov: Gov, task: TaskRow): Task["handover"] {
  if (!handoverOpen(gov.db, task) || forgotten(gov.db, task) || (task.parent_id !== null && TERMINAL.includes(taskOf(gov.db, task.root_id).state))) return null;
  const agents = takers(manifestOf(gov, task.snapshot_digest), task.agent);
  const needs = neededBy(gov, task);
  return { agents: [...agents.keys()].filter((name) => name !== task.agent).sort().map((name) => ({ name, lacks: [...fitting(agents, name, needs).lacking] })) };
}

/** Hands a task to another agent, which goes on with it; refused in words when it may not or cannot. */
export function handOver(gov: Gov, task: TaskRow, agent: string, by: string, actor: Actor): void {
  const { db } = gov;
  const manifest = manifestOf(gov, task.snapshot_digest);
  if (!manifest.agents[agent]) throw new BrainError("INVALID_INPUT", `There is no agent ${agent}`, [{ path: "agent", message: "not an agent of the workspace as this task was created on it" }]);
  if (task.agent === agent) throw new BrainError("CONFLICT", `"${task.title}" is ${agent}'s already`);
  const refused = startRefusal(manifest.agents, agent, PERSON_STARTER);
  if (refused !== undefined) throw new BrainError("CONFLICT", refused);
  if (BRAINS_OWN.includes(agent)) throw new BrainError("CONFLICT", `${agent} is one of Brain's own agents: it is started by Brain and takes no other work`);
  if (forgotten(db, task)) throw new BrainError("CONFLICT", `"${task.title}" cannot be handed over: ${FORGOTTEN}`);
  if (!handoverOpen(db, task)) throw new BrainError("CONFLICT", `"${task.title}" cannot be handed over: only a task one agent does, started, not done and with no tasks under it`);
  if (task.parent_id !== null && TERMINAL.includes(taskOf(db, task.root_id).state)) throw new BrainError("CONFLICT", "The goal has ended: try it again first");
  const { lacking, owners } = fitting(takers(manifest, task.agent), agent, neededBy(gov, task));
  if (lacking.length > 0) throw new BrainError("CONFLICT", `"${task.title}" cannot go to ${agent}: it lacks ${lacking.join(", ")}, which the task needs: ${owners}`);
  const from = task.agent as string;
  db.prepare("UPDATE tasks SET agent=?, updated_at_ms=?, version=version+1 WHERE id=?").run(agent, gov.clock.nowMs(), task.id);
  // What is queued carries the old agent, and a check or a judgement under way is of its work; an approved call is made as approved.
  for (const attempt of db.prepare(`SELECT * FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} AND (kind IN ('check','judge') OR (kind='work' AND state='queued'))`).all(task.id) as AttemptRow[]) {
    closeAttempt(gov, attempt, "stopped", { reason: "stopped", detail: `The task was handed to ${agent}`, infrastructure: false });
  }
  askToYield(db, task.id, "handoff");
  dropOpen(gov, task.id, `The task was handed to ${agent}`);
  markCarried(gov, task, "task.handed_over", { from, to: agent, title: task.title }, actor);
  writeNote(gov, task, NOTE_FROM_BRAIN, null, `${by} handed "${task.title}" from ${from} to ${agent}. ${agent} goes on from the work ${from} left.`);
  const now = taskOf(db, task.id);
  if (now.state === "failed" || now.state === "stopped") return reviveTask(gov, now, actor);
  // An unknown call is settled first, and a checkpoint of the goal waits for its answer; both then go on with the new agent.
  const need = needOf(now);
  if (openCalls(db, now.id).length > 0 || need?.kind === "checkpoint") return;
  const under = db.prepare(`SELECT 1 FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} LIMIT 1`).get(now.id) !== undefined;
  if (now.state === "needs_you" || (now.state === "running" && !under)) setState(gov, now, "ready", {}, actor);
}
