import { BrainError, OPTIMIZE_PLAY, type AttemptFailure, type AttemptKind, type Overview, type OverviewDay, type OverviewDoing, type OverviewEvent, type OverviewGoal, type OverviewHealth, type OverviewNeed, type OverviewRun, type OverviewWorkspace, type TaskNeed } from "@brain/contracts";
import { visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { remember, revisionsOf } from "../revisions";
import { auditProblem, modelAnswer } from "../health/health";
import { listRunners } from "../attempts/runners";
import { updatesOf } from "../workspace/packs";
import { waitingIn, waitingOf } from "./inbox";
import { hasUnpricedModel, spentToday } from "../trust/usage";
import { activeFacts } from "../workspace/store";
import { linksOf, summaries, UNMADE } from "./handlers";
import { queuedOf } from "./queue";
import { json, namedByBrain, type AttemptRow } from "./rows";
import { utcDay } from "../ids";
import { suggestionsFor } from "./suggestions";
import { isTokenId } from "../auth/tokens";
import { waitBlock } from "./wait";
import { COST, REAL_WORK } from "../sql";

/** The Overview (docs/architecture.md section 10): what every workspace the caller belongs to is doing, in one answer. */
const DAYS = 14;
const DAY_MS = 86_400_000;
const NEEDS_LIMIT = 50;
const RUNNING_LIMIT = 30;
const HOUR_MS = 3_600_000;
const EVENT_WINDOW_MS = 6 * HOUR_MS;
const EVENT_LIMIT = 80;
const GOALS_LIMIT = 50;
/** Suggestions: at most this many, of at most this many of the workspaces the caller administers, those worked in last first. */
const SUGGESTIONS = 3;
const SUGGESTING = 20;
/** Home's goals: how many, how long an ended one is still shown, and how much of what came of it. */
const HOME_GOALS = 12;
const ENDED_MS = 48 * 3_600_000;
const LINE = 200;
const EVENT_TYPES = ["task.done", "task.failed", "task.stopped", "task.running", "task.needs_you", "task.checked", "approval.approved"] as const;
/** How long the Overview waits for a model's answer; a model that has not answered by then is left out of the count (its probe goes on and is kept). */
const MODEL_WAIT_MS = 1500;

/** The position of the latest event dated before `@cut` (the Governor dates events as it appends them, so later positions are never older). */
export const BEFORE = `WITH RECURSIVE halve(low, high) AS (
    SELECT 0, COALESCE((SELECT MAX(seq) FROM events), 0)
    UNION ALL SELECT CASE WHEN (SELECT created_at_ms FROM events WHERE seq = (low + high + 1) / 2) < @cut THEN (low + high + 1) / 2 ELSE low END,
      CASE WHEN (SELECT created_at_ms FROM events WHERE seq = (low + high + 1) / 2) < @cut THEN high ELSE (low + high + 1) / 2 - 1 END
    FROM halve WHERE low < high)
  SELECT low AS seq FROM halve WHERE low = high`;
const marks = (values: readonly unknown[]): string => values.map(() => "?").join(",");
const rows = <T>(db: Db, sql: string, ...values: unknown[]): T[] => db.prepare(sql).all(...values) as T[];

/** The last `DAYS` UTC days up to the day of `now`, oldest first. */
const windowOf = (now: number): string[] => Array.from({ length: DAYS }, (_, index) => utcDay(now - (DAYS - 1 - index) * DAY_MS));

async function healthOf(gov: Gov, now: number): Promise<OverviewHealth> {
  const runners = listRunners(gov);
  const answers = await Promise.all((gov.db.prepare("SELECT id FROM workspaces WHERE status='active'").all() as Array<{ id: string }>)
    .flatMap(({ id }) => activeFacts(gov, id).models.map((model) => modelAnswer(gov, id, model, now, MODEL_WAIT_MS).catch(() => ({ reachable: false })))));
  const settled = answers.filter((answer) => answer !== undefined);
  return {
    runnersOnline: runners.filter((runner) => runner.online).length, runnersTotal: runners.length,
    modelsReachable: settled.filter((answer) => answer.reachable).length, modelsTotal: settled.length, auditProblem: await auditProblem(gov, now),
  };
}

const snapshotOf = (db: Db, workspaceId: string): string => (db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(workspaceId) as { digest: string }).digest;

/** The first line that says something, without the marks Markdown puts around it, cut to a card's length. */
function firstLine(text: string): string {
  const lines = text.split("\n").map((one) => ({ heading: /^\s*#{1,6}\s/u.test(one), said: one.replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/u, "").replace(/\*\*|`/gu, "").trim() })).filter((one) => /[\p{L}\p{N}]/u.test(one.said));
  // A heading such as "## Result" says nothing of what came back: the first line under it does.
  const line = (lines.find((one) => !one.heading) ?? lines[0])?.said ?? "";
  return line.length > LINE ? `${line.slice(0, LINE - 1).trimEnd()}…` : line;
}

/** The goals of a workspace that are not over, of real work. */
export const OPEN_GOALS = `SELECT COUNT(*) AS n FROM tasks INDEXED BY tasks_workspace_state_created WHERE workspace_id = ? AND state IN ('waiting','ready','running') AND parent_id IS NULL AND ${REAL_WORK("created_by")}`;
/** The tasks under a goal, and the goals, that ended since a time, counted from an index alone. */
export const ENDED_TASKS = `SELECT state, COUNT(*) AS n FROM tasks INDEXED BY tasks_workspace_finished WHERE workspace_id = ? AND finished_at_ms >= ? AND parent_id IS NOT NULL AND state IN ('done','failed') AND ${REAL_WORK("created_by")} GROUP BY state`;
export const ENDED_GOALS = `SELECT finished_at_ms / ${DAY_MS} AS day, state, COUNT(*) AS n FROM tasks INDEXED BY tasks_workspace_finished WHERE workspace_id = ? AND finished_at_ms >= ? AND parent_id IS NULL AND state IN ('done','failed') AND ${REAL_WORK("created_by")} GROUP BY day, state`;

/** What of a workspace's card is counted over many tasks: read anew only once its tasks changed, or a minute passed. */
interface Counted { readonly running: number; readonly finished: ReadonlyArray<{ day: string; state: string; n: number }>; readonly hour: { readonly done: number; readonly failed: number; readonly goals: { readonly done: number; readonly failed: number } } }
function counted(db: Db, workspaceId: string, since: number, now: number): Counted {
  return remember(db, `counted ${workspaceId}`, `${revisionsOf(db).work(workspaceId)} ${since} ${Math.floor(now / 60_000)}`, () => {
    const hour = rows<{ state: string; n: number }>(db, ENDED_TASKS, workspaceId, now - HOUR_MS);
    const of = (state: string): number => hour.find((row) => row.state === state)?.n ?? 0;
    // The goals themselves, by the statement that counts them by day over a shorter window.
    const goals = rows<{ state: string; n: number }>(db, ENDED_GOALS, workspaceId, now - HOUR_MS);
    const goalsOf = (state: string): number => goals.filter((row) => row.state === state).reduce((sum, row) => sum + row.n, 0);
    return {
      // The goals started or running that wait for nothing from a person: those not over, but for those with a task that waits.
      running: (db.prepare(OPEN_GOALS).get(workspaceId) as { n: number }).n - waitingOf(db, workspaceId).openGoals.size,
      // Counted by the number of the day, and named once for each day: naming the day of every goal costs more than counting them.
      finished: rows<{ day: number; state: string; n: number }>(db, ENDED_GOALS, workspaceId, since).map((row) => ({ ...row, day: utcDay(row.day * DAY_MS) })),
      hour: { done: of("done"), failed: of("failed"), goals: { done: goalsOf("done"), failed: goalsOf("failed") } },
    };
  });
}

/** The goals of a workspace with a task that waits for a person, the one that changed last first, as many as Home may show. */
function asking(db: Db, workspaceId: string): Array<{ id: string; at: number }> {
  const found = new Map<string, number>();
  // Read from the newest waiting task back, and no further than the goals that are shown.
  for (const row of db.prepare(`SELECT root_id AS id, updated_at_ms AS at FROM tasks INDEXED BY tasks_workspace_state WHERE workspace_id = ? AND state = 'needs_you' AND ${REAL_WORK("created_by")} ORDER BY updated_at_ms DESC`).iterate(workspaceId) as IterableIterator<{ id: string; at: number }>) {
    if (!found.has(row.id)) found.set(row.id, row.at);
    if (found.size === HOME_GOALS) break;
  }
  return [...found].map(([id, at]) => ({ id, at }));
}

/** The goals of a workspace under way, running ones first, each state read from the one that changed last. */
function underWay(db: Db, workspaceId: string, limit: number): Array<{ id: string; at: number; running: number }> {
  return (["running", "ready", "waiting"] as const).flatMap((state) => rows<{ id: string; at: number; running: number }>(db, `SELECT id, updated_at_ms AS at, state = 'running' AS running FROM tasks INDEXED BY tasks_workspace_state
    WHERE workspace_id = ? AND state = ? AND parent_id IS NULL AND ${REAL_WORK("created_by")} ORDER BY updated_at_ms DESC, rowid DESC LIMIT ?`, workspaceId, state, limit));
}

/**
 * The goals Home shows, of these workspaces: those with a task that waits for a person first, then those under way, then those that ended
 * in the last two days, twelve in all. Each workspace is asked for its own few of each, and only those twelve are read further, along
 * `tasks_root`, `checks_task` and the attempts' indexes.
 */
function homeGoals(gov: Gov, ids: readonly string[], now: number, mine: ReadonlySet<string>): OverviewGoal[] {
  const { db } = gov;
  const waiting = ids.flatMap((id) => asking(db, id)).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, HOME_GOALS);
  const most = HOME_GOALS + waiting.length;
  const open = ids.flatMap((id) => underWay(db, id, most)).sort((a, b) => b.running - a.running || b.at - a.at).slice(0, most);
  const ended = ids.flatMap((id) => rows<{ id: string; at: number }>(db, `SELECT id, finished_at_ms AS at FROM tasks INDEXED BY tasks_workspace_finished WHERE workspace_id = ? AND finished_at_ms >= ? AND parent_id IS NULL AND state IN ('done','failed','stopped') AND ${REAL_WORK("created_by")} ORDER BY finished_at_ms DESC, rowid DESC LIMIT ?`, id, now - ENDED_MS, most))
    .sort((a, b) => b.at - a.at).slice(0, most);
  const chosen = [...new Set([...waiting, ...open, ...ended].map((row) => row.id))].slice(0, HOME_GOALS);
  if (chosen.length === 0) return [];
  const wanted = JSON.stringify(chosen);
  const inChosen = "IN (SELECT value FROM json_each(?))";
  const summary = new Map(summaries(gov, `t.id ${inChosen}`, wanted).map((task) => [task.id, task]));
  const links = linksOf(db, chosen);
  /** The first row of each goal in the order the query gives them. */
  const first = <T extends { root: string }>(list: readonly T[]): Map<string, T> => new Map([...list].reverse().map((row) => [row.root, row]));
  const needs = first(rows<{ root: string; id: string; needs_json: string }>(db, `SELECT root_id AS root, id, needs_json FROM tasks WHERE root_id ${inChosen} AND state='needs_you' AND needs_json IS NOT NULL ORDER BY updated_at_ms, rowid`, wanted));
  const running = first(rows<{ root: string; agent: string; kind: AttemptKind; verifies: number; title: string; step_id: string | null }>(db, `SELECT t.root_id AS root, a.agent, a.kind, json_type(a.payload_json, '$.verify') IS NOT NULL AS verifies, t.title, t.step_id FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id ${inChosen} AND a.state='running' ORDER BY a.started_at_ms DESC, a.rowid DESC`, wanted));
  // A goal none of whose work runs may be waiting for something outside: the queued attempt that carries the wait says what.
  const waits = new Map<string, { why: string; until: number }>();
  for (const attempt of rows<AttemptRow & { root: string }>(db, `SELECT t.root_id AS root, a.* FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id ${inChosen} AND a.state='queued' AND json_type(a.payload_json, '$.wait') IS NOT NULL ORDER BY a.rowid`, wanted)) {
    const wait = waits.has(attempt.root) ? null : waitBlock(db, attempt, now);
    if (wait) waits.set(attempt.root, { why: wait.why, until: wait.until });
  }
  const done = JSON.stringify(chosen.filter((id) => summary.get(id)?.state === "done"));
  const failed = JSON.stringify(chosen.filter((id) => summary.get(id)?.state === "failed"));
  // The done goals in which a change of the workspace's files was approved and made, along `approvals_task`.
  const changes = new Set(rows<{ root: string }>(db, `SELECT DISTINCT t.root_id AS root FROM tasks t CROSS JOIN approvals p ON p.task_id = t.id WHERE t.root_id ${inChosen} AND p.tool='workspace.fix' AND p.state='approved'
    AND EXISTS (SELECT 1 FROM tool_calls c WHERE c.approval_id = p.id AND c.outcome='succeeded')`, done).map((row) => row.root));
  // What came back: the goal's own result, else that of the task of it that finished last.
  const results = first(rows<{ root: string; result: string }>(db, `SELECT root_id AS root, result FROM tasks WHERE root_id ${inChosen} AND result IS NOT NULL AND result != '' ORDER BY id = root_id DESC, finished_at_ms DESC, rowid DESC`, done));
  const failures = first(rows<{ root: string; failure_json: string }>(db, `SELECT t.root_id AS root, a.failure_json FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id ${inChosen} AND t.state='failed' AND a.failure_json IS NOT NULL ORDER BY a.finished_at_ms DESC, a.rowid DESC`, failed));
  return chosen.flatMap((id): OverviewGoal[] => {
    const task = summary.get(id);
    if (!task) return [];
    const chain = links.get(id) ?? [];
    const need = needs.get(id);
    // A goal none of whose work is at a runner waits, whatever the record calls it.
    const state = need ? "needs_you" : task.idle ? "waiting" : task.state;
    const run = running.get(id);
    const came = results.get(id);
    const why = failures.get(id);
    const outside = waits.get(id);
    // Why its next work has not started, as the queue says it (a model it may not be sent to, no room, a limit).
    const queued = need || run || outside || task.finishedAt !== null ? null : queuedOf(gov, id);
    const doing: OverviewDoing | null =
      need ? { kind: "needs", taskId: need.id, need: json<TaskNeed>(need.needs_json) as TaskNeed, mine: mine.has(need.id) } :
      run ? { kind: "running", agent: run.agent, attempt: run.kind, ...(run.verifies === 1 ? { verify: true as const } : {}), title: run.title, stepId: run.step_id } :
      outside ? { kind: "outside", ...outside } :
      queued ? { kind: "queued", wait: queued.wait } :
      came ? { kind: "result", text: firstLine(came.result) } :
      why ? { kind: "failure", text: firstLine((json<AttemptFailure>(why.failure_json) as AttemptFailure).detail) } : null;
    return [{
      taskId: id, workspaceId: task.workspaceId, title: task.title, state,
      paused: task.paused,
      steps: { total: chain.length, done: chain.filter((link) => link === "done" || link === "verified").length, verified: chain.filter((link) => link === "verified").length },
      links: chain, ...(task.waived ? { waived: true as const } : {}), ...(task.unmade ? { unmade: true as const } : {}), ...(task.heals || task.learns || task.play === OPTIMIZE_PLAY ? { made: true as const } : {}), ...(changes.has(id) ? { changed: true as const } : {}), doing, microUsd: task.microUsd, ...(task.unpriced ? { unpriced: true as const } : {}), ...(task.tokens !== undefined ? { tokens: task.tokens } : {}), updatedAt: task.updatedAt,
    }];
  });
}

export function registerOverview({ gov }: Governor): void {
  gov.registry.query("overview", async (ctx, input): Promise<Overview> => {
    const { user, db } = ctx;
    if (!user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    const now = ctx.now();
    const visible = visibleWorkspaces(gov, user.id);
    if (input.workspaceId !== undefined && !visible.some((workspace) => workspace.id === input.workspaceId)) throw new BrainError("NOT_FOUND", "Workspace not found");
    // The health of the instance belongs to the answer about everything.
    const health = user.instanceAdmin && input.workspaceId === undefined ? await healthOf(gov, now) : null;
    const mine = visible.filter((workspace) => workspace.status === "active" && (input.workspaceId === undefined || workspace.id === input.workspaceId)).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    if (mine.length === 0) return { workspaces: [], needsYou: [], running: [], goals: [], events: [], goalsDone: [], health, suggestions: [] };
    const ids = mine.map((workspace) => workspace.id);
    const inMine = `IN (${marks(ids)})`;
    const days = windowOf(now);
    const today = days[DAYS - 1] as string;
    const since = Date.parse(`${days[0]}T00:00:00Z`);
    const byWorkspace = <T extends { workspace_id: string }>(list: readonly T[]): Map<string, T[]> => {
      const out = new Map<string, T[]>();
      for (const row of list) out.set(row.workspace_id, [...(out.get(row.workspace_id) ?? []), row]);
      return out;
    };

    // What the caller can decide, as the inbox counts it.
    const { mine: waiting } = waitingIn(gov, mine, now);
    const decisions = new Map<string, number>();
    for (const one of waiting) decisions.set(one.workspaceId, (decisions.get(one.workspaceId) ?? 0) + 1);
    // An attempt that waits for its next try waits for no runner yet, so it is not counted as queued.
    const attemptCounts = byWorkspace(rows<{ workspace_id: string; state: string; n: number }>(db, `SELECT workspace_id, state, COUNT(*) AS n FROM attempts WHERE workspace_id ${inMine} AND state IN ('queued','offered','running') AND (state != 'queued' OR available_at_ms <= ?) GROUP BY workspace_id, state`, ...ids, now));
    const spent = byWorkspace(rows<{ workspace_id: string; day: string; micro: number }>(db, `SELECT u.workspace_id, u.day, COALESCE(SUM(${COST}), 0) AS micro FROM usage u INDEXED BY usage_workspace_day WHERE u.workspace_id ${inMine} AND u.day >= ? GROUP BY u.workspace_id, u.day`, ...ids, days[0]));
    const last = new Map(ids.map((id) => [id, (db.prepare("SELECT MAX(updated_at_ms) AS at FROM tasks WHERE workspace_id=?").get(id) as { at: number | null }).at]));

    const workspaces = mine.map((workspace): OverviewWorkspace => {
      const { running, finished, hour } = counted(db, workspace.id, since, now);
      const done = new Map<string, number>();
      let failedToday = 0;
      for (const row of finished) {
        if (row.state === "done") done.set(row.day, row.n);
        else if (row.day === today) failedToday = row.n;
      }
      const cost = new Map((spent.get(workspace.id) ?? []).map((row) => [row.day, row.micro]));
      const series = days.map((day): OverviewDay => ({ day, done: done.get(day) ?? 0, microUsd: cost.get(day) ?? 0 }));
      const facts = activeFacts(gov, workspace.id);
      return {
        id: workspace.id, slug: workspace.slug, name: workspace.name, role: workspace.role, visibility: workspace.visibility, platform: workspace.platform, updates: updatesOf(gov, facts).length, viaPublic: workspace.viaPublic, projects: [...facts.projects], needsYou: decisions.get(workspace.id) ?? 0, running,
        doneToday: done.get(today) ?? 0, failedToday, lastHour: hour,
        attemptsRunning: (attemptCounts.get(workspace.id) ?? []).filter((row) => row.state !== "queued").reduce((sum, row) => sum + row.n, 0), attemptsWaiting: (attemptCounts.get(workspace.id) ?? []).find((row) => row.state === "queued")?.n ?? 0, spend: { todayMicroUsd: spentToday(gov, workspace.id), capMicroUsd: facts.capMicroUsd, unpriced: hasUnpricedModel(gov, workspace.id, facts) }, lastActivityAt: last.get(workspace.id) ?? null, days: series,
      };
    });
    const named = new Map(mine.map((workspace) => [workspace.id, workspace]));
    const place = (task: { workspaceId: string }): { workspaceName: string; workspaceSlug: string } => ({ workspaceName: named.get(task.workspaceId)?.name ?? "", workspaceSlug: named.get(task.workspaceId)?.slug ?? "" });

    // A call waits for an approval only while its task is `needs_you`, so the waiting tasks are the whole list.
    const actionable = ids.filter((id) => !named.get(id)?.viaPublic);
    const first = waiting.filter((one) => one.kind !== "memory").slice(0, NEEDS_LIMIT).map((one) => one.taskId as string);
    const found = new Map(summaries(gov, "t.id IN (SELECT value FROM json_each(?))", JSON.stringify(first)).map((task) => [task.id, task]));
    const waitingTasks = first.flatMap((id) => found.get(id) ?? []);
    const tools = new Map(rows<{ id: string; tool: string }>(db, "SELECT id, tool FROM approvals WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(waitingTasks.flatMap((task) => (task.needs?.kind === "approval" ? [task.needs.approvalId] : [])))).map((row) => [row.id, row.tool]));
    const needsYou = waitingTasks.map((task): OverviewNeed => ({ ...task, ...place(task), tool: task.needs?.kind === "approval" ? (tools.get(task.needs.approvalId) ?? null) : null }));

    const attempts = rows<{ id: string; kind: OverviewRun["kind"]; agent: string; workspace_id: string; task_id: string; started_at_ms: number | null; root_id: string; title: string; step_id: string | null; created_by: string; goal_title: string; micro: number }>(db,
      `SELECT a.id, a.kind, a.agent, a.workspace_id, a.task_id, a.started_at_ms, t.root_id, t.title, t.step_id, t.created_by, r.title AS goal_title, COALESCE(${COST}, 0) AS micro
       FROM attempts a JOIN tasks t ON t.id = a.task_id JOIN tasks r ON r.id = t.root_id LEFT JOIN usage u ON u.attempt_id = a.id
       WHERE a.workspace_id ${inMine} AND a.state='running' ORDER BY a.started_at_ms DESC LIMIT ?`, ...ids, RUNNING_LIMIT);
    const runningNow = attempts.map((attempt): OverviewRun => ({
      attemptId: attempt.id, kind: attempt.kind, agent: attempt.agent, workspaceId: attempt.workspace_id, ...place({ workspaceId: attempt.workspace_id }), rootId: attempt.root_id, taskId: attempt.task_id,
      goalTitle: attempt.goal_title, ...namedByBrain(attempt), title: attempt.title, stepId: attempt.step_id, startedAt: attempt.started_at_ms, microUsd: attempt.micro,
    }));

    // The Live feed: what happened to tasks lately, from the audit events; and every goal that finished in the last hour.
    // The floor is found by halving the chain, whose positions have no gaps, so that neither history nor the window is walked.
    const floor = (db.prepare(BEFORE).get({ cut: gov.clock.nowMs() - EVENT_WINDOW_MS }) as { seq: number } | undefined)?.seq ?? 0;
    const happened = rows<{ seq: number; type: OverviewEvent["type"]; workspace_id: string; subject: string; at: number; payload: string }>(db,
      `SELECT seq, type, workspace_id, subject, created_at_ms AS at, payload_json AS payload FROM events NOT INDEXED WHERE seq > ? AND workspace_id ${inMine} AND type IN (${marks(EVENT_TYPES)}) ORDER BY seq DESC LIMIT ?`, floor, ...ids, ...EVENT_TYPES, EVENT_LIMIT);
    const taskOf = (row: { subject: string; payload: string }): string => (row.subject.startsWith("task:") ? row.subject.slice(5) : (JSON.parse(row.payload) as { taskId?: string }).taskId ?? "");
    const tasks = new Map(summaries(gov, "t.id IN (SELECT value FROM json_each(?))", JSON.stringify(happened.map(taskOf))).map((task) => [task.id, task]));
    const events = happened.flatMap((row): OverviewEvent[] => {
      const task = tasks.get(taskOf(row));
      if (!task || task.evaluation) return [];
      const payload = JSON.parse(row.payload) as { need?: { kind?: OverviewEvent["need"] }; pass?: boolean };
      return [{ id: row.seq, at: row.at, type: row.type, workspaceId: row.workspace_id, taskId: task.id, rootId: task.rootId, goalTitle: task.goalTitle, title: task.title, stepId: task.stepId, agent: task.agent, goal: task.parentId === null, need: row.type === "task.needs_you" ? (payload.need?.kind ?? null) : null, pass: row.type === "task.checked" ? (payload.pass ?? null) : null, ...(row.type === "task.done" && task.unmade ? { unmade: true as const } : {}) }];
    });
    // The latest of each workspace, read from the newest back and no further than are shown: a busy hour holds far more.
    const goalsDone = ids.flatMap((id) => rows<{ id: string; title: string; at: number; unmade: number }>(db, `SELECT t.id, t.title, t.finished_at_ms AS at, ${UNMADE} AS unmade FROM tasks t INDEXED BY tasks_workspace_finished WHERE t.workspace_id = ? AND t.finished_at_ms >= ? AND t.parent_id IS NULL AND t.state = 'done' AND ${REAL_WORK("t.created_by")} ORDER BY t.finished_at_ms DESC LIMIT ?`, id, now - HOUR_MS, GOALS_LIMIT)
      .map((row) => ({ id: row.id, title: row.title, workspaceId: id, at: row.at, ...(row.unmade === 1 ? { unmade: true as const } : {}) }))).sort((a, b) => b.at - a.at).slice(0, GOALS_LIMIT);
    // Every decision the caller can take, not only the first listed: a card says whose its own is.
    const goals = homeGoals(gov, input.workspaceId === undefined ? actionable : ids, now, new Set(waiting.flatMap((one) => one.taskId ?? [])));
    // What an admin could save as a Play or a schedule; only they may write the files. A token is offered none.
    const worked = new Map(workspaces.map((workspace) => [workspace.id, workspace.lastActivityAt ?? 0]));
    const administered = isTokenId(user.id) ? [] : mine.filter((workspace) => workspace.role === "admin" && !workspace.viaPublic).sort((a, b) => (worked.get(b.id) ?? 0) - (worked.get(a.id) ?? 0)).slice(0, SUGGESTING);
    const suggestions = suggestionsFor(gov, administered.map((workspace) => ({ id: workspace.id, digest: snapshotOf(db, workspace.id) })), now).sort((a, b) => b.count - a.count).slice(0, SUGGESTIONS);
    return { workspaces, needsYou, running: runningNow, goals, events, goalsDone, health, suggestions };
  });
}
