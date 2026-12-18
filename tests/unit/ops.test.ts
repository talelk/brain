import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, openReadOnly, schemaDigest, schemaSource } from "../../apps/governor/src/db";
import type { ReadinessItem } from "../../packages/contracts/src/api";
import { backoff, retrying, transient } from "../../scripts/brain-client";
import { checkReport, memoryReport } from "../../scripts/ops";
import { freshObjects, normalSql, objectsOf, plan, Refused, upgrade } from "../../scripts/schema-indexes";

/** The operator's commands (docs/architecture.md section 1, "Operator commands"). */
let dir: string;
let data: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "brain-ops-"));
  data = join(dir, "data");
  openDb(data).close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const source = schemaSource();
/** Changes the database as an older schema would have made it. */
const older = (change: string): void => {
  const db = new Database(join(data, "brain.db"));
  db.exec(change);
  db.prepare("UPDATE instance SET value = 'sha256:older' WHERE key = 'schema_digest'").run();
  db.close();
};
const digestOf = (file: string): string => {
  const db = new Database(file, { readonly: true });
  try { return (db.prepare("SELECT value FROM instance WHERE key = 'schema_digest'").get() as { value: string }).value; } finally { db.close(); }
};
const anIndex = (): string => freshObjects(source).find((object) => object.type === "index" && object.sql !== null)!.name;

describe("the index step", () => {
  it("adds the indexes a database lacks, after a backup of it as it was, and sets the digest a Governor opens", async () => {
    const index = anIndex();
    older(`DROP INDEX "${index}"`);
    const backup = join(dir, "before.db");
    const done = await upgrade(data, source, backup);
    expect(done).toMatchObject({ kind: "upgraded", added: [index], digest: schemaDigest(source), backup });
    expect(digestOf(backup)).toBe("sha256:older");
    expect(digestOf(join(data, "brain.db"))).toBe(schemaDigest(source));
    const db = openDb(data);
    expect(objectsOf(db).some((object) => object.name === index)).toBe(true);
    db.close();
  });

  it("changes nothing and backs up nothing when run again", async () => {
    older(`DROP INDEX "${anIndex()}"`);
    await upgrade(data, source, join(dir, "first.db"));
    expect(await upgrade(data, source, join(dir, "second.db"))).toEqual({ kind: "same" });
    expect(existsSync(join(dir, "second.db"))).toBe(false);
  });

  it("refuses a database whose tables differ from the schema's, and leaves it as it was", async () => {
    older(`DROP INDEX "${anIndex()}"; CREATE TABLE extra (x TEXT)`);
    await expect(upgrade(data, source, join(dir, "before.db"))).rejects.toThrow(/the table extra, which the schema does not/u);
    older("ALTER TABLE notes ADD COLUMN extra TEXT; DROP TABLE extra");
    await expect(upgrade(data, source, join(dir, "before.db"))).rejects.toThrow(/the table notes is not made as the schema makes it/u);
    expect(existsSync(join(dir, "before.db"))).toBe(false);
    expect(digestOf(join(data, "brain.db"))).toBe("sha256:older");
  });

  it("refuses while another connection has the database open, as the Governor's reading thread does", async () => {
    older(`DROP INDEX "${anIndex()}"`);
    const reader = openReadOnly(data);
    reader.prepare("SELECT COUNT(*) FROM tasks").get();
    try {
      await expect(upgrade(data, source, join(dir, "before.db"))).rejects.toThrow(Refused);
      await expect(upgrade(data, source, join(dir, "before.db"))).rejects.toThrow(/held open/u);
    } finally {
      reader.close();
    }
    expect(existsSync(join(dir, "before.db"))).toBe(false);
    expect(digestOf(join(data, "brain.db"))).toBe("sha256:older");
  });

  it("plans from what a database holds: the same, indexes alone, or refused", () => {
    const objects = freshObjects(source);
    const index = anIndex();
    expect(plan({ digest: schemaDigest(source), objects: [] }, source)).toEqual({ kind: "same" });
    expect(plan({ digest: "sha256:older", objects: objects.filter((object) => object.name !== index) }, source)).toMatchObject({ kind: "indexes", add: [{ name: index }] });
    // Spaces and comments are not a difference; a statement that differs is, an index included.
    const respaced = objects.map((object) => (object.name === index ? { ...object, sql: `${object.sql!.replace(/ /gu, "  ")} -- said again` } : object));
    expect(plan({ digest: "sha256:older", objects: respaced }, source)).toMatchObject({ kind: "indexes", add: [] });
    const changed = objects.map((object) => (object.name === index ? { ...object, sql: `${object.sql!.replace(/\)$/u, "")}, rowid)` } : object));
    expect(plan({ digest: "sha256:older", objects: changed }, source)).toEqual({ kind: "refused", reasons: [`the index ${index} is not made as the schema makes it`] });
    expect(plan({ digest: "sha256:older", objects: objects.filter((object) => object.name !== "notes") }, source)).toMatchObject({ kind: "refused" });
  });

  it("reads a statement as SQLite runs it: comments and runs of spaces left out, quoted text kept", () => {
    expect(normalSql("CREATE TABLE t ( -- the key\n  a TEXT DEFAULT 'x  -- y' , /* no */ b )")).toBe("CREATE TABLE t(a TEXT DEFAULT 'x -- y',b)");
    expect(normalSql(null)).toBeNull();
  });
});

