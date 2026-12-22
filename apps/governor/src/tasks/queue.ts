import { BrainError, fits, GOAL_FLOORS, PRIORITIES, roleAtLeast, type AttemptKind, type Priority, type Queue, type QueueItem, type QueueRun, type QueueRunner, type Role, type RunnerUse, type Size, type SnapshotManifest, type User, type Wait } from "@brain/contracts";
import { accessOf, visibleWorkspaces } from "../access";
import { listRunners } from "../attempts/runners";
import { missing, placeable, type Placeable } from "../attempts/offer";
import { freeOf, reservationOf, starved } from "../attempts/placement";
import { unready } from "../attempts/preflight";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { errorFields, log } from "../log";
import { capOf, microUsd, overCap, spentToday } from "../trust/usage";
import { activeFacts, activeManifest, manifestOf } from "../workspace/store";
import { MAX_OUTAGES } from "./decide";
import { exhausted, goalOf, readGoals, type Goal } from "./budget";
import { storageHeld } from "./storage";
import { openToolsOf, reconcileWait } from "./reconcile";
import { waitBlock } from "./wait";
import { replanHolds } from "./replan";
import { ACTIVE_ATTEMPT, SPENT } from "./states";
import { doingOf, isReplay, needOf, namedByBrain, payloadOf, replayOf, taskOf, usesModel, type AttemptRow, type TaskRow } from "./store";
import { COST } from "../sql";

/**
 * The queue (docs/model.md, "The queue"): the one order in which queued attempts start, the reasons they have not, and what a person sees of it.
 * `dispatchOrder` and `blockOf` are what `claim` uses; `queueOf` shows the same order, so the screen is never a guess.
 */

export interface Steer { readonly priority: Priority; readonly paused: boolean; /** The place of the task's own steer in the audit chain; 0 for none. Of two `high` tasks the later goes first. */ readonly at: number }
const NONE: Steer = { priority: "normal", paused: false, at: 0 };
export const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

/** What the queue reads of a task: not its words nor what it came to, which can be long. */
type QueuedTask = Pick<TaskRow, "id" | "workspace_id" | "parent_id" | "root_id" | "title" | "state" | "snapshot_digest" | "play" | "step_id" | "round" | "created_by" | "created_at_ms">;
type SteeredTask = QueuedTask & { readonly steered: string | null };

/** The tasks named, each with its latest `task.steered` event, if any, read along `events_steered`. */
export const STEERED = `SELECT t.id, t.workspace_id, t.parent_id, t.root_id, t.title, t.state, t.snapshot_digest, t.play, t.step_id, t.round, t.created_by, t.created_at_ms,
    (SELECT json_array(e.seq, json(e.payload_json)) FROM events e INDEXED BY events_steered WHERE e.subject = 'task:' || t.id AND e.type = 'task.steered' ORDER BY e.seq DESC LIMIT 1) AS steered
  FROM json_each(?) j CROSS JOIN tasks t ON t.id = j.value`;

/**
 * Reads these tasks and every task they are under (their goals' own among them), a level of the tree at a time and so with as many readings
 * as the deepest of them is deep, and adds the priority and pause of each to `cache`. A task's priority is its own, else its nearest
 * ancestor's; it is paused when it or any ancestor is.
 */
function readSteers(db: Db, taskIds: readonly string[], cache: Map<string, Steer>): ReadonlyMap<string, QueuedTask> {
  const rows = new Map<string, SteeredTask>();
  const read = db.prepare(STEERED);
  for (let ids = taskIds; ids.length > 0;) {
    const level = read.all(JSON.stringify(ids)) as SteeredTask[];
    for (const row of level) rows.set(row.id, row);
    ids = [...new Set(level.flatMap((row) => (row.parent_id !== null && !rows.has(row.parent_id) ? [row.parent_id] : [])))];
  }
  const of = (id: string): Steer => {
    const known = cache.get(id);
    if (known) return known;
    const row = rows.get(id);
    if (!row) return NONE;
    const [at, mine] = row.steered === null ? [] : JSON.parse(row.steered) as [number, { priority: Priority; paused: boolean }];
    const above = row.parent_id === null ? NONE : of(row.parent_id);
    const priority = mine === undefined ? above.priority : PRIORITIES.includes(mine.priority) ? mine.priority : "normal";
    const steer: Steer = { priority, paused: mine?.paused === true || above.paused, at: at ?? above.at };
    cache.set(id, steer);
    return steer;
  };
  for (const id of rows.keys()) of(id);
  return rows;
}

export function steerOf(db: Db, task: Pick<TaskRow, "id">, cache = new Map<string, Steer>()): Steer {
  if (!cache.has(task.id)) readSteers(db, [task.id], cache);
  return cache.get(task.id) ?? NONE;
}

/** A queued attempt with its task, the goal's own task and the priority and pause that hold for it. */
export interface Entry { readonly attempt: AttemptRow; readonly task: QueuedTask; readonly root: QueuedTask; readonly steer: Steer }

/** The entries of these attempts: their tasks, goals and steering read at once, however many there are. */
function entriesOf(db: Db, attempts: readonly AttemptRow[]): Entry[] {
  if (attempts.length === 0) return [];
  const steers = new Map<string, Steer>();
  const tasks = readSteers(db, [...new Set(attempts.map((attempt) => attempt.task_id))], steers);
  return attempts.map((attempt) => { const task = tasks.get(attempt.task_id) as QueuedTask; return { attempt, task, root: tasks.get(task.root_id) as QueuedTask, steer: steers.get(task.id) ?? NONE }; });
}

