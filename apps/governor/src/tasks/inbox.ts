import { BrainError, roleAtLeast, SET_UP_PLAY, type Inbox, type InboxItem, type InboxKind, type Role, type TaskNeed } from "@brain/contracts";
import { accessOf, visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { proposalsWhere } from "../memory/memory";
import { approvalsWhere } from "../trust/approvals";
import { summaries } from "./handlers";
import { RANK, steerOf, type Steer } from "./queue";
import { json } from "./store";

/**
 * What waits for a person, and who may decide it (docs/model.md, "The inbox"). The Inbox, the counts of the navigation, Home's list and the
 * Live view all read it here, so they always agree.
 */

const DUE_SOON_MS = 86_400_000;
const KIND: Record<TaskNeed["kind"], InboxKind> = {
  approval: "approval", answer: "answer", "confirm-plan": "plan", check: "check", "sign-off": "sign-off", judge: "judge", checkpoint: "checkpoint", reconcile: "reconcile", "failed-subtask": "failed",
};

/** A workspace as the caller sees it: their role there, and whether only because it is public. */
export interface Seen { readonly id: string; readonly slug: string; readonly name: string; readonly role: Role; readonly viaPublic: boolean }

export interface Waiting {
  readonly key: string;
  readonly kind: InboxKind;
  readonly workspaceId: string;
  readonly taskId: string | null;
  readonly approvalId: string | null;
  readonly proposalId: string | null;
  readonly since: number;
  readonly dueAt: number | null;
  /** The place in the order: due within a day, priority, then since when. */
  readonly order: readonly [number, number, number, string];
}

/**
 * Whether a person with this role decides this: a viewer nothing, nor anyone who only sees a public workspace; a member what a task needs,
 * except a change of the workspace's files and anything of a set-up goal; an admin those too, and the memory entries agents propose.
 */
function mayDecide(workspace: Seen, kind: InboxKind, admins: boolean): boolean {
  if (workspace.viaPublic || !roleAtLeast(workspace.role, "member")) return false;
  return kind !== "memory" && !admins ? true : roleAtLeast(workspace.role, "admin");
}

/** Orders two places of `Waiting.order`. */
const compare = (a: Waiting["order"], b: Waiting["order"]): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0);

/**
 * Everything that waits in these workspaces: what the caller can decide, in order, and how much waits for someone else. Read along
 * `tasks_workspace_state` and `memory_proposals_workspace`.
 */
export function waitingIn(gov: Gov, workspaces: readonly Seen[], now: number): { mine: Waiting[]; forOthers: number } {
  const { db } = gov;
  const named = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const ids = JSON.stringify([...named.keys()]);
  const mine: Waiting[] = [];
  let forOthers = 0;
  const steers = new Map<string, Steer>();
  const add = (item: Omit<Waiting, "order">, priority: () => number, admins: boolean): void => {
    if (!mayDecide(named.get(item.workspaceId) as Seen, item.kind, admins)) { forOthers += 1; return; }
    mine.push({ ...item, order: [item.dueAt !== null && item.dueAt - now <= DUE_SOON_MS ? 0 : 1, priority(), item.since, item.key] });
  };
  const tasks = db.prepare(`SELECT t.id, t.workspace_id AS workspace, t.parent_id AS parent, t.needs_json AS need, t.updated_at_ms AS at, a.tool, a.state AS asked_state, a.expires_at_ms AS expires, a.created_at_ms AS asked,
    (SELECT r.play FROM tasks r WHERE r.id = t.root_id) AS play
    FROM tasks t INDEXED BY tasks_workspace_state LEFT JOIN approvals a ON a.id = json_extract(t.needs_json, '$.approvalId')
    WHERE t.workspace_id IN (SELECT value FROM json_each(?)) AND t.state = 'needs_you'`).all(ids) as Array<{ id: string; workspace: string; parent: string | null; need: string | null; at: number; tool: string | null; asked_state: string | null; expires: number | null; asked: number | null; play: string | null }>;
  for (const row of tasks) {
    const need = json<TaskNeed>(row.need);
    // A call that was decided a moment ago asks nothing any more.
    if (!need || (need.kind === "approval" && row.asked_state !== "pending")) continue;
    const dueAt = need.kind === "approval" ? row.expires : need.kind === "checkpoint" ? need.until : null;
    const since = need.kind === "approval" ? (row.asked ?? row.at) : need.kind === "reconcile" ? need.since : row.at;
    add({ key: `task:${row.id}`, kind: KIND[need.kind], workspaceId: row.workspace, taskId: row.id, approvalId: need.kind === "approval" ? need.approvalId : null, proposalId: null, since, dueAt },
      () => RANK[steerOf(db, { id: row.id, parent_id: row.parent }, steers).priority], row.play === SET_UP_PLAY || (need.kind === "approval" && row.tool === "workspace.fix"));
  }
  for (const row of db.prepare(`SELECT id, workspace_id AS workspace, task_id AS task, created_at_ms AS at FROM memory_proposals INDEXED BY memory_proposals_workspace
    WHERE workspace_id IN (SELECT value FROM json_each(?)) AND state = 'pending'`).all(ids) as Array<{ id: string; workspace: string; task: string | null; at: number }>) {
    add({ key: `memory:${row.id}`, kind: "memory", workspaceId: row.workspace, taskId: row.task, approvalId: null, proposalId: row.id, since: row.at, dueAt: null }, () => RANK.normal, true);
  }
  return { mine: mine.sort((a, b) => compare(a.order, b.order)), forOthers };
}

