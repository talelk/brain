import { BrainError, SET_UP_AGENT, SET_UP_PLAY, SET_UP_REVISIONS, type Role } from "@brain/contracts";
import { accessOf } from "../access";
import { isTokenId } from "../auth/tokens";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { revertedBy } from "./optimize";
import { taskOf, type TaskRow } from "./store";

/**
 * Setting a workspace up in plain words (docs/model.md, "Setting up in plain words"): a goal of the Play `set-up`, whose agent
 * `workspace-builder` proposes a change of the workspace's files that an admin approves. Only an admin starts one, steers it or answers it.
 */
export const isSetUp = (db: Db, task: Pick<TaskRow, "root_id">): boolean => taskOf(db, task.root_id).play === SET_UP_PLAY;

/** Refuses anyone but a person who administers the workspace: a member's or a token's words would direct what writes the workspace's files. */
export function onlyAdminSetsUp(role: Role | undefined, actorId: string): void {
  if (role !== "admin" || isTokenId(actorId)) throw new BrainError("FORBIDDEN", "Only an admin sets a workspace up: ask one to start or steer this goal");
}

/**
 * Whether a task may propose a set-up's change: it is a step of a goal of the Play `set-up`, run by `workspace-builder`, and the goal was
 * started by a person who administers the workspace now (not a member, a token, a trigger, an evaluation or an agent).
 */
export function mayPropose(gov: Gov, agent: string, task: TaskRow): boolean {
  const root = taskOf(gov.db, task.root_id);
  if (root.play !== SET_UP_PLAY || agent !== SET_UP_AGENT || task.agent !== SET_UP_AGENT || task.parent_id !== root.id || task.step_id === null) return false;
  // A person's id holds no colon: `token:`, `trigger:`, `heal:`, `learn:` and `eval:` name what else starts goals.
  if (root.created_by.includes(":")) return false;
  const known = gov.db.prepare('SELECT 1 FROM "user" u WHERE u.id=? AND NOT EXISTS (SELECT 1 FROM deactivated_users d WHERE d.user_id = u.id)').get(root.created_by);
  return known !== undefined && accessOf(gov, root.created_by, task.workspace_id)?.role === "admin";
}

interface Decided { readonly asked: number; readonly refused: number }
/** What people said of the proposals of a task: how often they asked for changes (a rejection with a reason) and how often they refused one. */
export const decidedOf = (db: Db, taskId: string): Decided => db.prepare(`SELECT COALESCE(SUM(reason != ''), 0) AS asked, COALESCE(SUM(reason = '' OR reason IS NULL), 0) AS refused
  FROM approvals INDEXED BY approvals_task WHERE task_id=? AND tool='workspace.fix' AND state='rejected'`).get(taskId) as Decided;

/** How often an admin may still ask for changes of a task's proposal. */
export const revisionsLeft = (db: Db, taskId: string): number => Math.max(0, SET_UP_REVISIONS - decidedOf(db, taskId).asked);

/** Whether a rejected proposal may be made again, changed: it was rejected with a reason, and revisions are left of what was asked before it. */
export function mayRevise(db: Db, taskId: string, reason: string | null): boolean {
  const said = decidedOf(db, taskId);
  return reason !== null && reason !== "" && said.refused === 0 && said.asked <= SET_UP_REVISIONS;
}

/** Who approved the change a set-up task, or a revert, made, when its approved change was applied: that approval is the check of the task. */
export function approvedBy(db: Db, task: Pick<TaskRow, "id" | "root_id">): string | undefined {
  if (!isSetUp(db, task) && revertedBy(taskOf(db, task.root_id)) === undefined) return undefined;
  return (db.prepare(`SELECT p.decided_by AS user FROM approvals p INDEXED BY approvals_task JOIN tool_calls c ON c.approval_id = p.id
    WHERE p.task_id=? AND p.tool='workspace.fix' AND p.state='approved' AND c.outcome='succeeded' ORDER BY p.rowid DESC LIMIT 1`).get(task.id) as { user: string } | undefined)?.user;
}