/** The most tasks one reading lists as waiting for a task, and as many as waiting for a person. */
const SUSPENDED_LISTED = 100;
/** The most attempts that wait for their next try one reading lists, soonest first. */
const PARKED_LISTED = 100;
/** The most due attempts the dispatcher reads at once. */
const QUEUED_READ = 5000;
/**
 * The attempts of an active workspace that wait for their next try, of some workspaces. The dispatcher never reads them (they are
 * not due), so any number of them hides nothing that is ready; what a person looks at reads them apart.
 */
function parked(gov: Gov, workspaceIds: readonly string[]): { rows: AttemptRow[]; total: number } {
  const from = "FROM attempts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.state='queued' AND a.available_at_ms > ? AND w.status='active' AND a.workspace_id IN (SELECT value FROM json_each(?))";
  const values = [gov.clock.nowMs(), JSON.stringify(workspaceIds)];
  const rows = gov.db.prepare(`SELECT a.* ${from} ORDER BY a.available_at_ms, a.rowid LIMIT ${PARKED_LISTED}`).all(...values) as AttemptRow[];
  return { rows, total: rows.length < PARKED_LISTED ? rows.length : (gov.db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...values) as { n: number }).n };
}

/**
 * Every queued attempt of an active workspace that is due, in the order the Governor starts them: priority first; within a priority the workspaces take turns (an attempt's turn is
 * the number of tasks its workspace already has running, then its place among its own queued attempts, oldest first); then age, and for `high` the task promoted last first.
 */
export function dispatchOrder(gov: Gov, now = gov.clock.nowMs()): Entry[] {
  const { db } = gov;
  const queued = db.prepare(`SELECT a.* FROM attempts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.state='queued' AND a.available_at_ms <= ? AND w.status='active' ORDER BY a.created_at_ms, a.rowid LIMIT ${QUEUED_READ}`).all(now) as AttemptRow[];
  if (queued.length === 0) return [];
  const running = runningTasks(gov);
  // Within a priority and a workspace: oldest first, and of the `high` ones the task promoted last.
  const within = entriesOf(db, queued)
    .sort((a, b) => RANK[a.steer.priority] - RANK[b.steer.priority] || (a.steer.priority === "high" ? b.steer.at - a.steer.at : 0) || a.attempt.created_at_ms - b.attempt.created_at_ms);
  const turns = new Map<string, number>();
  return within.map((entry, place) => {
    const group = `${entry.steer.priority}:${entry.attempt.workspace_id}`;
    const turn = (running.get(entry.attempt.workspace_id)?.size ?? 0) + (turns.get(group) ?? 0);
    turns.set(group, (turns.get(group) ?? 0) + 1);
    return { entry, turn, place };
  }).sort((a, b) => RANK[a.entry.steer.priority] - RANK[b.entry.steer.priority] || a.turn - b.turn || a.place - b.place).map(({ entry }) => entry);
}

/** The tasks of each workspace that an attempt is offered to or running for: "tasks running" of `running_tasks`. */
function runningTasks(gov: Gov): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const row of gov.db.prepare("SELECT workspace_id AS ws, task_id AS task FROM attempts WHERE state IN ('offered','running')").all() as Array<{ ws: string; task: string }>) {
    out.set(row.ws, (out.get(row.ws) ?? new Set()).add(row.task));
  }
  return out;
}

/**
 * What one pass over the queue knows (a claim, or the queue as a person sees it). What is true of many attempts is read once for all of
 * them, and an answer that depends only on a workspace, a snapshot or an agent is worked out once, so that the pass costs statements by
 * what differs in the queue and not by how long it is.
 */
export interface Standing {
  readonly now: number;
  /** The tasks running per workspace; those a pass finds would start are added. */
  readonly running: Map<string, Set<string>>;
  /** Each goal with a limit, read once. */
  readonly goals: Map<string, Goal | null>;
  /** The goals' own tasks. */
  readonly roots: ReadonlyMap<string, QueuedTask>;
  /** The tool of a call not known to have ended, of each task that holds one (`openToolsOf`). */
  readonly openTools: ReadonlyMap<string, string>;
  /** The goals whose plan may be being changed, and those an upload ever found no room in: only they are asked. */
  readonly replanning: ReadonlySet<string>;
  readonly refused: ReadonlySet<string>;
  /** The goals that wait at a checkpoint for more of a limit they used up. */
  readonly spentOut: ReadonlySet<string>;
  /** A workspace's active manifest. */
  active(workspaceId: string): SnapshotManifest;
  /** An answer worked out the first time `key` asks for it. */
  once<T>(key: string, read: () => T): T;
  /** What a workspace has spent today. */
  spent(workspaceId: string): number;
}

/** The goals among these with a change of their plan open, or about to be. */
export const REPLANNING = `SELECT t.id FROM json_each(@roots) j CROSS JOIN tasks t ON t.id = j.value WHERE json_type(t.needs_json, '$.replan') IS NOT NULL
  UNION SELECT j.value FROM json_each(@roots) j CROSS JOIN attempts a ON a.task_id = j.value WHERE +a.state IN ${ACTIVE_ATTEMPT} AND a.kind = 'plan' AND json_type(a.payload_json, '$.replan') IS NOT NULL`;
