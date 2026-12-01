import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import ts from "typescript";
import { createGovernor, type Governor } from "../../apps/governor/src/app";
import { optimize, tx } from "../../apps/governor/src/db";
import { archivedGoals, proofBytes } from "../../apps/governor/src/reader/held";
import { computeInsights } from "../../apps/governor/src/reader/insights";
import { packWork } from "../../apps/governor/src/reader/scores";
import { settle } from "../../apps/governor/src/tasks/orchestrator";
import { tick } from "../../apps/governor/src/tasks/tick";
import { REPO } from "../bench/processes";
import { enrol, hello, type Send } from "../bench/runner";
import { seed } from "../bench/seed";
import { allowedBy, binding, hasPlan, scansOf } from "./plans.mjs";

/**
 * The checks of the database the resource budget makes (docs/architecture.md section 11): the plan of every statement the Governor prepares,
 * on a database with goals and the planner's statistics of them, and how many statements a claim, a settle and a goal's page run, which may
 * not grow with the number of goals.
 */
export interface Budget {
  /** The most statements each measured piece of work may run. */
  readonly statements: Readonly<Record<string, number>>;
  readonly plans: { readonly tables: readonly string[]; readonly allowed: ReadonlyArray<{ readonly table: string; readonly statement: string; readonly reason: string }>; /** The least share of the Governor's `prepare` lines the tests must have run, for their record to count. */ readonly coverage: number };
}
export interface Line { readonly ok: boolean; readonly text: string }

const GOVERNOR = join(REPO, "apps", "governor", "src");
const sources = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(folder, entry.name)) : entry.name.endsWith(".ts") || entry.name.endsWith(".sql") ? [join(folder, entry.name)] : []));

/** The lines of the Governor that prepare a statement. */
export const prepareLines = (): string[] => sources(GOVERNOR).filter((file) => file.endsWith(".ts")).flatMap((file) =>
  readFileSync(file, "utf8").split("\n").flatMap((line, at) => (line.includes(".prepare(") ? [`${relative(REPO, file)}:${at + 1}`] : [])));

/** The statements the tests recorded since the Governor's sources last changed (`BRAIN_STATEMENTS`); older records are removed. */
export function recorded(folder: string): Map<string, string> {
  const changed = Math.max(...sources(GOVERNOR).map((file) => statSync(file).mtimeMs));
  const found = new Map<string, string>();
  if (!existsSync(folder)) return found;
  for (const name of readdirSync(folder)) {
    const file = join(folder, name);
    if (statSync(file).mtimeMs < changed) { rmSync(file); continue; }
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) { const one = JSON.parse(line) as { sql: string; at: string }; if (!found.has(one.sql)) found.set(one.sql, one.at); }
  }
  return found;
}

/** The statements the sources hand to `prepare` as they are written, which no test may have run. */
function literal(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sources(GOVERNOR).filter((name) => name.endsWith(".ts"))) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const written = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare" ? node.arguments[0] : undefined;
      if (written && (ts.isStringLiteral(written) || ts.isNoSubstitutionTemplateLiteral(written))) found.set(written.text, `${relative(REPO, file)}:${source.getLineAndCharacterOfPosition(written.getStart(source)).line + 1}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

/** A Governor of its own with one workspace and its first account, asked in this process; no address it asks answers anything but nothing. */
async function governorWith(home: string): Promise<{ governor: Governor; send: Send; api: <T>(kind: "command" | "query", type: string, input: object) => Promise<T>; workspaceId: string; person: string }> {
  const base = "http://127.0.0.1:3100";
  const governor = await createGovernor({ dataDir: home, baseUrl: base, fetch: (async () => Response.json({ data: [] })) as typeof fetch });
  let cookie = "";
  const send: Send = (path, init = {}) => Promise.resolve(governor.app.fetch(new Request(`${base}${path}`, init)));
  const api = async <T>(kind: "command" | "query", type: string, input: object): Promise<T> => {
    const response = await send(`/v1/${kind}`, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type, input, ...(kind === "command" ? { idempotencyKey: randomUUID() } : {}) }) });
    if (!cookie) cookie = response.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
    const answer = (await response.json()) as { output?: T; error?: { message: string } };
    if (answer.error) throw new Error(`${type}: ${answer.error.message}`);
    return answer.output as T;
  };
  await api("command", "setup.create", { token: readFileSync(join(home, "setup.token"), "utf8").trim(), name: "Maya", email: "maya@example.com", password: "correct horse battery" });
  const { workspaceId } = await api<{ workspaceId: string }>("command", "workspace.create", { name: "Measured", packs: ["base"] });
  const { content } = await api<{ content: string }>("query", "file.read", { workspaceId, path: "brain.toml" });
  await api("command", "file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "measured"\n` }] });
  const { user } = await api<{ user: { id: string } }>("query", "me", {});
  return { governor, send, api, workspaceId, person: user.id };
}

