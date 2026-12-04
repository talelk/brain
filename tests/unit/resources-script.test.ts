import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GOVERNOR_MEMORY_BUDGET_MB } from "../../packages/contracts/src/resources";
import { installLines } from "../../scripts/resources/install.mjs";
import { measuredLines, type Measured } from "../../scripts/resources/measured.mjs";
import { aliases, allowedBy, binding, hasPlan, scansOf } from "../../scripts/resources/plans.mjs";
import { compared, unsourced, weighed } from "../../scripts/resources/web.mjs";

/** The resource budget's checks (docs/architecture.md section 11): what each one counts and when it says a budget is passed. */
const budget = JSON.parse(readFileSync(new URL("../../docs/resources.json", import.meta.url), "utf8"));

describe("the budgets", () => {
  it("give Health the same figure for the Governor's memory as docs/resources.json", () => {
    expect(budget.installation.governorRssMb).toBe(GOVERNOR_MEMORY_BUDGET_MB);
  });
});

describe("query plans", () => {
  const watched = ["tasks", "usage", "events"];
  it("binds nothing for every question mark and name, none of those inside a string", () => {
    expect(binding("SELECT * FROM tasks WHERE id=? AND title='why?' AND state IN (?, ?)")).toEqual([null, null, null]);
    expect(binding("SELECT * FROM tasks WHERE id=@id AND title LIKE @like AND root_id=@id AND note='a@b.c'")).toEqual([{ id: null, like: null }]);
    expect(binding("SELECT ?1, ?2, ?1")).toEqual([null, null]);
    expect([hasPlan("  with x as (select 1) select * from x"), hasPlan("PRAGMA optimize"), hasPlan("CREATE TABLE t(x)")]).toEqual([true, false, false]);
  });

  it("says which table a name stands for, aliases included", () => {
    const named = aliases(`SELECT * FROM tasks t CROSS JOIN usage AS u ON u.task_id = t.id LEFT JOIN "user" who ON who.id = t.created_by, events e WHERE t.id = ?`);
    expect([...named.get("t")!, ...named.get("u")!, ...named.get("who")!, ...named.get("e")!]).toEqual(["tasks", "usage", "user", "events"]);
    expect(named.has("where")).toBe(false);
  });

  it("finds a table read through, whole or along a whole index, and not along an index that holds only what is open", () => {
    const sql = "SELECT * FROM tasks t JOIN usage u ON u.task_id = t.id";
    const partial = new Set(["tasks_needs_you"]);
    expect(scansOf(sql, ["SCAN t", "SEARCH u USING INDEX usage_task (task_id=?)"], watched, partial)).toEqual([{ table: "tasks", step: "SCAN t" }]);
    expect(scansOf(sql, ["SCAN t USING COVERING INDEX tasks_root"], watched, partial)).toHaveLength(1);
    expect(scansOf(sql, ["SCAN t USING INDEX tasks_needs_you", "SCAN json_each VIRTUAL TABLE INDEX 1:", "SCAN tree"], watched, partial)).toEqual([]);
  });

  it("finds a search of a workspace's whole history by a statement that asks for some days of it", () => {
    const days = "SELECT agent, SUM(input_tokens) FROM usage u WHERE u.workspace_id=? AND u.day>=? GROUP BY 1";
    const wide = "SEARCH u USING INDEX usage_agent (workspace_id=?)";
    expect(scansOf(days, [wide], watched, new Set())).toEqual([{ table: "usage", step: wide }]);
    expect(scansOf(days, ["SEARCH u USING INDEX usage_workspace_day (workspace_id=? AND day>?)"], watched, new Set())).toEqual([]);
    expect(scansOf("SELECT 1 FROM usage u WHERE u.workspace_id=?", [wide], watched, new Set())).toEqual([]);
  });

  it("covers a scan only by an allowance of its table and its statement", () => {
    const allowed = [{ table: "events", statement: "FROM events ORDER BY seq DESC LIMIT 1", reason: "one row" }];
    expect(allowedBy(allowed, "SELECT seq FROM events\n  ORDER BY seq DESC LIMIT 1", "events")).toBe(allowed[0]);
    expect(allowedBy(allowed, "SELECT seq FROM events ORDER BY seq", "events")).toBeUndefined();
    expect(allowedBy(allowed, "SELECT seq FROM events ORDER BY seq DESC LIMIT 1", "tasks")).toBeUndefined();
    for (const one of budget.plans.allowed) expect(one.reason).toBeTruthy();
  });
});

