import type { GoalDimension, TaskState } from "@brain/contracts";
import type { Db } from "../db";

/** What `tasks.list` reads, and how it counts and groups goals (docs/architecture.md section 4, "Work lists"). */

/** The tasks of a workspace that wait for a person, and every task above one: those listed as needing a person. */
const NEEDING = `WITH RECURSIVE up(id) AS (SELECT id FROM tasks INDEXED BY tasks_needs_you WHERE workspace_id = @workspace AND state = 'needs_you'
  UNION SELECT t.parent_id FROM up CROSS JOIN tasks t ON t.id = up.id WHERE t.parent_id IS NOT NULL)`;
/** The goals among them, which each waiting task names: no walk up is needed. */
const NEEDING_GOALS = `WITH up(id) AS (SELECT DISTINCT root_id FROM tasks INDEXED BY tasks_needs_you WHERE workspace_id = @workspace AND state = 'needs_you')`;
/** The agent of the first step of a goal that has one, read along `tasks_parent`: what "the agent of a goal" is, since a goal itself has none. */
const LEAD = "(SELECT c.agent FROM tasks c INDEXED BY tasks_parent WHERE c.parent_id = t.id AND c.agent IS NOT NULL ORDER BY c.position LIMIT 1)";
/** A goal that something waits for a person under is listed, and counted, as needing one; running, ready and waiting leave those out. */
const LEFT_OUT: ReadonlySet<TaskState> = new Set(["running", "ready", "waiting"]);

export const like = (text: string): string => `%${text.replace(/[\\%_]/gu, "\\$&")}%`;

export interface Ask {
  readonly state: TaskState | null; readonly roots: boolean; readonly parent: boolean; readonly oldest: boolean;
  /** Only the questions put to one goal (`@about`): goals of the Play `ask`, read along `tasks_about`. */
  readonly about?: boolean;
  /** After the row `@at`, `@seq`: the page that follows one. */
  readonly after?: boolean;
  /** Of the Play `@play` (`is`) or of none (`none`); of the agent `@agent` or of none. Goals only. */
  readonly play?: "is" | "none"; readonly agent?: "is" | "none";
}

/**
 * The newest (or oldest) tasks of one workspace that `tasks.list` asks for, so that a list of every workspace reads only that end of each.
 * A goal with something that waits under it is listed as needing a person, not as running, and both are read from the work that is not over,
 * never through history. The tasks of another state are read along `tasks_workspace_state_created`, those of any along `tasks_workspace_created`.
 */
export function listSql(ask: Ask): string {
  const way = ask.oldest ? "ASC" : "DESC";
  const where = [
    ask.parent ? "t.parent_id = @parent" : ask.roots ? "t.parent_id IS NULL" : undefined,
    ask.parent ? undefined : "t.created_by NOT GLOB 'eval:*:*'",
    ask.after ? (ask.oldest ? "(t.created_at_ms >= @at AND (t.created_at_ms > @at OR t.rowid > @seq))" : "(t.created_at_ms <= @at AND (t.created_at_ms < @at OR t.rowid < @seq))") : undefined,
    "(@search IS NULL OR t.title LIKE @search ESCAPE '\\' OR t.goal LIKE @search ESCAPE '\\')",
    // The questions put to a goal are found by the goal they name, along an index of exactly those: never through the history of the workspace.
    ask.about ? "json_extract(t.inputs_json, '$.about') = @about" : undefined,
    ask.play === "is" ? "t.play = @play" : ask.play === "none" ? "t.play IS NULL" : undefined,
    ask.agent === "is" ? `${LEAD} = @agent` : ask.agent === "none" ? `${LEAD} IS NULL` : undefined,
  ].filter(Boolean).join(" AND ");
  // The sub-tasks of one task are read along it; any other list names the index of its order, since the planner would take that of the roots.
  const along = (index: string): string => `tasks t${ask.parent ? "" : ` INDEXED BY ${index}`}`;
  const needing = `${ask.roots && !ask.parent ? NEEDING_GOALS : NEEDING} `;
  const from = ask.about ? { head: "", tables: along("tasks_about"), state: `t.workspace_id = @workspace AND t.play = 'ask' AND t.parent_id IS NULL${ask.state === null ? "" : ` AND t.state = '${ask.state}'`}` }
    : ask.state === "needs_you" ? { head: needing, tables: "up CROSS JOIN tasks t ON t.id = up.id", state: "t.workspace_id = @workspace" }
    : ask.state !== null && LEFT_OUT.has(ask.state) ? { head: needing, tables: along("tasks_workspace_state_created"), state: `t.workspace_id = @workspace AND t.state = '${ask.state}' AND t.id NOT IN up` }
      : ask.state === null ? { head: "", tables: along("tasks_workspace_created"), state: "t.workspace_id = @workspace" }
        : { head: "", tables: along("tasks_workspace_state_created"), state: `t.workspace_id = @workspace AND t.state = '${ask.state}'` };
  return `${from.head}SELECT t.id, t.created_at_ms AS at, t.rowid AS seq FROM ${from.tables} WHERE ${from.state} AND ${where} ORDER BY t.created_at_ms ${way}, t.rowid ${way} LIMIT @limit`;
}

/** The groups of goals by state, in the order a person is served: what waits for them, what failed, then what is under way, then what ended. */
const STATE_GROUPS: readonly TaskState[] = ["needs_you", "failed", "running", "ready", "waiting", "stopped", "done"];

/** What the goals of a question are filtered by, apart from the cursor and the limit. */
export interface Filters {
  readonly state?: TaskState | undefined; readonly play?: string | undefined; readonly agent?: string | undefined; readonly search: string | null;
}

