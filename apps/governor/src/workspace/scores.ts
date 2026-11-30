import type { Digest, PackHeld, PackScore } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { evaluatedPack } from "../evaluation/results";
import { REAL_WORK } from "../tasks/store";
import { NOISE } from "../tools/repeats";
import { COST } from "../trust/usage";
import { listPacks, packDigest, readPack, releasedDirOf, releasedVersions } from "./files";
import { manifestOf } from "./store";

/**
 * Scorecards (docs/model.md, "Scorecards"): how the work of each release of a pack went over the last 30 days, read from the rows that
 * already exist. A task counts for the pack and release of its agent in the snapshot it ran on. Nothing is stored; the Packs tab reads the
 * figures kept for the minute of the Governor's clock.
 */
const SCORE_DAYS = 30;
/** The fewest goals whose shares say anything. */
const SCORE_MIN_GOALS = 5;
/** A release whose share of checked goals is this many points under the one before is held back. */
const DROP_POINTS = 10;
const DAY_MS = 86_400_000;

const ENDED = "('done','failed','stopped')";
const WAIVED = (task: string, round: string): string =>
  `EXISTS (SELECT 1 FROM events e JOIN checks w ON w.id = json_extract(e.payload_json, '$.checkId') AND w.round = ${round} WHERE e.subject = 'task:' || ${task} AND e.type = 'task.waived')`;
/** Whether a task waits for a person after a check of it failed: a release whose work stops there must not look as if it did none. */
const STUCK = (task: string): string =>
  `(${task}.state = 'needs_you' AND json_extract(${task}.needs_json, '$.kind') IN ('check','checkpoint') AND EXISTS (SELECT 1 FROM checks f WHERE f.task_id = ${task}.id AND f.pass = 0))`;
/** What a person did on one task: decisions on its calls, and what they said or changed of it; with `retries`, bringing it back too. */
const PERSON = (task: string, retries: boolean): string => `((SELECT COUNT(*) FROM approvals p WHERE p.task_id = ${task} AND p.standing = 0 AND p.decided_by IS NOT NULL)
  + (SELECT COUNT(*) FROM events e WHERE e.subject = 'task:' || ${task} AND e.actor_kind IN ('person','token') AND (e.type IN ('task.checked','task.answered','task.instructed','task.edited','task.handed_over','task.budget_raised','task.woken')${retries ? ` OR (e.type IN ('task.waiting','task.running') AND json_extract(e.payload_json, '$.from') IN ('failed','stopped'))` : ""})))`;

/** One task group per snapshot, agent and goal, of one workspace's real work since a moment. Reached along `tasks_workspace_created`. */
export const workSql = (): string => `SELECT t.snapshot_digest AS snapshot, t.agent, t.root_id AS root,
    SUM(t.state NOT IN ${ENDED}) AS open,
    SUM(t.state = 'failed') AS failed,
    SUM(${STUCK("t")}) AS stuck,
    SUM(NOT (t.state = 'done' AND COALESCE((SELECT c.pass FROM checks c WHERE c.task_id = t.id AND c.round = t.round ORDER BY c.id DESC LIMIT 1), 0) = 1 AND NOT ${WAIVED("t.id", "t.round")})) AS unproven,
    SUM(t.round > 1 OR EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.pass = 0)) AS reworked,
    SUM((SELECT COALESCE(SUM(${COST}), 0) FROM usage u WHERE u.task_id = t.id)) AS micro,
    SUM((SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) FROM usage u WHERE u.task_id = t.id)) AS tokens,
    SUM((SELECT COALESCE(SUM(a.finished_at_ms - a.started_at_ms), 0) FROM attempts a WHERE a.task_id = t.id)) AS ms,
    SUM((SELECT COUNT(*) FROM tool_calls c WHERE c.task_id = t.id AND c.tool NOT IN (${[...NOISE].map((tool) => `'${tool}'`).join(",")}))
      + (SELECT COALESCE(SUM(json_extract(a.payload_json, '$.native')), 0) FROM attempts a WHERE a.task_id = t.id)) AS calls,
    SUM(CASE WHEN t.id = t.root_id THEN 0 ELSE ${PERSON("t.id", false)} END) AS asked,
    ${PERSON("t.root_id", true)} AS rootAsked,
    (SELECT ${WAIVED("r.id", "r.round")} FROM tasks r WHERE r.id = t.root_id) AS rootWaived,
    (SELECT ${STUCK("r")} FROM tasks r WHERE r.id = t.root_id) AS rootStuck
  FROM tasks t INDEXED BY tasks_workspace_created
  WHERE t.workspace_id = ? AND t.created_at_ms >= ? AND t.agent IS NOT NULL AND ${REAL_WORK("t.created_by")}
    AND (SELECT r.created_by NOT GLOB 'heal:*' AND r.created_by NOT GLOB 'learn:*' FROM tasks r WHERE r.id = t.root_id)
    AND EXISTS (SELECT 1 FROM attempts a WHERE a.task_id = t.id AND a.kind = 'work')
  GROUP BY t.snapshot_digest, t.agent, t.root_id`;