/** Where a page ends, as the next one is asked for: the place of its last item, so that what is decided in between moves nothing. */
const cursorOf = (order: Waiting["order"]): string => order.join("|");
function placeOf(cursor: string): Waiting["order"] {
  const [due, priority, since, ...key] = cursor.split("|");
  const numbers = [Number(due), Number(priority), Number(since)] as const;
  if (key.length === 0 || numbers.some((value) => !Number.isFinite(value))) throw new BrainError("INVALID_INPUT", "This is not a cursor of the inbox", [{ path: "cursor", message: "send `next` of the answer before" }]);
  return [...numbers, key.join("|")];
}

/** The items as the Inbox shows them, in the order given. */
function itemsOf(gov: Gov, waiting: readonly Waiting[], workspaces: ReadonlyMap<string, Seen>): InboxItem[] {
  const { db } = gov;
  const list = (pick: (one: Waiting) => string | null): string => JSON.stringify(waiting.flatMap((one) => pick(one) ?? []));
  const tasks = new Map(summaries(db, "t.id IN (SELECT value FROM json_each(?))", list((one) => one.taskId)).map((task) => [task.id, task]));
  const approvals = new Map(approvalsWhere(gov, "a.id IN (SELECT value FROM json_each(?))", list((one) => one.approvalId)).map((approval) => [approval.id, approval]));
  const proposals = new Map(proposalsWhere(db, "id IN (SELECT value FROM json_each(?))", list((one) => one.proposalId)).map((proposal) => [proposal.id, proposal]));
  return waiting.map((one): InboxItem => {
    const { id, slug, name, role } = workspaces.get(one.workspaceId) as Seen;
    const task = one.taskId === null ? undefined : tasks.get(one.taskId);
    const approval = one.approvalId === null ? undefined : approvals.get(one.approvalId);
    const proposal = one.proposalId === null ? undefined : proposals.get(one.proposalId);
    return { key: one.key, kind: one.kind, workspace: { id, slug, name, role }, ...(task ? { task } : {}), ...(approval ? { approval } : {}), ...(proposal ? { proposal } : {}), since: one.since, dueAt: one.dueAt };
  });
}

export function registerInbox({ gov }: Governor): void {
  gov.registry.query("inbox", (ctx, input): Inbox => {
    const { user } = ctx;
    if (!user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    if (input.workspaceId !== undefined && !accessOf(gov, user.id, input.workspaceId)) throw new BrainError("NOT_FOUND", "Workspace not found");
    const seen = visibleWorkspaces(gov, user.id).filter((workspace) => workspace.status === "active" && (input.workspaceId === undefined || workspace.id === input.workspaceId));
    const { mine, forOthers } = waitingIn(gov, seen, ctx.now());
    const counts: Partial<Record<InboxKind, number>> = {};
    for (const one of mine) counts[one.kind] = (counts[one.kind] ?? 0) + 1;
    const after = input.cursor === undefined ? undefined : placeOf(input.cursor);
    const asked = mine.filter((one) => (!input.kind || input.kind.includes(one.kind)) && (!after || compare(one.order, after) > 0));
    const page = asked.slice(0, input.limit);
    return { items: itemsOf(gov, page, new Map(seen.map((workspace) => [workspace.id, workspace]))), total: mine.length, counts, forOthers, next: asked.length > page.length ? cursorOf((page.at(-1) as Waiting).order) : null };
  });
}