/** The goals among these that wait at a checkpoint for a used-up limit. */
export const SPENT_OUT = `SELECT DISTINCT t.root_id AS id FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value WHERE t.state = 'needs_you' AND ${SPENT}`;
/** The goals among these an upload was refused for want of room. */
export const REFUSED = "SELECT j.value AS id FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || j.value AND e.type = 'task.storage_refused')";

export function standing(gov: Gov, entries: readonly Entry[]): Standing {
  const { db } = gov;
  const roots = new Map(entries.map((entry) => [entry.root.id, entry.root]));
  const named = JSON.stringify([...roots.keys()]);
  const known = new Map<string, unknown>();
  const once = <T>(key: string, read: () => T): T => {
    if (!known.has(key)) known.set(key, read());
    return known.get(key) as T;
  };
  const ids = (rows: unknown[]): Set<string> => new Set((rows as Array<{ id: string }>).map((row) => row.id));
  // Each of these is read for every entry at once, and only by a pass that comes to ask: a claim of a full workspace asks for few of them.
  return {
    now: gov.clock.nowMs(), running: runningTasks(gov), goals: new Map(), roots, once,
    get openTools() { return once("openTools", () => (entries.length === 0 ? new Map<string, string>() : openToolsOf(db, [...new Set(entries.map((entry) => entry.task.id))]))); },
    get replanning() { return once("replanning", () => (entries.length === 0 ? new Set<string>() : ids(db.prepare(REPLANNING).all({ roots: named })))); },
    get refused() { return once("refused", () => (entries.length === 0 ? new Set<string>() : ids(db.prepare(REFUSED).all(named)))); },
    get spentOut() { return once("spentOut", () => (entries.length === 0 ? new Set<string>() : ids(db.prepare(SPENT_OUT).all(named)))); },
    active: (workspaceId) => once(`active ${workspaceId}`, () => activeManifest(gov, workspaceId)),
    spent: (workspaceId) => once(`spent ${workspaceId}`, () => spentToday(gov, workspaceId)),
  };
}

/** Whether a workspace's `[limits] paused` holds all of its work back. A snapshot made before `paused` existed has none. */
export const isPaused = (manifest: SnapshotManifest): boolean => (manifest.limits as { paused?: boolean }).paused === true;

/** When the next UTC day begins: the daily cap counts from nothing again. */
const nextUtcDay = (ms: number): number => (Math.floor(ms / 86_400_000) + 1) * 86_400_000;
/** What of an attempt decides, with its workspace and snapshot, whether it can work and which runner can take it. */
const sort = ({ attempt, task }: Entry): string => {
  const { act, verify } = payloadOf(attempt);
  return `${attempt.workspace_id} ${task.snapshot_digest} ${attempt.agent} ${act ? `act ${act.tool}` : verify ? `verify ${JSON.stringify(verify.items)}` : "model"} ${replayOf(task)?.name === undefined ? "" : "replay"} ${isReplay(task) ? "eval" : ""}`;
};

/** What a runner lacks to take an attempt (`missing`), worked out once for the attempts that need the same of it. */
export function lacks(gov: Gov, entry: Entry, runner: { readonly id: string; readonly places: Placeable }, at: Standing): ReturnType<typeof missing> {
  return at.once(`lacks ${runner.id} ${sort(entry)} ${reading(entry, at)}`, () => missing(gov, at.active(entry.attempt.workspace_id), manifestOf(gov, entry.task.snapshot_digest), entry.attempt, entry.task, runner.places));
}
/** A platform goal holds what it has read of other workspaces, so which models it may use is its own: the answers above are not shared between its goals. */
const reading = ({ attempt, task }: Entry, at: Standing): string => (at.active(attempt.workspace_id).platform === undefined ? "" : task.root_id);

/** The wait of an attempt whose workspace runs as many tasks as it may, or has no room under its daily cap; null when neither holds it. */
function workspaceFull(gov: Gov, { attempt, task }: Entry, at: Standing): Wait | null {
  const manifest = at.active(attempt.workspace_id);
  const held = at.running.get(attempt.workspace_id) ?? new Set<string>();
  const limit = manifest.limits.running_tasks;
  if (limit > 0 && !held.has(task.id) && held.size >= limit) return { kind: "running-tasks", used: held.size, limit };
  const cap = capOf(manifest);
  if (cap === 0 || !usesModel(attempt)) return null;
  const agent = manifestOf(gov, task.snapshot_digest).agents[attempt.agent];
  // What it would hold of the day: what its agent may spend, and for one with no spend limit the least it is given to hold.
  const reserve = microUsd(agent?.limits.spend_usd ?? 0) || Math.min(GOAL_FLOORS.microUsd, cap);
  const today = at.spent(attempt.workspace_id);
  return overCap(cap, today, reserve) ? { kind: "daily-cap", spentMicroUsd: today, capMicroUsd: cap, until: nextUtcDay(at.now) } : null;
}

/**
 * Whether an attempt is held back by what costs no reading of its own goal: its workspace is full, or its goal waits at a checkpoint for
 * more of a limit. A claim asks this before `blockOf`, so that a long queue held back by one limit costs it nothing for each entry.
 */