/** The goals started to look into a failed task, with the snapshot they were started on and the failed task's agent. */
export const healsSql = (): string => `SELECT h.snapshot_digest AS snapshot, x.agent FROM tasks h INDEXED BY tasks_created_by JOIN tasks x ON x.id = substr(h.created_by, 6)
  WHERE h.created_by >= 'heal:' AND h.created_by < 'heal;' AND h.parent_id IS NULL AND h.workspace_id = ? AND h.created_at_ms >= ? AND x.agent IS NOT NULL AND ${REAL_WORK("x.created_by")}`;

interface Row {
  readonly snapshot: string; readonly agent: string; readonly root: string; readonly open: number; readonly failed: number; readonly unproven: number; readonly reworked: number;
  readonly micro: number; readonly tokens: number; readonly ms: number; readonly calls: number; readonly asked: number; readonly rootAsked: number; readonly rootWaived: number | null;
  readonly stuck: number; readonly rootStuck: number | null;
}
/** What the tasks one release did in one goal came to. */
type Goal = { -readonly [key in Exclude<keyof Row, "snapshot" | "agent" | "root">]: number };
interface Release { readonly pack: string; readonly release: number; readonly digest: Digest | undefined; readonly goals: Map<string, Goal>; heals: number }

/** The value at place ceil(n / 2) of the sorted values: the median Insights uses. */
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? 0;

/** The pack and release an agent of a snapshot comes from; none for the workspace's own agent, or one whose prompt it replaced. */
function releaseOf(gov: Gov, snapshot: string, agent: string): Pick<Release, "pack" | "release" | "digest"> | undefined {
  const manifest = manifestOf(gov, snapshot as Digest);
  const found = manifest.agents[agent];
  if (!found || found.source === "workspace" || found.overridden) return undefined;
  const release = manifest.pins?.[found.source] ?? 0;
  // A release's content never changes; the shipped version changes with Brain, so each content of it is scored apart.
  return { pack: found.source, release, digest: release === 0 ? manifest.closure?.[found.source]?.digest : undefined };
}

function releases(gov: Gov): Map<string, Release> {
  const since = gov.clock.nowMs() - SCORE_DAYS * DAY_MS;
  const found = new Map<string, Release>();
  const at = (snapshot: string, agent: string): Release | undefined => {
    const of = releaseOf(gov, snapshot, agent);
    if (!of) return undefined;
    const key = `${of.pack}\n${of.release}\n${of.digest ?? ""}`;
    const release = found.get(key) ?? { ...of, goals: new Map<string, Goal>(), heals: 0 };
    found.set(key, release);
    return release;
  };
  const work = gov.db.prepare(workSql());
  const heals = gov.db.prepare(healsSql());
  for (const { id } of gov.db.prepare("SELECT id FROM workspaces ORDER BY id").all() as Array<{ id: string }>) {
    for (const row of work.all(id, since) as Row[]) {
      const release = at(row.snapshot, row.agent);
      if (!release) continue;
      const known = release.goals.get(row.root);
      // Two agents of one release in one goal make one goal of it; what was said of the goal as a whole counts once.
      const goal: Goal = known ?? { open: 0, failed: 0, unproven: 0, reworked: 0, micro: 0, tokens: 0, ms: 0, calls: 0, asked: 0, stuck: 0, rootAsked: row.rootAsked, rootWaived: row.rootWaived ?? 0, rootStuck: row.rootStuck ?? 0 };
      for (const key of ["open", "failed", "unproven", "reworked", "micro", "tokens", "ms", "calls", "asked", "stuck"] as const) goal[key] += row[key];
      release.goals.set(row.root, goal);
    }
    for (const row of heals.all(id, since) as Array<{ snapshot: string; agent: string }>) {
      const release = at(row.snapshot, row.agent);
      if (release) release.heals += 1;
    }
  }
  return found;
}

/** The latest test of exactly what a release holds: the audit log says what each release was made of. */
function testOf(db: Db, pack: string, release: number): PackScore["evaluation"] {
  const made = db.prepare("SELECT json_extract(payload_json, '$.contentDigest') AS digest FROM events WHERE subject=? AND type='pack.released' AND json_extract(payload_json, '$.version') = ? ORDER BY seq DESC LIMIT 1")
    .get(`pack:${pack}`, release) as { digest: Digest | null } | undefined;
  const tested = made?.digest ? evaluatedPack(db, pack, made.digest) : undefined;
  return tested ? { run: tested.run, passed: tested.passed, failed: tested.failed, at: tested.at } : undefined;
}