describe("check and memory", () => {
  const item = (id: ReadinessItem["id"], level: ReadinessItem["level"], params: ReadinessItem["params"] = {}): ReadinessItem => ({ id, level, params, fix: null });
  it("say every workspace's blockers and warnings, its inbox, and what runs", () => {
    const report = checkReport([
      { slug: "ops", name: "Ops", readiness: [item("no-runner", "blocker"), item("unpriced", "warning", { models: ["a", "b"] }), item("model", "ok")], inbox: { total: 3, counts: { approval: 2, answer: 1 } }, running: 1, needsYou: 3, attemptsRunning: 1, attemptsWaiting: 2 },
      { slug: "acme", name: "Acme", readiness: [], inbox: { total: 0, counts: {} }, running: 0, needsYou: 0, attemptsRunning: 0, attemptsWaiting: 0 },
    ]);
    expect(report.lines).toEqual([
      "   acme (Acme): 0 blockers, 0 warnings; inbox 0; 0 running, 0 need you; attempts 0 running, 0 waiting",
      "!! ops (Ops): 1 blocker, 1 warning; inbox 3 (approval 2, answer 1); 1 running, 3 need you; attempts 1 running, 2 waiting",
      "     blocker no-runner",
      "     warning unpriced (models: a, b)",
      "2 workspaces: 1 blocker, 1 warning",
    ]);
    expect(report.blockers).toBe(1);
  });

  it("reads the Governor's resident memory against its budget", () => {
    expect(memoryReport({ governorMb: 120, budgetMb: 160 })).toEqual({ line: "the Governor holds 120 MB resident, 75% of its 160 MB budget", over: false });
    expect(memoryReport({ governorMb: 200, budgetMb: 160 }).over).toBe(true);
    expect(memoryReport(undefined).line).toMatch(/instance admin only/u);
  });
});

describe("a call of the operator's scripts", () => {
  const timedOut = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
  it("is tried again, waiting twice as long each time, only when the connection failed", async () => {
    expect(transient(timedOut)).toBe(true);
    expect(transient(Object.assign(new Error("timeout"), { name: "TimeoutError" }))).toBe(true);
    expect(transient(new Error("pack.release: refused"))).toBe(false);
    expect([1, 2, 3].map((n) => backoff(n))).toEqual([5000, 10_000, 20_000]);
    const waited: number[] = [];
    let tries = 0;
    const quiet = { wait: async (ms: number) => { waited.push(ms); }, say: () => undefined };
    expect(await retrying(async () => { tries++; if (tries < 3) throw timedOut; return "done"; }, quiet)).toBe("done");
    expect(waited).toEqual([5000, 10_000]);
    await expect(retrying(async () => { throw new Error("refused"); }, quiet)).rejects.toThrow("refused");
    expect(waited).toHaveLength(2);
    await expect(retrying(async () => { throw timedOut; }, { ...quiet, tries: 2 })).rejects.toBe(timedOut);
  });
});