export const heldAtOnce = (gov: Gov, entry: Entry, at: Standing): boolean => (usesModel(entry.attempt) && at.spentOut.has(entry.root.id)) || workspaceFull(gov, entry, at) !== null;

/** Why an attempt may not start whatever the runner: a pause, a call of its task that is unknown, its retry backoff, something that keeps it from working (`unready`), a limit of its goal, its workspace's `running_tasks` or daily cap. Null when it may. */
export function blockOf(gov: Gov, entry: Entry, at: Standing): Wait | null {
  const { attempt, task, root, steer } = entry;
  if (isPaused(at.active(attempt.workspace_id))) return { kind: "paused-workspace" };
  if (steer.paused) return { kind: "paused-task" };
  if (attempt.kind === "work" && at.replanning.has(root.id) && replanHolds(gov.db, task)) return { kind: "replan" };
  const unknown = reconcileWait(gov, attempt, task, at.openTools.get(task.id));
  if (unknown) return unknown;
  const outside = waitBlock(gov.db, attempt, at.now);
  if (outside) return outside;
  if (attempt.available_at_ms > at.now) {
    const { cause, outages } = payloadOf(attempt).recovery ?? {};
    return { kind: "backoff", until: attempt.available_at_ms, tries: attempt.tries, ...(cause ? { cause } : {}), ...(outages && outages <= MAX_OUTAGES ? { outage: true as const } : {}) };
  }
  const cannot = at.once(`unready ${sort(entry)} ${reading(entry, at)}`, () => unready(gov, attempt, task, at.active(attempt.workspace_id)));
  if (cannot) return cannot;
  // What calls no model waits for no budget: an approved call, which the person who approved it decided happens, and verifications.
  const goal = usesModel(attempt) ? goalOf(gov, task, at.now, at.goals, at) : null;
  const spent = goal && exhausted(goal, goal.held);
  if (spent) return { kind: "goal-budget", limit: spent.name, value: spent.value, used: spent.used };
  const full = usesModel(attempt) && at.refused.has(root.id) ? at.once(`full ${root.id}`, () => storageHeld(gov, root)) : null;
  if (full) return { kind: "goal-budget", limit: "storage", value: full.limit, used: full.used };
  return workspaceFull(gov, entry, at);
}

/** The attempts already said to be broken, so that one is not logged at every claim. */
const broken = new WeakMap<Gov, Set<string>>();
const BROKEN_KEPT = 1000;
/** Leaves out of a pass an entry that could not be read: it must not hold back the entries after it. Said once. */
export function passOver(gov: Gov, attemptId: string, error: unknown): void {
  let said = broken.get(gov);
  if (!said) broken.set(gov, (said = new Set()));
  if (said.has(attemptId)) return;
  if (said.size >= BROKEN_KEPT) said.clear();
  said.add(attemptId);
  log("error", "queue.entry_failed", { attemptId, ...errorFields(error) });
}

// --- what a person sees ---

const verifies = (attempt: AttemptRow): { verify?: true } => (payloadOf(attempt).verify ? { verify: true } : {});

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;
const SAMPLES = 3;
/** How long how long runs lately took is remembered. */
const DURATIONS_MS = 60_000;
/** How long the last runs of each kind took, newest first, read along `attempts_succeeded`. A verification is no model's check: it is its own kind. */
export const DURATIONS = `SELECT kind, json_type(payload_json, '$.verify') IS NOT NULL AS verifies, finished_at_ms - started_at_ms AS ms FROM attempts INDEXED BY attempts_succeeded
  WHERE state = 'succeeded' AND started_at_ms IS NOT NULL ORDER BY finished_at_ms DESC LIMIT 200`;
const durationKey = (kind: AttemptKind, verify: boolean): string => (verify ? "verify" : kind);
const sampled = new WeakMap<Gov, { readonly at: number; readonly durations: ReadonlyMap<string, number[]> }>();
function durationsOf(gov: Gov, now: number): ReadonlyMap<string, number[]> {
  const known = sampled.get(gov);
  if (known && now >= known.at && now - known.at < DURATIONS_MS) return known.durations;
  const durations = new Map<string, number[]>();
  for (const row of gov.db.prepare(DURATIONS).all() as Array<{ kind: AttemptKind; verifies: number; ms: number }>) {
    const key = durationKey(row.kind, row.verifies === 1);
    const list = durations.get(key);
    if (list) list.push(row.ms);
    else durations.set(key, [row.ms]);
  }
  sampled.set(gov, { at: now, durations });
  return durations;
}

/** The reasons that hold an attempt back whatever slot is free: it has no place in line. */
const HELD: ReadonlyArray<Wait["kind"]> = ["paused-workspace", "paused-task", "replan", "reconcile", "external", "backoff", "unready", "goal-budget"];

interface Placed { readonly entry: Entry; readonly wait: Wait; readonly rank: number | null; readonly startsAt: number | null }

/** Why none of the runners that are online can take an attempt, or null when one can: none serves its trust domain, or none that does has what it needs. */
function runnerWait(gov: Gov, entry: Entry, at: Standing, online: readonly Room[]): Wait | null {
  if (online.length === 0) return { kind: "no-runner" };
  // The runners of its domain are the ones whose lack is worth telling.
  const found = online.map((runner) => lacks(gov, entry, runner, at)).filter((lack) => lack?.what !== "domain");
  if (found.length === 0) return { kind: "domain", domain: at.active(entry.attempt.workspace_id).runner_domain ?? null };
  const [first] = found;
  return first && first.what !== "domain" && found.every((lack) => lack !== null) ? { kind: "capability", what: first.what, missing: first.name } : null;
}

