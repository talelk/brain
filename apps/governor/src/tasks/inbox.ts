import { BrainError, INBOX_KINDS, roleAtLeast, SET_UP_PLAY, type InboxGroup, type Inbox, type InboxItem, type InboxKind, type Priority, type Role, type TaskNeed } from "@brain/contracts";
import { accessOf, visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import type { Gov } from "../dispatch";
import { proposalsWhere } from "../memory/memory";
import { approvalsWhere } from "../trust/approvals";
import { personalDigest } from "../integrations/digest";
import { summaries } from "./handlers";
import { RANK } from "./priority";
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
  /** The goal it belongs to (the proposing goal of a memory entry, when it is kept), for the grouping by goal. */
  readonly root: string | null;
  /** What a search looks in, in lower case: the goal's and the step's titles, what is asked, the call and the entry. */
  readonly text: string;
  readonly since: number;
  readonly dueAt: number | null;
  /** The place in the order: due within a day, priority (a change that saves much before the others of its own), then since when. */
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
export const WAITING = `SELECT t.id, t.root_id AS root, lower(t.title || ' ' || r.title || ' ' || COALESCE(json_extract(t.needs_json, '$.question'), json_extract(t.needs_json, '$.findings'), json_extract(t.needs_json, '$.summary'), '') || ' ' || COALESCE(a.tool || ' ' || substr(a.subject_json, 1, 400), '')) AS text, json_extract(t.needs_json, '$.kind') AS need, json_extract(t.needs_json, '$.approvalId') AS approval, t.updated_at_ms AS at,
    CASE json_extract(t.needs_json, '$.kind') WHEN 'checkpoint' THEN json_extract(t.needs_json, '$.until') END AS until,
    CASE json_extract(t.needs_json, '$.kind') WHEN 'reconcile' THEN json_extract(t.needs_json, '$.since') END AS since,
    a.state AS asked_state, a.tool, a.expires_at_ms AS expires, a.created_at_ms AS asked, r.play,
    (SELECT json_extract(x.output_json, '$.saves') FROM tasks x WHERE x.id = a.id AND x.created_by = 'eval:' || a.id) AS saves,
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
  const rows = db.prepare(WAITING).all(workspaceId) as Array<{ id: string; need: TaskNeed["kind"] | null; approval: string | null; at: number; until: number | null; since: number | null; asked_state: string | null; root: string; text: string; tool: string | null; expires: number | null; saves: number | null; asked: number | null; play: string | null; open_goal: string | null }>;
  // A transaction reads what it may roll back, so nothing it finds is kept.
  const ranks = db.inTransaction ? new Map((db.prepare(PRIORITIES_OF).all(JSON.stringify(rows.map((row) => row.id))) as Array<{ task: string; priority: Priority }>).map((row) => [row.task, RANK[row.priority]])) : ranksOf(db, workspaceId, rows.map((row) => row.id));
  for (const row of rows) {
    // A call that was decided a moment ago asks nothing any more.
    if (row.need === null || (row.need === "approval" && row.asked_state !== "pending")) continue;
    items.push({
      key: `task:${row.id}`, kind: KIND[row.need], workspaceId, taskId: row.id, approvalId: row.need === "approval" ? row.approval : null, proposalId: null, root: row.root, text: row.text,
      since: row.need === "approval" ? (row.asked ?? row.at) : row.need === "reconcile" ? (row.since as number) : row.at,
      dueAt: row.need === "approval" ? row.expires : row.until,
      // A change that saves much is worth more the sooner it is decided: it comes before the others of its priority.
      rank: (ranks.get(row.id) ?? RANK.normal) - (row.saves === null ? 0 : 0.5), admins: row.play === SET_UP_PLAY || (row.need === "approval" && row.tool === "workspace.fix"),
    });
  }
  for (const row of db.prepare(`SELECT id, task_id AS task, (SELECT root_id FROM tasks WHERE id = task_id) AS root, lower(title || ' ' || substr(body, 1, 400)) AS text, created_at_ms AS at FROM memory_proposals INDEXED BY memory_proposals_workspace WHERE workspace_id = ? AND state = 'pending'`).all(workspaceId) as Array<{ id: string; task: string | null; root: string | null; text: string; at: number }>) {
    items.push({ key: `memory:${row.id}`, kind: "memory", workspaceId, taskId: row.task, approvalId: null, proposalId: row.id, root: row.root, text: row.text, since: row.at, dueAt: null, rank: RANK.normal, admins: true });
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

/**
 * Where a page ends, as the next one is asked for: the place of its last item (the place of its group, then its own), so that what is decided
 * in between moves nothing.
 */
type Place = readonly [group: string, ...order: Waiting["order"]];
const cursorOf = (place: Place): string => JSON.stringify(place);
function placeOf(cursor: string): Place {
  let found: unknown;
  try { found = JSON.parse(cursor); } catch { found = undefined; }
  if (!Array.isArray(found) || found.length !== 5 || typeof found[0] !== "string" || typeof found[4] !== "string" || [1, 2, 3].some((at) => typeof found[at] !== "number" || !Number.isFinite(found[at]))) {
    throw new BrainError("INVALID_INPUT", "This is not a cursor of the inbox", [{ path: "cursor", message: "send `next` of the answer before" }]);
  }
  return found as unknown as Place;
}
const compareAt = (a: Place, b: Place): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : compare(a.slice(1) as unknown as Waiting["order"], b.slice(1) as unknown as Waiting["order"]));

/** Which group an item is in: its workspace, its goal (a memory entry whose goal is gone, alone), or its kind. */
const groupId = (one: Waiting, group: InboxGroup): string => (group === "workspace" ? one.workspaceId : group === "goal" ? (one.root ?? one.key) : one.kind);
/**
 * The order of the groups, as a string that sorts so: workspaces by name, kinds in the order of `INBOX_KINDS`, goals by the place of the
 * first of their items (what ends soonest, the most urgent, the longest waiting, comes first).
 */
function groupPlaces(list: readonly Waiting[], group: InboxGroup, workspaces: ReadonlyMap<string, Seen>): Map<string, string> {
  const places = new Map<string, string>();
  for (const one of list) {
    const id = groupId(one, group);
    const place = group === "workspace" ? `${(workspaces.get(one.workspaceId)?.name ?? "").toLowerCase()}\0${id}`
      : group === "kind" ? String(INBOX_KINDS.indexOf(one.kind)).padStart(2, "0")
        : `${one.order[0]}${String(one.order[1]).padStart(3, "0")}${String(one.order[2]).padStart(16, "0")}\0${id}`;
    const had = places.get(id);
    if (had === undefined || place < had) places.set(id, place);
  }
  return places;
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
    const names = new Map(seen.map((workspace) => [workspace.id, workspace]));
    // What the words ask for is found in the text kept of each item and the name of its workspace; every word must be there.
    const words = (input.search ?? "").toLowerCase().split(/\s+/u).filter((word) => word !== "");
    const asked = words.length === 0 ? mine : mine.filter((one) => words.every((word) => `${names.get(one.workspaceId)?.name.toLowerCase() ?? ""} ${one.text}`.includes(word)));
    // The kinds count what the words leave, so a chip's number is the number of rows that follow it; `total` is everything that waits.
    const counts: Partial<Record<InboxKind, number>> = {};
    for (const one of asked) counts[one.kind] = (counts[one.kind] ?? 0) + 1;
    const matching = input.kind ? asked.filter((one) => input.kind?.includes(one.kind)) : asked;
    const places = input.group ? groupPlaces(matching, input.group, names) : undefined;
    const placeOfItem = (one: Waiting): Place => [places?.get(groupId(one, input.group as InboxGroup)) ?? "", ...one.order];
    const ordered = places ? matching.map((one) => [placeOfItem(one), one] as const).sort((a, b) => compareAt(a[0], b[0])).map(([, one]) => one) : matching;
    const after = input.cursor === undefined ? undefined : placeOf(input.cursor);
    const rest = after ? ordered.filter((one) => compareAt(placeOfItem(one), after) > 0) : ordered;
    const page = rest.slice(0, input.limit);
    // How many each group of the page holds in all, for its heading.
    const sizes = new Map<string, number>();
    if (input.group) for (const one of matching) sizes.set(groupId(one, input.group), (sizes.get(groupId(one, input.group)) ?? 0) + 1);
    const groups = input.group ? Object.fromEntries(page.map((one) => groupId(one, input.group as InboxGroup)).map((id) => [id, sizes.get(id) ?? 0])) : undefined;
    // The first page is headed by the person's daily digest, of the workspaces where they may decide.
    const digest = input.cursor === undefined ? personalDigest(gov, user.id, seen.filter((one) => !one.viaPublic && roleAtLeast(one.role, "member")).map((one) => one.id), mine.length) : undefined;
    return { items: itemsOf(gov, page, names), total: mine.length, found: matching.length, counts, forOthers, ...(groups ? { groups } : {}), next: rest.length > page.length ? cursorOf(placeOfItem(page.at(-1) as Waiting)) : null, ...(digest ? { digest } : {}) };
  });
}