/** How many statements run while `work` does. */
async function counted(governor: Governor, work: () => unknown): Promise<number> {
  const db = governor.gov.db as unknown as { prepare: (sql: string) => object };
  const real = db.prepare;
  let ran = 0;
  const watched = (statement: object): object => new Proxy(statement, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...values: unknown[]) => { if (name === "get" || name === "all" || name === "run" || name === "iterate") ran += 1; return (value as (...args: unknown[]) => unknown).apply(target, values); };
    },
  });
  db.prepare = (sql) => watched(real.call(db, sql));
  try { await work(); } finally { db.prepare = real; }
  return ran;
}

/** The statements of a claim, a settle and a goal's page with 200 goals of each kind and again with 400. */
export async function statementCounts(): Promise<[Record<string, number>, Record<string, number>]> {
  const home = mkdtempSync(join(tmpdir(), "brain-statements-"));
  const { governor, send, api, workspaceId, person } = await governorWith(home);
  try {
    const { gov } = governor;
    const { token } = await api<{ token: string }>("command", "runner.token", { name: "measured" });
    const runner = await hello(send, await enrol(send, token, "measured"));
    const other = await hello(send, await enrol(send, (await api<{ token: string }>("command", "runner.token", { name: "other" })).token, "other"), ["codex"]);
    const at = async (added: number): Promise<Record<string, number>> => {
      const made = seed(gov, { workspaceId, person, agent: "worker", suspended: added, finished: added, queued: added, parked: added, events: 1 });
      tick(gov);
      const goal = made.suspended[0] as string;
      // The first request of each runner and the first read of a page set up what later ones keep.
      await other.post("claim", { freeSlots: 1 });
      await runner.post("claim", { freeSlots: 1 });
      await api("query", "task.get", { workspaceId, taskId: made.queued.at(-2) as string });
      const refused = await counted(governor, () => other.post("claim", { freeSlots: 4 }));
      await api("command", "task.steer", { workspaceId, taskId: made.queued.at(-1) as string, priority: "high" });
      const claim = await counted(governor, () => runner.post("claim", { freeSlots: 1 }));
      const settled = await counted(governor, () => tx(gov.db, () => settle(gov, goal)));
      const page = await counted(governor, () => api("query", "task.get", { workspaceId, taskId: goal }));
      const queuedPage = await counted(governor, () => api("query", "task.get", { workspaceId, taskId: made.queued.at(-2) as string }));
      return { settle: settled, claim, "claim refused": refused, "task.get": page, "task.get queued": queuedPage };
    };
    return [await at(200), await at(200)];
  } finally {
    governor.close();
    rmSync(home, { recursive: true, force: true });
  }
}

export function countLines(small: Record<string, number>, large: Record<string, number>, budget: Budget["statements"]): Line[] {
  return Object.keys(budget).map((name) => {
    const [few, many, limit] = [small[name], large[name], budget[name] as number];
    const ok = few !== undefined && many === few && many <= limit;
    return { ok, text: `statements of ${name}: ${few} with 200 goals, ${many} with 400, of ${limit}${many !== few ? " (it grows with the goals)" : ""}` };
  });
}

