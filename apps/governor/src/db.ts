import { StartRefusal } from "@brain/contracts/startup";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { watchRevisions } from "./revisions";
import { noteSlow } from "./slow";

export type Db = Database.Database;

/** The schema's files, beside this one: the sign-in tables better-auth owns, then everything else. */
const SCHEMA_FILES = ["auth/auth.sql", "schema.sql"] as const;
const sql = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
/** The whole schema, its files read by `read` (this commit's own by default), a newline between them. */
export const schemaSource = (read: (name: string) => string = sql): string => SCHEMA_FILES.map(read).join("\n");
/** What `instance.schema_digest` holds for a database made by `source`: a Governor opens no other. */
export const schemaDigest = (source: string): string => `sha256:${createHash("sha256").update(source).digest("hex")}`;

const STATEMENTS = 512;
/** The most of the database a connection keeps in this process, in KB: the system's own cache of the file holds the rest. */
const CACHE_KB = 4096;
/** The same for each connection of the reading thread (reader/worker.ts): its reads scan ranges of rows once, which a cache holds no better than the system's own. */
const READER_CACHE_KB = 2048;
/** The most the write-ahead log keeps on disk once it is checkpointed. */
const WAL_BYTES = 64 * 1024 * 1024;

/** Compiling a statement is a large share of every read and command, so the connection keeps the statements it has compiled, least recently used first out. */
function cacheStatements(db: Db): void {
  const cache = new Map<string, Database.Statement>();
  const prepare = db.prepare.bind(db) as (source: string) => Database.Statement;
  (db as { prepare: unknown }).prepare = (source: string): Database.Statement => {
    const hit = cache.get(source);
    if (hit) {
      cache.delete(source);
      cache.set(source, hit);
      return hit;
    }
    const statement = prepare(source);
    if (cache.size >= STATEMENTS) cache.delete(cache.keys().next().value as string);
    cache.set(source, statement);
    return statement;
  };
}

/** A database file SQLite will not work with, as what to do about it. */
function unusable(file: string, code: string, cause: unknown): StartRefusal {
  if (code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT")) return new StartRefusal(`${file} is damaged or is no database`, 'put a backup back with "pnpm brain restore <file>"; what is there is kept.', { cause });
  if (code.startsWith("SQLITE_BUSY")) return new StartRefusal(`${file} is held by another process`, "stop the other Governor that uses this data folder.", { cause });
  if (code.startsWith("SQLITE_FULL")) return new StartRefusal(`there is no room left to write ${file}`, "free some space, then start again.", { cause });
  return new StartRefusal(`${file} cannot be opened and written (${code})`, "check that this user may read and write the data folder and its files.", { cause });
}

/**
 * Opens `<data>/brain.db`. An empty database gets the current schema; a database made by another schema is refused and left as it is
 * (there are no migrations).
 */
export function openDb(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dataDir, "brain.db"));
  try {
    chmodSync(join(dataDir, "brain.db"), 0o600);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.pragma(`journal_size_limit = ${WAL_BYTES}`);
    db.pragma(`cache_size = -${CACHE_KB}`);
    // How many rows of an index `optimize` samples: its statistics cost the same however large the database grows.
    db.pragma("analysis_limit = 400");
    const source = schemaSource();
    const digest = schemaDigest(source);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) {
      tx(db, () => {
        db.exec(source);
        db.prepare("INSERT INTO instance(key, value) VALUES ('schema_digest', ?)").run(digest);
      });
    } else {
      const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='instance'").get();
      const row = known ? (db.prepare("SELECT value FROM instance WHERE key='schema_digest'").get() as { value: string } | undefined) : undefined;
      if (row?.value !== digest) throw new StartRefusal(`${join(dataDir, "brain.db")} was made by another version of Brain; it is kept as it is and not opened`, `start the version of Brain that made it; or begin empty by moving the data folder away (mv ${dataDir} ${dataDir}.old) and starting again.`);
    }
    watchRevisions(db);
    cacheStatements(db);
    return db;
  } catch (e) {
    db.close();
    const code = String((e as { code?: unknown }).code ?? "");
    if (code.startsWith("SQLITE_")) throw unusable(join(dataDir, "brain.db"), code, e);
    throw e;
  }
}

/** A second connection that only reads, for the worker that does the long reads beside the Governor (reader/worker.ts). */
export function openReadOnly(dataDir: string): Db {
  const db = new Database(join(dataDir, "brain.db"), { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  db.pragma(`cache_size = -${READER_CACHE_KB}`);
  cacheStatements(db);
  return db;
}

/** Gathers the statistics the query planner chooses indexes by, for the tables that want them: once a day and before the database is closed. */
export const optimize = (db: Db): void => void db.pragma("optimize = 0x10002");

/**
 * Looks at the database from time to time and, when Brain is idle (no runner holds an attempt and nothing was recorded since the last look),
 * moves the write-ahead log into the database and empties it. It never waits for another reader: what cannot be done now is done at a later
 * look.
 */
export function idleCheckpoint(db: Db): () => void {
  let seen = -1;
  return () => {
    const { head, held } = db.prepare("SELECT COALESCE(MAX(seq), 0) AS head, EXISTS (SELECT 1 FROM attempts WHERE state IN ('offered','running')) AS held FROM events").get() as { head: number; held: number };
    if (head === seen && held === 0) {
      db.pragma("busy_timeout = 0");
      try { db.pragma("wal_checkpoint(TRUNCATE)"); } finally { db.pragma("busy_timeout = 5000"); }
    }
    seen = head;
  };
}

/** Work left for the end of the transaction that is open, by key. */
const pending = new WeakMap<Db, Map<string, () => void>>();

/** Runs `work` as the last thing of the open transaction, once for a key however often it is asked: it sees everything the transaction wrote. */
export function beforeCommit(db: Db, key: string, work: () => void): void {
  const queued = pending.get(db);
  if (!queued) throw new Error(`${key} was left for the end of no transaction`);
  queued.set(key, work);
}

/** Runs `fn` in one immediate transaction (a savepoint when one is already open). One that holds the database over a second is logged and counted, with its `label`. */
export function tx<T>(db: Db, fn: () => T, label = "change"): T {
  if (pending.has(db)) return db.transaction(fn).immediate();
  const queued = new Map<string, () => void>();
  pending.set(db, queued);
  const began = performance.now();
  try {
    return db.transaction(() => {
      const result = fn();
      for (const work of queued.values()) work();
      return result;
    }).immediate();
  } finally {
    pending.delete(db);
    noteSlow("transaction", label, performance.now() - began);
  }
}

export function getInstance(db: Db, key: string): string | undefined {
  return (db.prepare("SELECT value FROM instance WHERE key=?").get(key) as { value: string } | undefined)?.value;
}
export function setInstance(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO instance(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}
