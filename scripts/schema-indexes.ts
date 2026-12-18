import Database from "better-sqlite3";
import { existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { schemaDigest } from "../apps/governor/src/db";

/**
 * The one schema step a deploy may take (docs/architecture.md section 1, "Operator commands"): a commit whose schema differs from the
 * database's only by indexes it adds. Every other difference is refused, and the data is never changed by it: there are no migrations.
 */

/** One row of `sqlite_master`. */
export interface SchemaObject { readonly type: string; readonly name: string; readonly tbl_name: string; readonly sql: string | null }
/** What a database holds: its schema digest (null when it has none) and its objects. */
export interface Found { readonly digest: string | null; readonly objects: readonly SchemaObject[] }
export type Plan =
  /** The database is of this schema already. */
  | { readonly kind: "same" }
  /** Adding these indexes (none when the two differ in nothing a database holds) and setting the digest makes it of this schema. */
  | { readonly kind: "indexes"; readonly add: readonly SchemaObject[]; readonly digest: string }
  | { readonly kind: "refused"; readonly reasons: readonly string[] };

/** The statistics SQLite keeps for its planner are no part of a schema. */
const counted = (object: SchemaObject): boolean => !object.name.startsWith("sqlite_stat");

/** A statement as SQLite would run it: its comments left out and its spaces made one, outside quotes. */
export function normalSql(sql: string | null): string | null {
  if (sql === null) return null;
  let out = "";
  for (let at = 0; at < sql.length; at++) {
    const char = sql[at]!;
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      let end = at + 1;
      while (end < sql.length && !(sql[end] === close && sql[end + 1] !== close)) end += sql[end] === close ? 2 : 1;
      out += sql.slice(at, end + 1);
      at = end;
    } else if (char === "-" && sql[at + 1] === "-") {
      while (at < sql.length && sql[at] !== "\n") at++;
      out += " ";
    } else if (char === "/" && sql[at + 1] === "*") {
      const end = sql.indexOf("*/", at + 2);
      at = end < 0 ? sql.length : end + 1;
      out += " ";
    } else out += /\s/u.test(char) ? " " : char;
  }
  return out.replace(/ {2,}/gu, " ").replace(/ ?([(),]) ?/gu, "$1").trim();
}

/** The objects of an open database. */
export function objectsOf(db: Database.Database): SchemaObject[] {
  return (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all() as SchemaObject[]).filter(counted);
}

/** The objects a database made by `source` has: those of a fresh one in memory. */
export function freshObjects(source: string): SchemaObject[] {
  const db = new Database(":memory:");
  try {
    db.exec(source);
    return objectsOf(db);
  } finally {
    db.close();
  }
}

/** How the objects of a database differ from those a schema makes, in words; empty when they are the same. */
export function differences(found: readonly SchemaObject[], expected: readonly SchemaObject[], allowMissingIndexes = false): { missing: SchemaObject[]; reasons: string[] } {
  const want = new Map(expected.filter(counted).map((object) => [object.name, object]));
  const have = new Map(found.filter(counted).map((object) => [object.name, object]));
  const missing: SchemaObject[] = [];
  const reasons: string[] = [];
  for (const [name, object] of have) {
    const wanted = want.get(name);
    if (!wanted) reasons.push(`the database has the ${object.type} ${name}, which the schema does not`);
    else if (wanted.type !== object.type || wanted.tbl_name !== object.tbl_name || normalSql(wanted.sql) !== normalSql(object.sql)) reasons.push(`the ${object.type} ${name} is not made as the schema makes it`);
  }
  for (const [name, object] of want) {
    if (have.has(name)) continue;
    if (allowMissingIndexes && object.type === "index" && object.sql !== null) missing.push(object);
    else reasons.push(`the schema has the ${object.type} ${name}, which the database does not`);
  }
  return { missing, reasons };
}

/** What makes a database of `source`: nothing, indexes, or nothing this step may do. */
export function plan(found: Found, source: string): Plan {
  const digest = schemaDigest(source);
  if (found.digest === digest) return { kind: "same" };
  const { missing, reasons } = differences(found.objects, freshObjects(source), true);
  return reasons.length > 0 ? { kind: "refused", reasons } : { kind: "indexes", add: missing, digest };
}