/** An online runner as one reading of the queue fills it: the slots, memory and CPU left once those ahead in line have theirs. */
interface Room {
  readonly id: string;
  readonly places: Placeable;
  readonly resources: RunnerUse;
  readonly slots: number;
  /** The slots it reported free, before any of the queue is placed. */
  readonly reported: number;
  slotsLeft: number;
  left: Size;
  /** Work ahead has waited so long for room here that nothing behind it is given to this runner. */
  held: boolean;
}

/** What one reading of the queue has placed so far: its runners' room, and who is ahead of whom. */
interface Pool {
  readonly rooms: readonly Room[];
  /** How many ranked attempts wait for each set of runners that can take them. */
  readonly ahead: Map<string, { readonly ids: ReadonlySet<string>; n: number }>;
}

/**
 * The wait of an attempt that some online runner can take: it starts on one with a free slot and room for it, which it takes from those
 * behind it; with a free slot and no room anywhere it waits for memory or CPU. `ahead` counts those ranked before it that wait for any of
 * the same runners.
 */
function placeOn(gov: Gov, entry: Entry, at: Standing, pool: Pool): { wait: Wait; eligible: readonly Room[]; ahead: number } {
  const manifest = manifestOf(gov, entry.task.snapshot_digest);
  const able = pool.rooms.filter((room) => lacks(gov, entry, room, at) === null);
  const needs = able.flatMap((room) => { const need = reservationOf(manifest, entry.attempt, room.resources); return need ? [{ room, need }] : []; });
  const eligible = needs.map((one) => one.room);
  const ahead = [...pool.ahead.values()].filter((others) => eligible.some((room) => others.ids.has(room.id))).reduce((sum, others) => sum + others.n, 0);
  const found = needs.find(({ room, need }) => room.slotsLeft > 0 && !room.held && fits(need, room.left));
  let wait: Wait = { kind: "slot", ahead };
  if (found) {
    found.room.slotsLeft -= 1;
    found.room.left = freeOf(found.room.left, found.need);
  } else if (needs.length === 0 && able.length > 0) {
    // Its sandbox ran out of memory, and every runner that could take it gives one no more than that.
    const over = payloadOf(entry.attempt).recovery?.over ?? 0;
    wait = { kind: "resources", needMb: over + 1, freeMb: Math.max(...able.map((room) => room.resources.sandbox.memoryMb)), needMillicores: 0, freeMillicores: 0, over };
  } else {
    // The runners that could take it now but for their room, the roomiest first.
    const short = needs.filter(({ room, need }) => room.slotsLeft > 0 && !fits(need, room.left)).sort((a, b) => b.room.left.memoryMb - a.room.left.memoryMb);
    const roomiest = short[0];
    if (roomiest) {
      wait = { kind: "resources", needMb: roomiest.need.memoryMb, freeMb: Math.max(0, roomiest.room.left.memoryMb), needMillicores: roomiest.need.cpuMillicores, freeMillicores: Math.max(0, roomiest.room.left.cpuMillicores) };
      if (starved(entry.attempt, at.now)) for (const { room } of needs) room.held = true;
    }
  }
  const key = eligible.map((room) => room.id).join(" ");
  const mine = pool.ahead.get(key) ?? { ids: new Set(eligible.map((room) => room.id)), n: 0 };
  mine.n += 1;
  pool.ahead.set(key, mine);
  return { wait, eligible, ahead };
}

/**
 * Reads together the limits and use of the goals of entries a view reads all of. Should one of them fail to be read, each is read when its
 * entry is looked at, which passes over the one that fails.
 */
function readAllGoals(gov: Gov, entries: readonly Entry[], at: Standing): void {
  try { readGoals(gov, entries.filter((entry) => usesModel(entry.attempt)).map((entry) => entry.task), at.now, at.goals, at); }
  catch { /* The entry that cannot be read says so when it is passed over. */ }
}