/** The SQL that keeps the goals of one state, with a goal that needs a person counted only as that. */
const stateTerm = (state: TaskState): string => (state === "needs_you" ? "t.id IN up" : LEFT_OUT.has(state) ? `t.state = '${state}' AND t.id NOT IN up` : `t.state = '${state}'`);

/** How many goals each value of `dimension` holds in the workspaces, under every filter but its own. A Play or an agent that is none is "". */
export function countGoals(db: Db, workspaces: readonly string[], dimension: GoalDimension, filters: Filters): Record<string, number> {
  const key = dimension === "state" ? "CASE WHEN t.id IN up THEN 'needs_you' ELSE t.state END" : dimension === "play" ? "COALESCE(t.play, '')" : `COALESCE(${LEAD}, '')`;
  const terms = [
    "t.workspace_id = @workspace AND t.parent_id IS NULL AND t.created_by NOT GLOB 'eval:*:*'",
    "(@search IS NULL OR t.title LIKE @search ESCAPE '\\' OR t.goal LIKE @search ESCAPE '\\')",
    dimension !== "state" && filters.state ? stateTerm(filters.state) : undefined,
    dimension !== "play" && filters.play !== undefined ? (filters.play === "" ? "t.play IS NULL" : "t.play = @play") : undefined,
    dimension !== "agent" && filters.agent !== undefined ? (filters.agent === "" ? `${LEAD} IS NULL` : `${LEAD} = @agent`) : undefined,
  ].filter(Boolean).join(" AND ");
  const select = db.prepare(`${NEEDING_GOALS} SELECT ${key} AS k, COUNT(*) AS n FROM tasks t WHERE ${terms} GROUP BY k`);
  const counts: Record<string, number> = {};
  const bound = { search: filters.search, ...(dimension !== "play" && filters.play ? { play: filters.play } : {}), ...(dimension !== "agent" && filters.agent ? { agent: filters.agent } : {}) };
  for (const workspace of workspaces) for (const row of select.all({ ...bound, workspace }) as Array<{ k: string; n: number }>) counts[row.k] = (counts[row.k] ?? 0) + row.n;
  return counts;
}

/** The values of a dimension that hold goals, in the order a grouped list takes them: states as served, others by name with "none" last. */
function groupsOf(dimension: GoalDimension, counts: Readonly<Record<string, number>>): string[] {
  return Object.keys(counts).filter((name) => (counts[name] ?? 0) > 0).sort((a, b) => rank(dimension, a, b));
}
/** Which of two groups comes first. */
const rank = (dimension: GoalDimension, a: string, b: string): number =>
  dimension === "state" ? STATE_GROUPS.indexOf(a as TaskState) - STATE_GROUPS.indexOf(b as TaskState) : a === b ? 0 : a === "" ? 1 : b === "" ? -1 : a < b ? -1 : 1;

/** Where a page begins: after this row of this group (the group is "" in a list that has none). */
export interface Cursor { readonly at: number; readonly seq: number; readonly group: string }
export const cursorText = (cursor: Cursor): string => `${cursor.at}.${cursor.seq}.${cursor.group}`;
export function readCursor(text: string): Cursor {
  const found = /^(\d+)\.(\d+)\.(.*)$/su.exec(text);
  return { at: Number(found?.[1]), seq: Number(found?.[2]), group: found?.[3] ?? "" };
}

/** A row read of a page, with the group it was read under. */
export interface Found { readonly id: string; readonly at: number; readonly seq: number; readonly group: string }

/**
 * One page of a list: the rows after `cursor`, one more than `limit` so that the end is known, through the groups in their order. Each
 * group is read from each workspace along its index, and merged. The group the cursor is in goes on first, and the groups after it are
 * named, which needs the goals counted by Play or agent, only when it holds no more.
 */
export function pageOf(db: Db, workspaces: readonly string[], ask: Omit<Ask, "state" | "after" | "play" | "agent">, filters: Filters, group: GoalDimension | undefined, cursor: Cursor | undefined, limit: number, extra: Readonly<Record<string, unknown>>, counted: (dimension: GoalDimension) => Record<string, number>): Found[] {
  const way = ask.oldest ? 1 : -1;
  const found: Found[] = [];
  const read = (name: string, from: Cursor | undefined): void => {
    const state = group === "state" ? (name as TaskState) : (filters.state ?? null);
    const play = group === "play" ? name : filters.play;
    const agent = group === "agent" ? name : filters.agent;
    const select = db.prepare(listSql({ ...ask, state, ...(from ? { after: true } : {}), ...(play === undefined ? {} : { play: play === "" ? "none" : "is" }), ...(agent === undefined ? {} : { agent: agent === "" ? "none" : "is" }) }));
    const wanted = { ...extra, search: filters.search, limit: limit + 1 - found.length, ...(from ? { at: from.at, seq: from.seq } : {}), ...(play ? { play } : {}), ...(agent ? { agent } : {}) };
    const rows = workspaces.flatMap((workspace) => select.all({ ...wanted, workspace }) as Array<{ id: string; at: number; seq: number }>)
      .sort((a, b) => way * (a.at - b.at || a.seq - b.seq)).slice(0, limit + 1 - found.length);
    for (const row of rows) found.push({ ...row, group: name });
  };
  if (group === undefined) { read("", cursor); return found; }
  if (cursor) read(cursor.group, cursor);
  if (found.length > limit) return found;
  // The states are named by the list of them; a Play or an agent by the goals counted under every other filter.
  const named = group === "state" ? STATE_GROUPS.slice() : groupsOf(group, counted(group));
  const only = group === "state" ? filters.state : group === "play" ? filters.play : filters.agent;
  for (const name of named) {
    if (found.length > limit) break;
    if ((only !== undefined && only !== name) || (cursor && rank(group, name, cursor.group) <= 0)) continue;
    read(name, undefined);
  }
  return found;
}