/** The processes that have a file of the database open (the database, its log, its shared memory), as far as this user may see. */
export function holders(file: string): string[] {
  const ids = [file, `${file}-wal`, `${file}-shm`].filter(existsSync).map((path) => { const stat = statSync(path); return `${stat.dev}:${stat.ino}`; });
  if (ids.length === 0 || !existsSync("/proc/self/fd")) return [];
  const found: string[] = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
    let fds: string[];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    const holds = fds.some((fd) => {
      try { const stat = statSync(`/proc/${pid}/fd/${fd}`); return ids.includes(`${stat.dev}:${stat.ino}`); } catch { return false; }
    });
    if (holds) {
      let name = "";
      try { name = readlinkSync(`/proc/${pid}/exe`).split("/").pop() ?? ""; } catch { /* another user's */ }
      found.push(name ? `${pid} (${name})` : pid);
    }
  }
  return found;
}

/** What a run of `upgrade` came to. */
export type Upgraded =
  | { readonly kind: "same" }
  | { readonly kind: "upgraded"; readonly added: readonly string[]; readonly digest: string; readonly backup: string; readonly rows: number };

/** Why the step would not or could not act; nothing was changed. */
export class Refused extends Error {}

const quoted = (name: string): string => `"${name.replace(/"/gu, '""')}"`;
const rowCounts = (db: Database.Database): Map<string, number> =>
  new Map(objectsOf(db).filter((object) => object.type === "table").map((object) => [object.name, (db.prepare(`SELECT COUNT(*) AS n FROM ${quoted(object.name)}`).get() as { n: number }).n]));

/**
 * Brings `<dataDir>/brain.db` to the schema `source` when the two differ only by indexes. It refuses while any process holds the database
 * open, and holds it to itself from then on; backs it up to `backupFile` through SQLite's backup API; adds the indexes and sets the digest in
 * one transaction, which it commits only when the database then has exactly the objects of a fresh one, every table the rows it had, and
 * `integrity_check` passes. A database of the schema already is left as it is, with no backup.
 */
export async function upgrade(dataDir: string, source: string, backupFile: string): Promise<Upgraded> {
  const file = join(dataDir, "brain.db");
  if (!existsSync(file)) throw new Refused(`${dataDir} holds no Brain database (brain.db)`);
  const open = holders(file);
  if (open.length > 0) throw new Refused(`${file} is held open by ${open.join(", ")}: stop the Governor (and anything else that has it open) first`);
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("busy_timeout = 0");
    // Set before the database is first read, this keeps every other connection out until this one is closed: none may have it open now.
    db.pragma("locking_mode = EXCLUSIVE");
    try {
      db.exec("BEGIN EXCLUSIVE");
      db.exec("COMMIT");
    } catch (error) {
      throw new Refused(`${file} is held open by another process (${String((error as { code?: unknown }).code ?? error)}): stop the Governor first`);
    }
    const instance = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'instance'").get();
    const digest = instance ? ((db.prepare("SELECT value FROM instance WHERE key = 'schema_digest'").get() as { value: string } | undefined)?.value ?? null) : null;
    const step = plan({ digest, objects: objectsOf(db) }, source);
    if (step.kind === "same") return { kind: "same" };
    if (step.kind === "refused") throw new Refused(`this is not a change of indexes alone, so it is not made here: ${step.reasons.join("; ")}`);
    if (existsSync(backupFile)) throw new Refused(`${backupFile} is there already; name another file for the backup`);
    try {
      await db.backup(backupFile);
    } catch (error) {
      throw new Refused(`the backup to ${backupFile} failed, so nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const before = rowCounts(db);
    const expected = freshObjects(source);
    db.transaction(() => {
      for (const index of step.add) db.exec(index.sql!);
      if (db.prepare("UPDATE instance SET value = ? WHERE key = 'schema_digest'").run(step.digest).changes !== 1) throw new Error("the database holds no schema digest to set");
      const left = differences(objectsOf(db), expected).reasons;
      if (left.length > 0) throw new Error(`after the indexes the database is still not of the schema: ${left.join("; ")}`);
      const after = rowCounts(db);
      for (const [table, rows] of before) if (after.get(table) !== rows) throw new Error(`the table ${table} had ${rows} rows and now has ${after.get(table)}`);
      const integrity = db.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error(`integrity_check says: ${String(integrity)}`);
    }).exclusive();
    return { kind: "upgraded", added: step.add.map((index) => index.name), digest: step.digest, backup: backupFile, rows: [...before.values()].reduce((sum, rows) => sum + rows, 0) };
  } finally {
    db.close();
  }
}