/** Every attempt that is due, as the dispatcher sees it whoever asks, each with its wait, rank and estimated start: those in line first, then those held; and the runners. */
function place(gov: Gov): { readonly items: Placed[]; readonly runners: ReturnType<typeof listRunners> } {
  const order = dispatchOrder(gov);
  const at = standing(gov, order);
  const runners = listRunners(gov);
  const rooms: Room[] = runners.flatMap((runner) => (runner.online && runner.resources
    ? [{ id: runner.id, places: placeable(runner), resources: runner.resources, slots: runner.slots, reported: runner.freeSlots, slotsLeft: runner.freeSlots, left: freeOf(runner.resources, { memoryMb: runner.resources.reservedMemoryMb, cpuMillicores: runner.resources.reservedCpuMillicores }), held: false }] : []));
  const pool: Pool = { rooms, ahead: new Map() };
  const durations = order.length === 0 ? new Map<string, number[]>() : durationsOf(gov, at.now);
  readAllGoals(gov, order, at);
  const ranked: Placed[] = [];
  const held: Placed[] = [];
  for (const entry of order) {
    try {
      const blocked = blockOf(gov, entry, at);
      if (blocked && HELD.includes(blocked.kind)) { held.push({ entry, wait: blocked, rank: null, startsAt: null }); continue; }
      const found = blocked ?? runnerWait(gov, entry, at, rooms);
      let wait: Wait;
      let startsAt: number | null = null;
      if (found) wait = found;
      else {
        const placed = placeOn(gov, entry, at, pool);
        wait = placed.wait;
        if (wait.kind === "slot") {
          const free = placed.eligible.reduce((sum, room) => sum + room.reported, 0);
          const slots = placed.eligible.reduce((sum, room) => sum + room.slots, 0);
          const sample = durations.get(durationKey(entry.attempt.kind, payloadOf(entry.attempt).verify !== undefined)) ?? [];
          if (placed.ahead >= free && sample.length >= SAMPLES && slots > 0) startsAt = at.now + Math.ceil((placed.ahead + 1 - free) / slots) * median(sample);
          // It will start; it takes a place in its workspace's running tasks for those behind it.
          at.running.set(entry.attempt.workspace_id, (at.running.get(entry.attempt.workspace_id) ?? new Set<string>()).add(entry.task.id));
        }
      }
      ranked.push({ entry, wait, rank: ranked.length + 1, startsAt });
    } catch (error) { passOver(gov, entry.attempt.id, error); }
  }
  return { items: [...ranked, ...held], runners };
}

/** The longest the placed queue is kept while the database does not change: a backoff comes due, and a runner goes quiet, by time alone. */
const KEPT_MS = 2_000;
const lately = new WeakMap<Gov, { readonly changes: number; readonly at: number; readonly queue: ReturnType<typeof place> }>();
/** The queue as `place` finds it, kept until something is written to the database, and 2 seconds at most: every page and scrape that asks shares it. A claim never uses it. */
function placed(gov: Gov): ReturnType<typeof place> {
  const { changes } = gov.db.prepare("SELECT total_changes() AS changes").get() as { changes: number };
  const now = gov.clock.nowMs();
  const known = lately.get(gov);
  if (known && known.changes === changes && now >= known.at && now - known.at < KEPT_MS) return known.queue;
  const queue = place(gov);
  lately.set(gov, { changes, at: now, queue });
  return queue;
}

/** Attempts that wait for their next try, each with why: they have no place in line. */
function waitingLater(gov: Gov, attempts: readonly AttemptRow[]): Placed[] {
  const entries = entriesOf(gov.db, attempts);
  const at = standing(gov, entries);
  readAllGoals(gov, entries, at);
  return entries.flatMap((entry): Placed[] => {
    try {
      const wait = blockOf(gov, entry, at);
      return wait ? [{ entry, wait, rank: null, startsAt: null }] : [];
    } catch (error) { passOver(gov, entry.attempt.id, error); return []; }
  });
}

/** The queued attempts of a task and what is under it, in an active workspace. */
export const QUEUED_UNDER = `WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
  SELECT a.* FROM tree CROSS JOIN attempts a ON a.task_id = tree.id JOIN workspaces w ON w.id = a.workspace_id WHERE +a.state = 'queued' AND w.status = 'active' ORDER BY a.available_at_ms, a.rowid`;

/** The wait of a task, or of the sub-task of its tree that is first in line, when something under it is queued; null when nothing is, which is found without reading the queue. */
export function queuedOf(gov: Gov, taskId: string): { taskId: string; title: string; stepId: string | null; wait: Wait; rank: number | null; startsAt: number | null } | null {
  const queued = gov.db.prepare(QUEUED_UNDER).all(taskId) as AttemptRow[];
  if (queued.length === 0) return null;
  const now = gov.clock.nowMs();
  const due = new Set(queued.filter((attempt) => attempt.available_at_ms <= now).map((attempt) => attempt.id));
  const items = [...(due.size > 0 ? placed(gov).items.filter((item) => due.has(item.entry.attempt.id)) : []), ...waitingLater(gov, queued.filter((attempt) => !due.has(attempt.id)).slice(0, PARKED_LISTED))];
  const found = items.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity))[0];
  return found ? { taskId: found.entry.task.id, title: found.entry.task.title, stepId: found.entry.task.step_id, wait: found.wait, rank: found.rank, startsAt: found.startsAt } : null;
}

const CHANGES_ASKED = "SELECT p.id FROM json_each(?) j CROSS JOIN approvals p ON p.id = j.value WHERE p.tool = 'workspace.fix'";
/** The tasks that wait for another task of a goal that has not ended, read along `tasks_waiting`. */
const BLOCKED = `FROM tasks t INDEXED BY tasks_waiting CROSS JOIN tasks r ON r.id = t.root_id WHERE t.state='waiting' AND t.agent IS NOT NULL AND r.state NOT IN ('done','failed','stopped')
  AND EXISTS (SELECT 1 FROM task_deps d CROSS JOIN tasks w ON w.id = d.waits_for WHERE d.task_id = t.id AND w.state != 'done')`;
export const BLOCKED_COUNT = `SELECT COUNT(*) AS n ${BLOCKED}`;
export const BLOCKED_LISTED = `SELECT t.*, (SELECT d.waits_for FROM task_deps d CROSS JOIN tasks w ON w.id = d.waits_for WHERE d.task_id = t.id AND w.state != 'done' ORDER BY w.rowid LIMIT 1) AS blocker
  ${BLOCKED} ORDER BY t.created_at_ms LIMIT 300`;

