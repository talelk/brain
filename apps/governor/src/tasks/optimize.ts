import { canonicalJsonBytes, OPTIMIZE_PLAY, OPTIMIZER_AGENT, ROUTING_DEFAULTS, STRATEGY_MIN_GOALS, WATCH_GOALS, type ApprovalSubject, type JsonValue, type SnapshotManifest, type StrategyFinding, type StrategyMeasure } from "@brain/contracts";
import { tx, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { errorFields, log } from "../log";
import { COST, REAL_WORK } from "../sql";
import { currentText } from "../tools/fix";
import { ToolRefusal } from "../tools/schema";
import { activeManifest, getWorkspace } from "../workspace/store";
import { median, STATS_DAYS } from "./stats";
import { startRefusal } from "./starters";
import { taskOf, type TaskRow } from "./rows";
import { insertTask, queueAttempt, setState } from "./store";
import { fileOf, findingsOf } from "./strategy";

/**
 * What the `optimizer` may change, and what becomes of it (docs/model.md, "Improving how work is done"). A change it proposes is only one
 * Brain's own findings back; once an admin approved it and it is applied, the goals worked on it are watched, and when they did worse a goal
 * proposes to take it back. Nothing is applied without that approval. The watches are kept in `instance`, their history in the audit log.
 */
const DAY_MS = 86_400_000;
/** The goals before a change that it is compared with: the newest. */
const BEFORE_GOALS = 50;
/** Acceptance that fell by this much, or a median cost that rose by more than this share, is worse. */
const FELL = 0.1;
const ROSE = 0.05;

/** A goal that proposes to take a change back: `revert:<approval of the change>`. */
const REVERT = "revert:";
export const revertedBy = (task: Pick<TaskRow, "created_by">): string | undefined => (task.created_by.startsWith(REVERT) ? task.created_by.slice(REVERT.length) : undefined);
/** Whether an attempt may propose an optimization: the Play and the agent are the base pack's own. */
export const optimizes = (root: Pick<TaskRow, "play">, task: Pick<TaskRow, "agent">, agent: string): boolean => root.play === OPTIMIZE_PLAY && agent === OPTIMIZER_AGENT && task.agent === OPTIMIZER_AGENT;

interface File { readonly path: string; readonly content: string }
/** An applied change that is watched, or was: what it wrote, what there was before, and what the goals before it came to. */
interface Watch {
  readonly approvalId: string; readonly taskId: string; readonly appliedAt: number; readonly message: string; readonly agents: readonly string[]; readonly plays: readonly string[];
  readonly expected: readonly StrategyFinding[]; readonly replaces: readonly File[]; readonly wrote: readonly File[]; readonly before: StrategyMeasure; readonly seen: number;
}

const keyOf = (workspaceId: string): string => `strategy:${workspaceId}`;
const watchesOf = (db: Db, workspaceId: string): Watch[] => {
  const row = db.prepare("SELECT value FROM instance WHERE key=?").get(keyOf(workspaceId)) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as Watch[]) : [];
};
const keep = (db: Db, workspaceId: string, watches: readonly Watch[]): void => {
  if (watches.length === 0) db.prepare("DELETE FROM instance WHERE key=?").run(keyOf(workspaceId));
  else db.prepare("INSERT INTO instance(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(keyOf(workspaceId), JSON.stringify(watches));
};

// --- what may be proposed ---

const same = (one: unknown, other: unknown): boolean => Buffer.compare(canonicalJsonBytes((one ?? null) as JsonValue), canonicalJsonBytes((other ?? null) as JsonValue)) === 0;
const differing = (one: object, other: object): string[] => [...new Set([...Object.keys(one), ...Object.keys(other)])].filter((key) => !same((one as Record<string, unknown>)[key], (other as Record<string, unknown>)[key]));
/** An agent as its files say it, without where they come from. */
const said = (agent: SnapshotManifest["agents"][string]): Record<string, unknown> => {
  const { source: _source, overridden: _overridden, replaces: _replaces, ...rest } = agent as SnapshotManifest["agents"][string] & { replaces?: string };
  return rest;
};
const AGENT_PATH = /^agents\/([^/]+)\/agent\.toml$/u;
const PLAY_PATH = /^plays\/([^/]+)\.toml$/u;
const LISTED = "workspace.stats lists what Brain found; propose only what answers a finding that is fixable";
/** What of a file the optimizer may change: how an agent is routed and what it may use; what a step is told and how many rounds it gets. */
const AGENT_KEYS = ["routing", "model", "limits"];

/**
 * Checks a change the optimizer proposes against what Brain found (`findings`): every file it writes is the `agent.toml` of an agent or the
 * Play a fixable finding names, and nothing else of it changes. Returns the findings the change answers, which the approval shows as what it
 * is expected to do; refuses in words the agent can act on.
 */
function backedBy(active: SnapshotManifest, after: SnapshotManifest, written: readonly string[], findings: readonly StrategyFinding[]): StrategyFinding[] {
  const fixable = findings.filter((finding) => finding.fixable);
  if (fixable.length === 0) throw new ToolRefusal(`Brain finds nothing it may change: optimize proposes only from at least ${STRATEGY_MIN_GOALS} verified goals of one kind. Say what you found and stop`);
  /** The findings the change answers, each as the change answers it. */
  const answered = new Map<StrategyFinding, StrategyFinding>();
  const backed = (found: StrategyFinding | undefined, why: string): StrategyFinding => {
    if (!found) throw new ToolRefusal(`${why}. ${LISTED}`);
    if (!answered.has(found)) answered.set(found, found);
    return found;
  };
  for (const path of written) {
    const agent = AGENT_PATH.exec(path)?.[1];
    const play = PLAY_PATH.exec(path)?.[1];
    if (agent !== undefined) {
      const [was, is] = [active.agents[agent], after.agents[agent]];
      if (!was || !is) throw new ToolRefusal(`optimize adds and removes no agent: ${path}`);
      const keys = differing(said(was), said(is));
      const other = keys.find((key) => !AGENT_KEYS.includes(key));
      if (other !== undefined) throw new ToolRefusal(`optimize changes only routing and limits of an agent, not "${other}" of ${agent}: keep every other line as it is`);
      if (keys.length === 0) throw new ToolRefusal(`${path} changes nothing optimize may change`);
      const mine = fixable.filter((finding) => finding.agent === agent);
      if (keys.includes("routing") || keys.includes("model")) {
        const found = backed(mine.find((finding) => finding.kind === "model"), `No finding says another model would do the work of ${agent}`);
        const route = is.routing;
        if (!route || is.model !== undefined || !same(route.models, [found.model, found.current]) || route.min_acceptance < ROUTING_DEFAULTS.min_acceptance || route.min_samples < STRATEGY_MIN_GOALS) {
          throw new ToolRefusal(`Give ${agent} [routing] models = ["${found.model}", "${found.current}"] (the cheaper first, the trusted one last), with min_acceptance at least ${ROUTING_DEFAULTS.min_acceptance}, min_samples at least ${STRATEGY_MIN_GOALS} and no \`model\``);
        }
      }
      if (keys.includes("limits")) {
        const found = mine.find((finding) => finding.kind === "limits");
        if (!found) throw new ToolRefusal(`No finding says the limits of ${agent} are far above use. ${LISTED}`);
        const changed = differing(was.limits, is.limits) as Array<keyof typeof is.limits>;
        for (const limit of changed) {
          const one = found.limits!.find((entry) => entry.name === limit);
          if (!one) throw new ToolRefusal(`No finding says limits.${limit} of ${agent} is far above use: keep it`);
          if (is.limits[limit] < one.used || is.limits[limit] >= one.before || is.limits[limit] <= 0) throw new ToolRefusal(`limits.${limit} of ${agent} is lowered only: to at least the ${one.used} a round used, and under ${one.before}`);
        }
        // What is expected is what this change sets, not what Brain would have set.
        answered.set(found, { ...found, limits: found.limits!.filter((entry) => changed.includes(entry.name)).map((entry) => ({ ...entry, after: is.limits[entry.name] })) });
      }
    } else if (play !== undefined) {
      const [was, is] = [active.plays[play], after.plays[play]];
      if (!was || !is) throw new ToolRefusal(`optimize adds and removes no Play: ${path}`);
      const bare = (spec: typeof was): unknown => { const { source: _source, replaces: _replaces, ...rest } = spec as typeof was & { replaces?: string }; return { ...rest, step: rest.step.map(({ goal: _goal, max_rounds: _rounds, ...step }) => step) }; };
      if (!same(bare(was), bare(is))) throw new ToolRefusal(`optimize changes only what a step of ${play} is told (goal) and its max_rounds: keep every other line as it is`);
      const steps = is.step.filter((step, at) => !same(step.goal, was.step[at]?.goal) || step.max_rounds !== was.step[at]?.max_rounds);
      if (steps.length === 0) throw new ToolRefusal(`${path} changes nothing optimize may change`);
      for (const step of steps) backed(fixable.find((finding) => finding.kind === "check" && finding.play === play && finding.step === step.id), `No finding comes back at the step ${step.id} of ${play}`);
    } else throw new ToolRefusal(`${path} is not a file optimize may change: only agents/<name>/agent.toml and plays/<name>.toml`);
  }
  return [...answered.values()];
}

/** The files a change writes over, as they were: what a revert writes back. */
export function replacedBy(gov: Gov, workspaceId: string, written: readonly string[]): File[] {
  const workspace = getWorkspace(gov.db, workspaceId);
  const manifest = activeManifest(gov, workspaceId);
  return written.flatMap((path) => { const content = currentText(gov, workspace.slug, manifest, path); return content === undefined ? [] : [{ path, content }]; });
}

/** The findings a proposal may answer, for the optimizer's own call. */
export const checkOptimization = (gov: Gov, workspaceId: string, after: SnapshotManifest, written: readonly string[]): StrategyFinding[] => {
  const active = activeManifest(gov, workspaceId);
  return backedBy(active, after, written, findingsOf(gov, workspaceId).findings.filter((finding) => fileOf(finding) !== undefined));
};

/** What a revert goal may write: exactly the files as they were before the change, while nobody changed them since. */
export function checkRevert(gov: Gov, task: TaskRow, files: ReadonlyArray<File>): void {
  const approvalId = revertedBy(task)!;
  const subject = subjectOf(gov.db, approvalId);
  const before = subject?.replaces ?? [];
  const wrote = ((subject?.input ?? {}) as { files?: File[] }).files ?? [];
  const asked = files.length === before.length && files.every((file) => before.some((one) => one.path === file.path && one.content === file.content));
  if (!asked) throw new ToolRefusal("A revert writes back exactly the files your goal gives, each whole, and nothing else");
  const workspace = getWorkspace(gov.db, task.workspace_id);
  const manifest = activeManifest(gov, workspace.id);
  const moved = wrote.find((file) => currentText(gov, workspace.slug, manifest, file.path) !== file.content);
  if (moved) throw new ToolRefusal(`${moved.path} was changed after the change you take back, so writing the earlier file would undo that too. Say so and stop: an admin decides`);
}

const subjectOf = (db: Db, approvalId: string): ApprovalSubject | undefined => {
  const row = db.prepare("SELECT subject_json AS subject FROM approvals WHERE id=?").get(approvalId) as { subject: string } | undefined;
  return row ? (JSON.parse(row.subject) as ApprovalSubject) : undefined;
};

// --- watching what was applied ---

const MEASURED = `WITH named AS (
    SELECT t.root_id AS id FROM json_each(@agents) a CROSS JOIN usage u INDEXED BY usage_agent ON u.workspace_id = @workspace AND u.agent = a.value AND u.day >= @day CROSS JOIN tasks t ON t.id = u.task_id
    UNION SELECT r.id FROM json_each(@plays) p CROSS JOIN tasks r INDEXED BY tasks_workspace_created ON r.workspace_id = @workspace AND r.created_at_ms >= @from AND r.play = p.value AND r.parent_id IS NULL)
  SELECT (r.state = 'done' AND NOT EXISTS (SELECT 1 FROM tasks t CROSS JOIN checks c ON c.task_id = t.id WHERE t.root_id = r.id AND c.pass = 0)
      AND NOT EXISTS (SELECT 1 FROM tasks t CROSS JOIN events e ON e.subject = 'task:' || t.id AND e.type = 'task.waived' WHERE t.root_id = r.id)) AS accepted,
    (SELECT COALESCE(SUM(${COST}), 0) FROM tasks t CROSS JOIN usage u ON u.task_id = t.id WHERE t.root_id = r.id) AS micro
  FROM named CROSS JOIN tasks r ON r.id = named.id
  WHERE r.parent_id IS NULL AND r.state IN ('done', 'failed') AND r.created_at_ms >= @from AND r.created_at_ms < @to AND ${REAL_WORK("r.created_by")}
    AND r.created_by NOT GLOB 'revert:*' AND COALESCE(r.play, '') != '${OPTIMIZE_PLAY}'`;

/** How the goals that an agent worked on, or that ran a Play, came out: those started between `from` and `to`, the first or the newest `limit` that ended. */
function measure(db: Db, workspaceId: string, of: Pick<Watch, "agents" | "plays">, from: number, to: number, limit: number, newest: boolean): StrategyMeasure {
  const rows = db.prepare(`${MEASURED} ORDER BY r.finished_at_ms ${newest ? "DESC" : "ASC"} LIMIT @limit`).all({
    workspace: workspaceId, agents: JSON.stringify(of.agents), plays: JSON.stringify(of.plays), from, to, limit, day: new Date(from).toISOString().slice(0, 10),
  }) as Array<{ accepted: number; micro: number }>;
  const priced = rows.filter((row) => row.micro > 0);
  return { goals: rows.length, acceptance: rows.length === 0 ? null : rows.filter((row) => row.accepted === 1).length / rows.length, medianMicroUsd: priced.length * 2 > rows.length ? median(priced.map((row) => row.micro)) : null };
}

/** In the transaction that applies an approved change of the optimizer: from now its goals are watched. */
export function startWatch(gov: Gov, task: TaskRow, approvalId: string, commit: string): void {
  const subject = subjectOf(gov.db, approvalId);
  if (!subject?.expected) return;
  const now = gov.clock.nowMs();
  const input = subject.input as unknown as { files: File[]; message: string };
  const agents = [...new Set(subject.expected.flatMap((finding) => (finding.kind !== "check" && finding.agent ? [finding.agent] : [])))];
  const plays = [...new Set(subject.expected.flatMap((finding) => (finding.kind === "check" && finding.play ? [finding.play] : [])))];
  const before = measure(gov.db, task.workspace_id, { agents, plays }, now - STATS_DAYS * DAY_MS, now, BEFORE_GOALS, true);
  const watch: Watch = { approvalId, taskId: task.id, appliedAt: now, message: input.message.trim().slice(0, 160), agents, plays, expected: subject.expected, replaces: subject.replaces ?? [], wrote: input.files, before, seen: 0 };
  keep(gov.db, task.workspace_id, [...watchesOf(gov.db, task.workspace_id), watch]);
  append(gov.db, { type: "strategy.applied", workspaceId: task.workspace_id, subject: keyOf(task.workspace_id), payload: { approvalId, taskId: task.id, commit, message: watch.message, expected: watch.expected as unknown as JsonValue, before: before as unknown as JsonValue }, actor: SYSTEM });
}

/** Whether the goals after a change did worse than those before it. */
const worse = (before: StrategyMeasure, after: StrategyMeasure): boolean =>
  (before.acceptance !== null && after.acceptance !== null && before.acceptance - after.acceptance >= FELL - 1e-9)
  || (before.medianMicroUsd !== null && after.medianMicroUsd !== null && after.medianMicroUsd > before.medianMicroUsd * (1 + ROSE));

const percent = (value: number | null): string => (value === null ? "unknown" : `${Math.round(value * 100)}%`);
const dollars = (micro: number | null): string => (micro === null ? "unpriced" : `$${(micro / 1_000_000).toFixed(4)}`);

/**
 * Opens the goal that proposes to take a change back, for an admin to decide. A workspace whose files no longer have the optimizer to propose
 * it is asked directly: the goal waits for a person with the figures and the earlier files.
 */
function openRevert(gov: Gov, workspaceId: string, watch: Watch, after: StrategyMeasure): string | undefined {
  const workspace = getWorkspace(gov.db, workspaceId);
  if (workspace.status !== "active") return undefined;
  const agents = activeManifest(gov, workspaceId).agents;
  // An optimizer that takes no revert from Brain proposes nothing: the goal waits for a person.
  const refused = agents[OPTIMIZER_AGENT] === undefined ? `there is no agent ${OPTIMIZER_AGENT}` : startRefusal(agents, OPTIMIZER_AGENT, "revert");
  const proposes = refused === undefined;
  const files = watch.replaces.map((file) => `### ${file.path}\n\`\`\`\n${file.content}\`\`\``).join("\n\n");
  const figures = `The change "${watch.message}" made things worse over the ${after.goals} goals worked on it: accepted without a failed check ${percent(watch.before.acceptance)} before and ${percent(after.acceptance)} since; median cost ${dollars(watch.before.medianMicroUsd)} before and ${dollars(after.medianMicroUsd)} since.`;
  const goal = insertTask(gov, SYSTEM, {
    workspaceId, parent: null, snapshotDigest: workspace.snapshotDigest, title: `Revert: ${watch.message}`.slice(0, 200), agent: proposes ? OPTIMIZER_AGENT : null, state: proposes ? "ready" : "waiting", createdBy: `${REVERT}${watch.approvalId}`,
    goal: `${figures} ${proposes ? `Propose to take it back: call workspace.fix once with exactly the files below, each whole and unchanged, the message "Revert: ${watch.message}" and those figures as why. An admin decides.` : `These were the files before it. It was not proposed: ${refused}.`}\n\n${files}`,
  });
  if (proposes) queueAttempt(gov, { task: goal, kind: "work", agent: OPTIMIZER_AGENT });
  else setState(gov, goal, "needs_you", { need: { kind: "check", cause: "unchanged", findings: `${figures} No agent of this workspace can propose to take it back (${refused}): change the files yourself, then accept.` } });
  return goal.id;
}

function judge(gov: Gov, workspaceId: string): void {
  const { db } = gov;
  const watches = watchesOf(db, workspaceId);
  if (watches.length === 0) return;
  const left: Watch[] = [];
  const done: Array<{ watch: Watch; after: StrategyMeasure }> = [];
  for (const watch of watches) {
    const after = measure(db, workspaceId, watch, watch.appliedAt, Number.MAX_SAFE_INTEGER, WATCH_GOALS, false);
    if (after.goals >= WATCH_GOALS) done.push({ watch, after });
    else left.push({ ...watch, seen: after.goals });
  }
  keep(db, workspaceId, left);
  for (const { watch, after } of done) {
    const regressed = worse(watch.before, after);
    const revertTaskId = regressed ? openRevert(gov, workspaceId, watch, after) : undefined;
    append(db, { type: "strategy.watched", workspaceId, subject: keyOf(workspaceId), payload: { approvalId: watch.approvalId, verdict: regressed ? "regressed" : "kept", after: after as unknown as JsonValue, ...(revertTaskId ? { revertTaskId } : {}) }, actor: SYSTEM });
  }
}

/** Looks at the changes watched in a goal's workspace once it ended, in the transaction that ended it. Watching never keeps a goal from ending: what fails here is logged. */
export function watchStrategy(gov: Gov, rootId: string): void {
  try { tx(gov.db, () => judge(gov, taskOf(gov.db, rootId).workspace_id)); }
  catch (error) { log("error", "strategy.watch_failed", { taskId: rootId, ...errorFields(error) }); }
}