/** A database as a busy installation's is, with the planner's statistics: goals, their runs, calls, approvals, checks and files. */
async function seededDatabase(home: string): Promise<{ governor: Governor; workspaceId: string }> {
  const { governor, workspaceId, person } = await governorWith(home);
  seed(governor.gov, { workspaceId, person, agent: "worker", suspended: 500, finished: 500, queued: 200, parked: 100, approvals: 50, events: 3 });
  governor.gov.db.exec(`BEGIN;
    INSERT INTO artifacts(digest, bytes, created_at_ms) SELECT 'sha256:seed' || rowid, 100, created_at_ms FROM attempts;
    INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms) SELECT 'sha256:seed' || rowid, workspace_id, task_id, id, 'out/x.md', 'output', 'text/markdown', created_at_ms FROM attempts;
    INSERT INTO approvals(id, workspace_id, task_id, attempt_id, tool, effect, subject_json, subject_digest, state, created_at_ms) SELECT 'ap_seed' || rowid, workspace_id, task_id, attempt_id, tool, 'write', '{}', 'sha256:seed', 'approved', created_at_ms FROM tool_calls;
    INSERT INTO checks(task_id, round, by_kind, by_id, attempt_id, pass, created_at_ms) SELECT task_id, 1, 'agent', 'checker', id, 1, created_at_ms FROM attempts;
    COMMIT;`);
  optimize(governor.gov.db);
  governor.gov.db.exec("ANALYZE");
  return { governor, workspaceId };
}

/**
 * Explains every statement of the record `folder` and of the sources on a seeded database, and answers each scan of a table that grows with
 * history that no allowance covers, and each allowance nothing uses any more.
 */
export async function planLines(folder: string, budget: Budget["plans"]): Promise<Line[]> {
  const home = mkdtempSync(join(tmpdir(), "brain-plans-"));
  // What the reading thread asks runs in its thread, which the tests' record does not see: it is run here, and recorded here.
  const own = join(home, "reader");
  mkdirSync(own, { recursive: true });
  process.env["BRAIN_STATEMENTS"] = own;
  await import("../../tests/statements");
  delete process.env["BRAIN_STATEMENTS"];
  const { governor, workspaceId } = await seededDatabase(join(home, "data"));
  try {
    const { db } = governor.gov;
    const now = Date.now();
    for (const run of [() => computeInsights(db, { workspaceIds: [workspaceId], days: 30, timeZone: "UTC" } as never, now), () => proofBytes(db, workspaceId), () => archivedGoals(db, workspaceId), () => packWork(db, 0)]) {
      try { run(); } catch { /* the statements it prepared before are recorded */ }
    }
    const tests = recorded(folder);
    const all = new Map([...literal(), ...tests, ...recorded(own)]);
    const lines = prepareLines();
    const ran = new Set([...tests.values()]);
    const share = lines.filter((line) => ran.has(line)).length / lines.length;
    if (share < budget.coverage) return [{ ok: false, text: `the tests' record holds ${Math.round(share * 100)}% of the lines that prepare a statement, under ${budget.coverage * 100}%: run pnpm test:core` }];
    const partial = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql LIKE '% WHERE %'").all() as Array<{ name: string }>).map((row) => row.name));
    const used = new Set<object>();
    const found: Line[] = [];
    let explained = 0;
    for (const [sql, at] of all) {
      if (!hasPlan(sql)) continue;
      let plan: string[];
      // A statement written in parts is not whole in the sources; the tests ran it whole.
      try { plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binding(sql)) as Array<{ detail: string }>).map((row) => row.detail); } catch (error) {
        if (tests.has(sql)) found.push({ ok: false, text: `${at} could not be explained: ${error instanceof Error ? error.message : error}` });
        continue;
      }
      explained += 1;
      for (const scan of scansOf(sql, plan, budget.tables, partial)) {
        const allowed = allowedBy(budget.allowed, sql, scan.table);
        if (allowed) used.add(allowed);
        else found.push({ ok: false, text: `${at} reads ${scan.table} through: ${scan.step}\n       ${sql.replace(/\s+/gu, " ").slice(0, 200)}` });
      }
    }
    const idle = budget.allowed.filter((one) => !used.has(one)).map((one) => ({ ok: false, text: `the allowance for ${one.table} in "${one.statement}" covers nothing any more: remove it from docs/resources.json` }));
    return [{ ok: found.length === 0 && idle.length === 0, text: `query plans: ${explained} statements explained, ${found.length} read a table that grows through` }, ...found, ...idle];
  } finally {
    governor.close();
    rmSync(home, { recursive: true, force: true });
  }
}
