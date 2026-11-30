import { randomUUID } from "node:crypto";
import type { Db } from "./db";

/**
 * How often the database changed since the process started, counted by the connection itself: temporary triggers, so that no caller can
 * forget to say it and the schema is untouched. What a read keeps in memory is named by these counts, so it is never used once something
 * it was read from has changed (docs/architecture.md section 5).
 */
export interface Revisions {
  /** Anything of one workspace: its rows, those of its tasks and attempts included. */
  of(workspaceId: string): string;
  /** What waits and moves in one workspace: tasks, approvals, memory proposals and audit events; not what a running attempt reports. */
  work(workspaceId: string): string;
  /** What steers one workspace's tasks: its `task.steered` events, which give priorities and pauses. */
  steering(workspaceId: string): string;
  /** Anything at all. */
  any(): string;
  /** What belongs to no workspace: people, groups, runners, checkpoints. */
  shared(): string;
  /** Who may see what: members, groups, instance admins, workspaces and tokens. */
  access(): string;
  /** Says that something a read answers changed without a write: a model's probe that came back, figures worked out anew. */
  touch(): void;
}

/** Names the process, so that a revision of an earlier one never matches. */
const RUN = randomUUID().slice(0, 8);

/** Each table with how a row of it names its workspace; null for a table that belongs to none. */
const TABLES: ReadonlyArray<readonly [table: string, workspace: ((row: string) => string) | null, flags?: { work?: true; access?: true }]> = [
  ["tasks", (row) => `${row}.workspace_id`, { work: true }],
  ["approvals", (row) => `${row}.workspace_id`, { work: true }],
  ["memory_proposals", (row) => `${row}.workspace_id`, { work: true }],
  ["events", (row) => `${row}.workspace_id`, { work: true }],
  ["attempts", (row) => `${row}.workspace_id`],
  ["tool_calls", (row) => `${row}.workspace_id`],
  ["usage", (row) => `${row}.workspace_id`],
  ["notes", (row) => `${row}.workspace_id`],
  ["artifact_links", (row) => `${row}.workspace_id`],
  ["pull_requests", (row) => `${row}.workspace_id`],
  ["snapshots", (row) => `${row}.workspace_id`],
  ["secrets", (row) => `${row}.workspace_id`],
  ["standing_uses", (row) => `${row}.workspace_id`],
  ["triggers", (row) => `${row}.workspace_id`],
  ["checks", (row) => `(SELECT workspace_id FROM main.tasks WHERE id = ${row}.task_id)`],
  ["attempt_events", (row) => `(SELECT workspace_id FROM main.attempts WHERE id = ${row}.attempt_id)`],
  ["members", (row) => `${row}.workspace_id`, { access: true }],
  ["group_grants", (row) => `${row}.workspace_id`, { access: true }],
  ["api_tokens", (row) => `${row}.workspace_id`, { access: true }],
  ["workspaces", (row) => `${row}.id`, { access: true }],
  ["instance_admins", null, { access: true }],
  ["deactivated_users", null, { access: true }],
  ["groups", null, { access: true }],
  ["group_members", null, { access: true }],
  ["user", null],
  ["session", null],
  ["invitations", null],
  ["audit_checkpoints", null],
];
/** What a page shows of a runner; that it was heard from again is not a change (it goes quiet by time alone). */
const RUNNER = ["name", "state", "capabilities_json", "engines_json", "slots", "free_slots", "version", "domains_json"];
/** The `instance` keys a page shows something of: how far a workspace's notifications got. */
const CURSOR = "key GLOB '*_cursor:*'";

interface Counts { all: number; work: number }

const watched = new WeakMap<Db, Revisions>();

/** Begins counting; once for a connection, before anything else is written through it. */
export function watchRevisions(db: Db): void {
  const workspaces = new Map<string, Counts>();
  const steered = new Map<string, number>();
  let any = 0;
  let shared = 0;
  let access = 0;
  db.function("brain_touched", { deterministic: false }, (workspaceId: unknown, work: unknown, who: unknown) => {
    any += 1;
    if (who === 1) access += 1;
    if (typeof workspaceId !== "string") { shared += 1; return null; }
    let counts = workspaces.get(workspaceId);
    if (!counts) workspaces.set(workspaceId, (counts = { all: 0, work: 0 }));
    counts.all += 1;
    if (work === 1) counts.work += 1;
    return null;
  });
  db.function("brain_steered", { deterministic: false }, (workspaceId: unknown) => {
    steered.set(String(workspaceId), (steered.get(String(workspaceId)) ?? 0) + 1);
    return null;
  });
  const trigger = (name: string, event: string, table: string, workspace: string, work: boolean, who: boolean, when = ""): void =>
    void db.exec(`CREATE TEMP TRIGGER ${name} AFTER ${event} ON main."${table}" ${when} BEGIN SELECT brain_touched(${workspace}, ${work ? 1 : 0}, ${who ? 1 : 0}); END`);
  for (const [table, workspace, flags] of TABLES) {
    for (const [event, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]] as const) {
      trigger(`rev_${table}_${event.toLowerCase()}`, event, table, workspace ? workspace(row) : "NULL", flags?.work === true, flags?.access === true);
    }
  }
  db.exec("CREATE TEMP TRIGGER rev_steered AFTER INSERT ON main.events WHEN NEW.type = 'task.steered' BEGIN SELECT brain_steered(NEW.workspace_id); END");
  trigger("rev_runners_insert", "INSERT", "runners", "NULL", false, false);
  trigger("rev_runners_delete", "DELETE", "runners", "NULL", false, false);
  trigger("rev_runners_update", "UPDATE", "runners", "NULL", false, false, `WHEN ${RUNNER.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")}`);
  for (const [event, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]] as const) {
    trigger(`rev_instance_${event.toLowerCase()}`, event, "instance", `substr(${row}.key, instr(${row}.key, ':') + 1)`, false, false, `WHEN ${row}.${CURSOR}`);
  }
  // What another process wrote (a command of `pnpm brain` beside the Governor) is seen by the database's own version.
  const version = db.prepare("PRAGMA data_version");
  const outside = (): string => `${RUN}.${(version.get() as { data_version: number }).data_version}`;
  watched.set(db, {
    of: (id) => `${outside()}.${workspaces.get(id)?.all ?? 0}`,
    work: (id) => `${outside()}.${workspaces.get(id)?.work ?? 0}`,
    steering: (id) => `${outside()}.${steered.get(id) ?? 0}`,
    any: () => `${outside()}.${any}`,
    shared: () => `${outside()}.${shared}`,
    access: () => `${outside()}.${access}`,
    touch: () => { any += 1; shared += 1; },
  });
}

export const revisionsOf = (db: Db): Revisions => watched.get(db) as Revisions;

const kept = new WeakMap<Db, Map<string, { readonly version: string; readonly value: unknown }>>();
/** The most answers one connection keeps. */
const KEPT = 2000;

/**
 * What `read` answers, kept for as long as `version` (a revision, with a time bucket where time alone changes the answer) stays the same.
 * Inside a transaction nothing is kept: what it reads may be rolled back.
 */
export function remember<T>(db: Db, key: string, version: string, read: () => T): T {
  if (db.inTransaction) return read();
  let cache = kept.get(db);
  if (!cache) kept.set(db, (cache = new Map()));
  const known = cache.get(key);
  if (known && known.version === version) return known.value as T;
  const value = read();
  cache.delete(key);
  if (cache.size >= KEPT) cache.delete(cache.keys().next().value as string);
  cache.set(key, { version, value });
  return value;
}