function scoreOf(gov: Gov, of: Pick<Release, "pack" | "release" | "digest">, held: Release | undefined, shipped: Digest | undefined): PackScore {
  // A goal counts once its tasks of the release have ended, and also while it waits for a person after a failed check: not checked.
  const goals = [...(held?.goals.values() ?? [])].filter((goal) => goal.open === 0 || goal.stuck > 0 || goal.rootStuck === 1);
  const waiting = goals.filter((goal) => goal.stuck > 0 || goal.rootStuck === 1);
  const verified = goals.filter((goal) => goal.unproven === 0 && !goal.rootWaived && !waiting.includes(goal));
  const evaluation = of.release > 0 ? testOf(gov.db, of.pack, of.release) : undefined;
  return {
    release: of.release, ...(of.release === 0 ? { current: of.digest === shipped, ...(of.digest ? { digest: of.digest } : {}) } : {}), goals: goals.length, enough: goals.length >= SCORE_MIN_GOALS,
    verified: verified.length, firstPass: verified.filter((goal) => goal.reworked === 0).length, failed: goals.filter((goal) => goal.failed > 0).length, waiting: waiting.length, heals: held?.heals ?? 0,
    interventions: goals.reduce((sum, goal) => sum + goal.asked + goal.rootAsked, 0),
    microUsd: median(goals.map((goal) => goal.micro)), tokens: median(goals.map((goal) => goal.tokens)), activeMs: median(goals.map((goal) => goal.ms)), calls: median(goals.map((goal) => goal.calls)),
    ...(evaluation ? { evaluation } : {}),
  };
}

/** The digest of a pack as this Brain ships it; undefined for a pack it does not ship. */
function shippedDigest(gov: Gov, name: string): Digest | undefined {
  const files = listPacks(gov.packsDir).some((pack) => pack.name === name) ? readPack(gov.packsDir, name) : undefined;
  return files ? packDigest(files) : undefined;
}

/**
 * The scorecards of the packs named, worked out now: for each, every release that did work in the window, that a workspace uses or that is
 * the latest; releases newest first, then the shipped versions, today's first.
 */
export function scoresNow(gov: Gov, names: readonly string[]): ReadonlyMap<string, readonly PackScore[]> {
  const worked = releases(gov);
  const inUse = (gov.db.prepare("SELECT active_snapshot AS snapshot FROM workspaces WHERE status='active' AND active_snapshot != ''").all() as Array<{ snapshot: Digest }>).map((row) => manifestOf(gov, row.snapshot));
  return new Map(names.map((pack) => {
    const shipped = shippedDigest(gov, pack);
    const wanted = new Map<string, Pick<Release, "pack" | "release" | "digest">>();
    const want = (release: number, digest?: Digest): void => void wanted.set(`${pack}\n${release}\n${digest ?? ""}`, { pack, release, digest });
    for (const one of worked.values()) if (one.pack === pack) want(one.release, one.digest);
    for (const manifest of inUse) {
      if (!manifest.packs.includes(pack)) continue;
      const release = manifest.pins?.[pack] ?? 0;
      want(release, release === 0 ? manifest.closure?.[pack]?.digest : undefined);
    }
    const latest = releasedVersions(releasedDirOf(gov.dataDir), pack).at(-1);
    if (latest !== undefined) want(latest);
    const scores = [...wanted].map(([key, of]) => scoreOf(gov, of, worked.get(key), shipped))
      .sort((a, b) => (a.release === 0 ? 1 : 0) - (b.release === 0 ? 1 : 0) || b.release - a.release || Number(b.current) - Number(a.current) || b.goals - a.goals);
    return [pack, scores.map((score) => { const behind = behindOf(scores, score); return behind === undefined ? score : { ...score, behind }; })] as const;
  }));
}

/**
 * The release that holds this one back: the newest earlier one that did enough work (a shipped version before the first), when this one was
 * checked more than ten points less often. Undefined while either did too little for the shares to say anything.
 */
function behindOf(ordered: readonly PackScore[], target: PackScore): number | undefined {
  if (!target.enough || target.release === 0) return undefined;
  // Ordered as the scores are: releases newest first, then the shipped versions, today's first.
  const previous = ordered.find((score) => score.enough && score.release < target.release);
  if (!previous || (previous.verified * target.goals - target.verified * previous.goals) * 100 <= DROP_POINTS * previous.goals * target.goals) return undefined;
  return previous.release;
}

const cache = new WeakMap<Db, { readonly minute: number; readonly key: string; readonly value: ReadonlyMap<string, readonly PackScore[]> }>();
/** `scoresNow`, kept for the minute of the Governor's clock: the Packs tab is read again on every change. */
export function scoresOf(gov: Gov, names: readonly string[]): ReadonlyMap<string, readonly PackScore[]> {
  const minute = Math.floor(gov.clock.nowMs() / 60_000);
  const key = names.join(",");
  const known = cache.get(gov.db);
  if (known && known.minute === minute && known.key === key) return known.value;
  const value = scoresNow(gov, names);
  cache.set(gov.db, { minute, key, value });
  return value;
}

/** A release made or a pin moved changes which versions there are to show: the kept figures are worked out again. */
export const forgetScores = (gov: Gov): void => void cache.delete(gov.db);

/** A release a rollout holds back, with the figures of both sides; undefined when nothing speaks against it. */
export function dropOf(pack: string, scores: readonly PackScore[], release: number): PackHeld | undefined {
  const target = scores.find((score) => score.release === release && release > 0);
  if (target?.behind === undefined) return undefined;
  const previous = scores.find((score) => score.enough && score.release === target.behind) as PackScore;
  return { pack, release, goals: target.goals, verified: target.verified, previous: previous.release, previousGoals: previous.goals, previousVerified: previous.verified };
}
