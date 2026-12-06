import type { Digest, PackHeld, PackScore } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { knownIn, lately, type Known } from "../lately";
import type { WorkRow } from "../reader/scores";
import { evaluatedPack } from "../evaluation/results";
import { packDigest, readPack, releasedDirOf, releasedVersions, summaryOf } from "./files";
import { manifestOf } from "./store";

/**
 * Scorecards (docs/model.md, "Scorecards"): how the work of each release of a pack went over the last 30 days, read from the rows that
 * already exist, in the reading worker (reader/scores.ts). A task counts for the pack and release of its agent in the snapshot it ran on.
 * Nothing is stored; the figures are asked for at most once a minute.
 */
const SCORE_DAYS = 30;
/** The fewest goals whose shares say anything. */
const SCORE_MIN_GOALS = 5;
/** A release whose share of checked goals is this many points under the one before is held back. */
const DROP_POINTS = 10;
const DAY_MS = 86_400_000;

/** What the tasks one release did in one goal came to. */
type Goal = { -readonly [key in Exclude<keyof WorkRow, "snapshot" | "agent" | "root">]: number };
interface Release { readonly pack: string; readonly release: number; readonly digest: Digest | undefined; readonly goals: Map<string, Goal>; heals: number }

/** The value at place ceil(n / 2) of the sorted values: the median Insights uses. */
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? 0;

type Of = Pick<Release, "pack" | "release" | "digest">;
/**
 * The pack and release each agent of a snapshot comes from; none for the workspace's own agent, or one whose prompt it replaced. Goals stay on
 * the snapshot they began on, so the work of 30 days names hundreds of them: what is kept of each is these few words, not its manifest, and
 * snapshots that say the same share one. A digest names one content, so it never changes.
 */
const origins = new Map<Digest, ReadonlyMap<string, Of>>();
const told = new Map<string, ReadonlyMap<string, Of>>();
let ORIGINS = 4096;
/** Sets how many snapshots are remembered (a test makes it small to see the oldest go). */
export const rememberOrigins = (limit: number): void => { ORIGINS = limit; origins.clear(); told.clear(); };
/** Puts a value last, and drops the oldest ones past the bound: what a pass used just now stays. */
function keep<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > ORIGINS) map.delete(map.keys().next().value as K);
}
function originsOf(gov: Gov, snapshot: Digest): ReadonlyMap<string, Of> {
  const kept = origins.get(snapshot);
  if (kept) { keep(origins, snapshot, kept); return kept; }
  const manifest = manifestOf(gov, snapshot);
  const found = new Map<string, Of>();
  for (const [name, agent] of Object.entries(manifest.agents)) {
    if (agent.source === "workspace" || agent.overridden) continue;
    const release = manifest.pins?.[agent.source] ?? 0;
    // A release's content never changes; the shipped version changes with Brain, so each content of it is scored apart.
    found.set(name, { pack: agent.source, release, digest: release === 0 ? manifest.closure?.[agent.source]?.digest : undefined });
  }
  const said = JSON.stringify([...found]);
  const one = told.get(said) ?? found;
  keep(told, said, one);
  keep(origins, snapshot, one);
  return one;
}

async function releases(gov: Gov): Promise<Map<string, Release>> {
  const { work, heals } = await gov.reader.run("packWork", { since: gov.clock.nowMs() - SCORE_DAYS * DAY_MS });
  const found = new Map<string, Release>();
  const at = (snapshot: string, agent: string): Release | undefined => {
    const of = originsOf(gov, snapshot as Digest).get(agent);
    if (!of) return undefined;
    const key = `${of.pack}\n${of.release}\n${of.digest ?? ""}`;
    const release = found.get(key) ?? { ...of, goals: new Map<string, Goal>(), heals: 0 };
    found.set(key, release);
    return release;
  };
  for (const row of work) {
    const release = at(row.snapshot, row.agent);
    if (!release) continue;
    const known = release.goals.get(row.root);
    // Two agents of one release in one goal make one goal of it; what was said of the goal as a whole counts once.
    const goal: Goal = known ?? { open: 0, failed: 0, unproven: 0, reworked: 0, micro: 0, tokens: 0, ms: 0, calls: 0, asked: 0, stuck: 0, rootAsked: row.rootAsked, rootWaived: row.rootWaived ?? 0, rootStuck: row.rootStuck ?? 0 };
    for (const key of ["open", "failed", "unproven", "reworked", "micro", "tokens", "ms", "calls", "asked", "stuck"] as const) goal[key] += row[key];
    release.goals.set(row.root, goal);
  }
  for (const row of heals) {
    const release = at(row.snapshot, row.agent);
    if (release) release.heals += 1;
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
  // This pack's files and no other's: asking which packs are shipped reads them all. A pack whose manifest cannot be read is not shipped.
  const files = readPack(gov.packsDir, name);
  return files && summaryOf(name, files, true) ? packDigest(files) : undefined;
}

/**
 * The scorecards of the packs named, worked out now: for each, every release that did work in the window, that a workspace uses or that is
 * the latest; releases newest first, then the shipped versions, today's first.
 */
export async function scoresNow(gov: Gov, names: readonly string[]): Promise<ReadonlyMap<string, readonly PackScore[]>> {
  const worked = await releases(gov);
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

const kept = new WeakMap<Gov, Map<string, Known<ReadonlyMap<string, readonly PackScore[]>>>>();
/** `scoresNow`, asked for at most once a minute: the Packs tab is read again on every change. */
export function scoresOf(gov: Gov, names: readonly string[]): Promise<ReadonlyMap<string, readonly PackScore[]>> {
  let mine = kept.get(gov);
  if (!mine) kept.set(gov, (mine = new Map()));
  return lately(knownIn(mine, names.join(",")), { now: gov.clock.nowMs(), ask: () => scoresNow(gov, names) });
}

/** A release made or a pin moved changes which versions there are to show: the kept figures are worked out again. */
export const forgetScores = (gov: Gov): void => void kept.delete(gov);

/** A release a rollout holds back, with the figures of both sides; undefined when nothing speaks against it. */
export function dropOf(pack: string, scores: readonly PackScore[], release: number): PackHeld | undefined {
  const target = scores.find((score) => score.release === release && release > 0);
  if (target?.behind === undefined) return undefined;
  const previous = scores.find((score) => score.enough && score.release === target.behind) as PackScore;
  return { pack, release, goals: target.goals, verified: target.verified, previous: previous.release, previousGoals: previous.goals, previousVerified: previous.verified };
}
