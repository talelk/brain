import Database from "better-sqlite3";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Where `BRAIN_STATEMENTS` names a folder, every statement the Governor prepares in a test is written there with the line that prepared it,
 * for the check of query plans (`scripts/resources.mjs`). Nothing of the product knows of it: it watches the driver's `prepare`, also once
 * the Governor puts its cache in its place.
 */
const folder = process.env["BRAIN_STATEMENTS"];
if (folder) {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${process.pid}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
  const root = join(import.meta.dirname, "..");
  const seen = new Set<string>();
  type Prepare = (this: Database.Database, sql: string) => Database.Statement;
  const proto = Database.prototype as unknown as { prepare: Prepare };
  const own = proto.prepare;
  /** The one line of the connection's own cache that prepares, for whoever asked it. */
  const cacheLine = readFileSync(join(root, "apps/governor/src/db.ts"), "utf8").split("\n").findIndex((line) => line.includes("const statement = prepare(source);")) + 1;
  /** The line of the Governor that asked: the first frame of its sources, the cache of the connection left out. */
  const site = (): string | undefined => {
    const held = Error.stackTraceLimit;
    Error.stackTraceLimit = 8;
    const frames = new Error().stack?.split("\n") ?? [];
    Error.stackTraceLimit = held;
    for (const frame of frames) {
      const found = /(\/apps\/governor\/src\/[^:)]+):(\d+):\d+/u.exec(frame);
      if (found && !(found[1]!.endsWith("/db.ts") && Number(found[2]) === cacheLine)) return `${relative(root, `${root}${found[1]}`)}:${found[2]}`;
    }
    return undefined;
  };
  /** A statement is written down once, with the first line seen preparing it: finding that line costs too much to do at every call. */
  const noted = (prepare: Prepare): Prepare => function (this: Database.Database, sql: string) {
    if (!seen.has(sql)) {
      const at = site();
      // A statement of a test is no statement of the Governor; the Governor may prepare the same words later.
      if (at) { seen.add(sql); appendFileSync(file, `${JSON.stringify({ sql, at })}\n`); }
    }
    return prepare.call(this, sql);
  };
  // The cache the Governor puts in place of `prepare` is wrapped as it is set, as the connection's own property, which a test may spy on.
  Object.defineProperty(Database.prototype, "prepare", {
    configurable: true,
    get: () => noted(own),
    set(this: Database.Database, cache: Prepare) { Object.defineProperty(this, "prepare", { value: noted(cache), writable: true, configurable: true, enumerable: true }); },
  });
}