/** How many tasks wait for each reason (the `kind` of their `Wait`), whoever they belong to: the queue as the dispatcher sees it, and the tasks that wait for another task. */
export function waitKinds(gov: Gov): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { wait } of placed(gov).items) counts.set(wait.kind, (counts.get(wait.kind) ?? 0) + 1);
  for (const row of gov.db.prepare("SELECT json_type(a.payload_json, '$.wait') IS NOT NULL AS waits, COUNT(*) AS n FROM attempts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.state='queued' AND a.available_at_ms > ? AND w.status='active' GROUP BY waits").all(gov.clock.nowMs()) as Array<{ waits: number; n: number }>) {
    counts.set(row.waits === 1 ? "external" : "backoff", row.n);
  }
  const blocked = (gov.db.prepare(BLOCKED_COUNT).get() as { n: number }).n;
  if (blocked > 0) counts.set("task", (counts.get("task") ?? 0) + blocked);
  return counts;
}

/** The tasks of one workspace that wait for a person with nothing under way, longest unchanged first, read along `tasks_workspace_state`. */
export const FOR_A_PERSON = `SELECT t.* FROM tasks t INDEXED BY tasks_workspace_state WHERE t.workspace_id=? AND t.state='needs_you' AND json_extract(t.needs_json, '$.kind') != 'failed-subtask'
  AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.task_id = t.id AND +a.state IN ${ACTIVE_ATTEMPT}) ORDER BY t.updated_at_ms LIMIT ${SUSPENDED_LISTED}`;