describe("the web app's weight", () => {
  const files: Record<string, number> = { "/assets/index.js": 20_480, "/assets/frame.js": 10_240, "/assets/index.css": 5_120, "/assets/home.js": 3_072, "/assets/shared.js": 1_024, "/assets/en.js": 2_048 };
  const html = `<script>const files = {"pages":{"home":["/assets/home.js","/assets/shared.js"]},"locales":{"en":["/assets/en.js"]}};</script><script type="module" src="/assets/index.js"></script><link rel="modulepreload" href="/assets/frame.js"><link rel="stylesheet" href="/assets/index.css">`;
  const read = (file: string): Buffer => (file === "/index.html" ? Buffer.from(html) : Buffer.alloc(files[file.replace(/\.br$/u, "")]!));

  it("counts what the frame, the stylesheet, each page and each language send compressed", () => {
    expect(weighed(read)).toEqual({ entry: 30, css: 5, pages: { home: 4 }, locales: { en: 2 } });
    expect(() => weighed(() => Buffer.from("<html></html>"))).toThrow(/preload script/u);
  });

  it("counts a part that comes only on request by what it adds to its page, and only when the build lists one", () => {
    const withLazy = html.replace('"locales":{"en":["/assets/en.js"]}', '"locales":{"en":["/assets/en.js"]},"lazy":{"conversation":["/assets/chat.js"]}');
    const lazyFiles: Record<string, number> = { ...files, "/assets/chat.js": 66_560 };
    const reader = (file: string): Buffer => (file === "/index.html" ? Buffer.from(withLazy) : Buffer.alloc(lazyFiles[file.replace(/\.br$/u, "")]!));
    expect(weighed(reader)).toEqual({ entry: 30, css: 5, pages: { home: 4 }, locales: { en: 2 }, lazy: { conversation: 65 } });
  });

  it("says a figure is over its budget, and one with no budget or no figure", () => {
    const lines = compared({ entry: 30, pages: { home: 4, new: 1 } }, { entry: 29, pages: { home: 4, gone: 2 } });
    expect(lines.map((line) => [line.text, line.ok])).toEqual([["entry: 30 of 29 KB", false], ["pages home: 4 of 4 KB", true], ["pages gone: not measured KB with a budget of 2", false], ["pages new: 1 KB with no budget", false]]);
  });

  it("names the design system's components a build holds that the stylesheet does not scan", () => {
    const css = '@source "../node_modules/@talelk/newui-atoms/src/atoms/{Button,Badge}/*.tsx";\n@source "../node_modules/@talelk/newui-atoms/src/lib/{tv,field}.{ts,tsx}";';
    const built = ["/x/node_modules/@talelk/newui-atoms/src/atoms/Button/Button.tsx", "/x/node_modules/@talelk/newui-atoms/src/lib/field.tsx", "/x/node_modules/@talelk/newui-atoms/src/atoms/Switch/Switch.tsx", "/x/node_modules/@talelk/newui-atoms/src/lib/tw-merge.config.ts", "/x/apps/web/src/app.tsx"];
    expect(unsourced(built, css)).toEqual(["newui-atoms/atoms/Switch/Switch.tsx"]);
  });
});

describe("the installation", () => {
  const root = mkdtempSync(join(tmpdir(), "brain-install-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const write = (part: string, dependencies: Record<string, string>, source: string): void => {
    mkdirSync(join(root, part, "src"), { recursive: true });
    writeFileSync(join(root, part, "package.json"), JSON.stringify({ dependencies }));
    writeFileSync(join(root, part, "src", "main.ts"), source);
  };

  it("is one SQLite file and no other database or broker", () => {
    for (const part of ["apps/governor", "apps/runner", "apps/launcher", "apps/store", "packages/contracts"]) write(part, {}, "");
    write("apps/governor", { "better-sqlite3": "13" }, 'new Database(join(dataDir, "brain.db"));');
    expect(installLines(root, ["redis", "pg"]).map((line) => line.ok)).toEqual([true, true]);
    write("apps/runner", { redis: "5" }, 'const cache = new Database("cache.db");');
    expect(installLines(root, ["redis", "pg"]).map((line) => [line.ok, line.text])).toEqual([[false, "apps/runner depends on redis"], [false, 'apps/runner/src/main.ts opens another database: const cache = new Database("cache.db");']]);
  });
});

describe("the measured budget", () => {
  const idle = { rssMb: { governor: 140, store: 60, launcher: 60, runner: 80 }, totalRssMb: 340, cpuPercent: 0.4 };
  const measured: Measured = { empty: idle, enginesBesideLauncher: idle, enginesAlone: idle, seeded: idle, sandboxesStarted: 0, suspended: 10_000, queryP95Ms: { overview: 40 }, commandP95Ms: { "task.answer": 5 }, settleP95Ms: 1, claims: { queuedP95Ms: 18, routedColdMs: 40, planStallMs: 5 } };

  it("passes what is within every budget, and fails memory, a sandbox started or too few goals", () => {
    expect(measuredLines(measured, budget).filter((line) => !line.ok)).toEqual([]);
    const over = measuredLines({ ...measured, seeded: { ...idle, totalRssMb: 360 }, sandboxesStarted: 1, suspended: 9_000 }, budget).filter((line) => !line.ok);
    expect(over.map((line) => line.text)).toEqual(["control plane memory, idle, with goals waiting: 360 MB of 350", "sandboxes started while nothing ran: 1 of 0", "goals waiting while measured: 9000, at least 10000"]);
  });

  it("allows a shared machine its tolerance for memory and time, never for sandboxes, and counts what was not measured as over", () => {
    expect(measuredLines({ ...measured, seeded: { ...idle, totalRssMb: 500 } }, budget, 1.5).filter((line) => !line.ok)).toEqual([]);
    expect(measuredLines({ ...measured, sandboxesStarted: 1 }, budget, 1.5).filter((line) => !line.ok)).toHaveLength(1);
    expect(measuredLines({ sandboxesStarted: 0, suspended: 10_000 }, budget).filter((line) => !line.ok).length).toBeGreaterThan(5);
  });
});
