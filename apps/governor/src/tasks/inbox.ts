import { BrainError, roleAtLeast, SET_UP_PLAY, type Inbox, type InboxItem, type InboxKind, type Priority, type Role, type TaskNeed } from "@brain/contracts";
import { accessOf, visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { proposalsWhere } from "../memory/memory";
import { approvalsWhere } from "../trust/approvals";
import { summaries } from "./handlers";
import { RANK } from "./queue";
import type { Db } from "../db";
import { remember, revisionsOf } from "../revisions";
import { REAL_WORK } from "../sql";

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

/** The tasks of one workspace that wait for a person, each with what its place in the inbox is worked out from, read along `tasks_needs_you`. */
export const WAITING = `SELECT t.id, json_extract(t.needs_json, '$.kind') AS need, json_extract(t.needs_json, '$.approvalId') AS approval, t.updated_at_ms AS at,
    CASE json_extract(t.needs_json, '$.kind') WHEN 'checkpoint' THEN json_extract(t.needs_json, '$.until') END AS until,
    CASE json_extract(t.needs_json, '$.kind') WHEN 'reconcile' THEN json_extract(t.needs_json, '$.since') END AS since,
    a.state AS asked_state, a.tool, a.expires_at_ms AS expires, a.created_at_ms AS asked, r.play,
    CASE WHEN r.state IN ('waiting','ready','running') AND ${REAL_WORK("r.created_by")} THEN r.id END AS open_goal
  FROM tasks t INDEXED BY tasks_needs_you CROSS JOIN tasks r ON r.id = t.root_id LEFT JOIN approvals a ON a.id = json_extract(t.needs_json, '$.approvalId')
  WHERE t.workspace_id = ? AND t.state = 'needs_you'`;
/** What a task's own latest steer says of its priority; null when nobody steered it. */
const OWN = (task: string): string => `(SELECT COALESCE(json_extract(e.payload_json, '$.priority'), 'normal') FROM events e INDEXED BY events_steered WHERE e.subject = 'task:' || ${task} AND e.type = 'task.steered' ORDER BY e.seq DESC LIMIT 1)`;
/**
 * Of the tasks named, those whose priority is not normal: a task's is its own, else that of the nearest task above it that has one (as
 * `steerOf` reads it), found here for all of them in one statement.
 */
export const PRIORITIES_OF = `WITH RECURSIVE up(task, above, priority) AS (
    SELECT t.id, t.parent_id, ${OWN("t.id")} FROM json_each(?) j CROSS JOIN tasks t ON t.id = j.value
    UNION ALL SELECT up.task, p.parent_id, ${OWN("p.id")} FROM up CROSS JOIN tasks p ON p.id = up.above WHERE up.priority IS NULL)
  SELECT task, priority FROM up WHERE priority IN ('high', 'low')`;

/** The priority of each waiting task read so far, kept until a task of the workspace is steered: a task never moves to another task. */
const priorities = new WeakMap<Db, Map<string, { readonly steering: string; readonly ranks: Map<string, number> }>>();
function ranksOf(db: Db, workspaceId: string, taskIds: readonly string[]): ReadonlyMap<string, number> {
  const mine = priorities.get(db) ?? new Map<string, { readonly steering: string; readonly ranks: Map<string, number> }>();
  priorities.set(db, mine);
  const steering = revisionsOf(db).steering(workspaceId);
  let known = mine.get(workspaceId);
  if (!known || known.steering !== steering || known.ranks.size > 2 * taskIds.length + 1000) mine.set(workspaceId, (known = { steering, ranks: new Map() }));
  const { ranks } = known;
  const unread = taskIds.filter((id) => !ranks.has(id));
  if (unread.length === 0) return ranks;
  const found = new Map((db.prepare(PRIORITIES_OF).all(JSON.stringify(unread)) as Array<{ task: string; priority: Priority }>).map((row) => [row.task, RANK[row.priority]]));
  for (const id of unread) ranks.set(id, found.get(id) ?? RANK.normal);
  return ranks;
}

/** What waits in one workspace, in the order of the inbox but for what ends soon, each with whether only an admin decides it. */
interface Item extends Omit<Waiting, "order"> { readonly rank: number; readonly admins: boolean }

/** What waits in one workspace, and the goals not over that hold a task that waits (real work only). */
interface WaitingRead { readonly items: readonly Item[]; readonly openGoals: ReadonlySet<string> }

function readWaiting(db: Db, workspaceId: string): WaitingRead {
  const items: Item[] = [];
  const rows = db.prepare(WAITING).all(workspaceId) as Array<{ id: string; need: TaskNeed["kind"] | null; approval: string | null; at: number; until: number | null; since: number | null; asked_state: string | null; tool: string | null; expires: number | null; asked: number | null; play: string | null; open_goal: string | null }>;
  // A transaction reads what it may roll back, so nothing it finds is kept.
  const ranks = db.inTransaction ? new Map((db.prepare(PRIORITIES_OF).all(JSON.stringify(rows.map((row) => row.id))) as Array<{ task: string; priority: Priority }>).map((row) => [row.task, RANK[row.priority]])) : ranksOf(db, workspaceId, rows.map((row) => row.id));
  for (const row of rows) {
    // A call that was decided a moment ago asks nothing any more.
    if (row.need === null || (row.need === "approval" && row.asked_state !== "pending")) continue;
    items.push({
      key: `task:${row.id}`, kind: KIND[row.need], workspaceId, taskId: row.id, approvalId: row.need === "approval" ? row.approval : null, proposalId: null,
      since: row.need === "approval" ? (row.asked ?? row.at) : row.need === "reconcile" ? (row.since as number) : row.at,
      dueAt: row.need === "approval" ? row.expires : row.until,
      rank: ranks.get(row.id) ?? RANK.normal, admins: row.play === SET_UP_PLAY || (row.need === "approval" && row.tool === "workspace.fix"),
    });
  }
  for (const row of db.prepare(`SELECT id, task_id AS task, created_at_ms AS at FROM memory_proposals INDEXED BY memory_proposals_workspace WHERE workspace_id = ? AND state = 'pending'`).all(workspaceId) as Array<{ id: string; task: string | null; at: number }>) {
    items.push({ key: `memory:${row.id}`, kind: "memory", workspaceId, taskId: row.task, approvalId: null, proposalId: row.id, since: row.at, dueAt: null, rank: RANK.normal, admins: true });
  }
  items.sort((a, b) => a.rank - b.rank || a.since - b.since || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { items, openGoals: new Set(rows.flatMap((row) => row.open_goal ?? [])) };
}

/** What waits in a workspace, read anew only once its tasks, approvals, proposals or events changed. */
export const waitingOf = (db: Db, workspaceId: string): WaitingRead => remember(db, `waiting ${workspaceId}`, revisionsOf(db).work(workspaceId), () => readWaiting(db, workspaceId));

/**
 * Everything that waits in these workspaces: what the caller can decide, in order (what ends within a day first, then by priority, then what
 * has waited longest), and how much waits for someone else. It costs by what waits now, never by what ended.
 */
export function waitingIn(gov: Gov, workspaces: readonly Seen[], now: number): { mine: Waiting[]; forOthers: number } {
  const soon: Waiting[] = [];
  const later: Waiting[] = [];
  let forOthers = 0;
  for (const workspace of workspaces) {
    for (const { rank, admins, ...item } of waitingOf(gov.db, workspace.id).items) {
      if (!mayDecide(workspace, item.kind, admins)) { forOthers += 1; continue; }
      const due = item.dueAt !== null && item.dueAt - now <= DUE_SOON_MS;
      (due ? soon : later).push({ ...item, order: [due ? 0 : 1, rank, item.since, item.key] });
    }
  }
  // Each workspace's are in order already; several, or what ends soon, are put in order together.
  const sorted = (list: Waiting[]): Waiting[] => (workspaces.length > 1 ? list.sort((a, b) => compare(a.order, b.order)) : list);
  return { mine: [...sorted(soon), ...sorted(later)], forOthers };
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
  const tasks = new Map(summaries(gov, "t.id IN (SELECT value FROM json_each(?))", list((one) => one.taskId)).map((task) => [task.id, task]));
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