/** The queue for a person: every workspace they see (an instance admin sees all of them), or one. */
export function queueOf(gov: Gov, user: User, only?: string, view?: "counts"): Queue {
  const { db } = gov;
  const now = gov.clock.nowMs();
  const mine = new Map<string, { id: string; slug: string; name: string; role: Role }>();
  if (user.instanceAdmin) {
    for (const row of db.prepare("SELECT id, slug, name FROM workspaces WHERE status='active'").all() as Array<{ id: string; slug: string; name: string }>) mine.set(row.id, { ...row, role: "viewer" });
  }
  for (const workspace of visibleWorkspaces(gov, user.id)) if (workspace.status === "active") mine.set(workspace.id, { id: workspace.id, slug: workspace.slug, name: workspace.name, role: workspace.role });
  if (only !== undefined && !accessOf(gov, user.id, only)) throw new BrainError("NOT_FOUND", "Workspace not found");
  const seen = (workspaceId: string): { id: string; slug: string; name: string; role: Role } | undefined => (only === undefined || only === workspaceId ? mine.get(workspaceId) : undefined);

  const shown = [...mine.keys()].filter((id) => seen(id));
  const later = parked(gov, shown);
  const due = placed(gov);
  const { runners } = due;
  const items = [...due.items, ...waitingLater(gov, later.rows)];
  const titles = db.prepare("SELECT title FROM tasks WHERE id=?");
  const titleOf = (id: string): string => (titles.get(id) as { title: string }).title;
  const item = (placedItem: Placed, workspace: { id: string; slug: string; name: string; role: Role }): QueueItem => {
    const { entry } = placedItem;
    return {
      taskId: entry.task.id, rootId: entry.task.root_id, title: entry.task.title, stepId: entry.task.step_id, goalTitle: entry.root.title, ...namedByBrain(entry.task), workspaceId: workspace.id, workspaceSlug: workspace.slug, workspaceName: workspace.name,
      agent: entry.attempt.agent, kind: entry.attempt.kind, ...verifies(entry.attempt), priority: entry.steer.priority, paused: entry.steer.paused, rank: placedItem.rank, since: entry.attempt.created_at_ms, wait: placedItem.wait, startsAt: placedItem.startsAt,
      canSteer: roleAtLeast(workspace.role, "member"),
    };
  };
  const waiting: QueueItem[] = [];
  // Those that wait for their next try in workspaces the caller does not see are counted with the rest that are hidden.
  let hidden = only === undefined ? parked(gov, (db.prepare("SELECT id FROM workspaces WHERE status='active'").all() as Array<{ id: string }>).map((row) => row.id).filter((id) => !mine.has(id))).total : 0;
  for (const placedItem of items) {
    const workspace = seen(placedItem.entry.attempt.workspace_id);
    if (workspace) waiting.push(item(placedItem, workspace));
    else if (only === undefined) hidden += 1;
  }

  const resting = (row: TaskRow, workspace: { id: string; slug: string; name: string; role: Role }, wait: Wait): QueueItem => {
    const steer = steerOf(db, row);
    return {
      taskId: row.id, rootId: row.root_id, title: row.title, stepId: row.step_id, goalTitle: titleOf(row.root_id), ...namedByBrain(row), workspaceId: workspace.id, workspaceSlug: workspace.slug, workspaceName: workspace.name, agent: row.agent, kind: "work",
      priority: steer.priority, paused: steer.paused, rank: null, since: wait.kind === "person" ? row.updated_at_ms : row.created_at_ms, wait, startsAt: null, canSteer: roleAtLeast(workspace.role, "member"),
    };
  };
  const blocked: QueueItem[] = [];
  for (const row of db.prepare(BLOCKED_LISTED).all() as Array<TaskRow & { blocker: string }>) {
    const workspace = seen(row.workspace_id);
    if (!workspace || blocked.length >= SUSPENDED_LISTED) continue;
    const blocker = taskOf(db, row.blocker);
    blocked.push(resting(row, workspace, { kind: "task", taskId: blocker.id, title: blocker.title, stepId: blocker.step_id }));
  }

  // What waits for a person holds no runner: its attempt ended, or none was started.
  const forAPerson = db.prepare(FOR_A_PERSON);
  const longest = shown.flatMap((id) => forAPerson.all(id) as TaskRow[]).sort((a, b) => a.updated_at_ms - b.updated_at_ms).slice(0, SUSPENDED_LISTED);
  /** Of the approvals asked, those of a change of the workspace's files, which is said as one. */
  const asked = longest.flatMap((row) => { const need = needOf(row); return need?.kind === "approval" ? [need.approvalId] : []; });
  const changes = new Set(asked.length === 0 ? [] : (db.prepare(CHANGES_ASKED).all(JSON.stringify(asked)) as Array<{ id: string }>).map((row) => row.id));
  for (const row of longest) {
    const workspace = seen(row.workspace_id) as NonNullable<ReturnType<typeof seen>>;
    const need = needOf(row);
    blocked.push(resting(row, workspace, { kind: "person", need: need?.kind ?? "check", ...(need?.kind === "approval" && changes.has(need.approvalId) ? { change: true as const } : {}) }));
  }

  const lanes = new Map<string, { runs: QueueRun[]; hidden: number }>();
  let running = 0;
  for (const row of db.prepare(`SELECT a.*, t.title, t.step_id, t.root_id, t.created_by, (SELECT r.title FROM tasks r WHERE r.id = t.root_id) AS goal_title, COALESCE(u.input_tokens + u.output_tokens, 0) AS tokens, COALESCE(${COST}, 0) AS micro FROM attempts a JOIN tasks t ON t.id = a.task_id LEFT JOIN usage u ON u.attempt_id = a.id
    WHERE a.state IN ('offered','running') AND a.runner_id IS NOT NULL ORDER BY a.started_at_ms, a.rowid`).all() as Array<AttemptRow & { title: string; step_id: string | null; root_id: string; created_by: string; goal_title: string; tokens: number; micro: number }>) {
    const lane = lanes.get(row.runner_id as string) ?? { runs: [], hidden: 0 };
    lanes.set(row.runner_id as string, lane);
    const workspace = seen(row.workspace_id);
    if (!workspace) { lane.hidden += 1; continue; }
    running += 1;
    lane.runs.push({ doing: doingOf(db, row.id), attemptId: row.id, taskId: row.task_id, rootId: row.root_id, title: row.title, stepId: row.step_id, goalTitle: row.goal_title, ...namedByBrain(row), agent: row.agent, kind: row.kind, ...verifies(row), workspaceSlug: workspace.slug, workspaceName: workspace.name, startedAt: row.started_at_ms, tokens: row.tokens, microUsd: row.micro });
  }
  const lane = (id: string) => lanes.get(id) ?? { runs: [] as QueueRun[], hidden: 0 };
  const shownRunners: QueueRunner[] = runners.map((runner) => ({
    id: runner.id, name: runner.name, online: runner.online, domains: runner.domains, slots: runner.slots, freeSlots: runner.freeSlots, resources: runner.resources,
    engines: user.instanceAdmin ? runner.engines : [], capabilities: user.instanceAdmin ? runner.capabilities : [], occupied: lane(runner.id).runs, hiddenOccupied: lane(runner.id).hidden,
  }));
  const paused = [...mine.values()].filter((workspace) => seen(workspace.id) && activeFacts(gov, workspace.id).paused).map(({ id, slug, name }) => ({ id, slug, name }));
  const dueByWorkspace: Record<string, number> = {};
  let dueCount = 0;
  for (const entry of waiting) if (entry.wait.kind !== "backoff" && entry.wait.kind !== "external") { dueCount += 1; dueByWorkspace[entry.workspaceSlug] = (dueByWorkspace[entry.workspaceSlug] ?? 0) + 1; }
  // The dispatcher reads at most QUEUED_READ due attempts: a deeper queue is counted by SQL, so the badge does not stop at the cap.
  const beyond = due.items.length < QUEUED_READ ? 0 : Math.max(0, (db.prepare("SELECT COUNT(*) AS n FROM attempts a JOIN workspaces w ON w.id = a.workspace_id WHERE a.state='queued' AND a.available_at_ms <= ? AND w.status='active' AND a.workspace_id IN (SELECT value FROM json_each(?))").get(now, JSON.stringify(shown)) as { n: number }).n - due.items.filter((one) => seen(one.entry.attempt.workspace_id)).length);
  const counts = { waiting: waiting.length + beyond + (later.total - later.rows.length), due: dueCount + beyond, byTask: blocked.filter((entry) => entry.wait.kind === "task").length, dueByWorkspace };
  return { now, runners: shownRunners, waiting: view === "counts" ? [] : waiting, blocked: view === "counts" ? [] : blocked, hidden, later: later.total - later.rows.length, running, paused, admin: user.instanceAdmin, counts };
}
