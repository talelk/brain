#!/usr/bin/env node
// The resource budget, the part that is the same on every machine (docs/architecture.md section 11): what the web app weighs, that no
// statement of the Governor reads a table that grows with history through, that a claim, a settle and a goal's page cost as many
// statements with more goals, and that the installation is one SQLite file with no other database or broker. The budgets are in
// docs/resources.json; raising one is a decision made in that file. What depends on the machine (memory, processor, times) is
// `pnpm bench:resources`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import { installLines } from "./resources/install.mjs";
import { buildWeb, compared, unsourced, weighBuild } from "./resources/web.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const budget = JSON.parse(readFileSync(join(root, "docs", "resources.json"), "utf8"));
const statements = join(root, "node_modules", ".cache", "brain-statements");
let over = false;
const say = (lines) => { for (const line of lines) { over ||= !line.ok; console.log(`${line.ok ? "ok  " : "OVER"} ${line.text}`); } };

say(installLines(root, budget.dependencies.refused));

// The web app, built afresh so that what is weighed is what the sources say.
const built = mkdtempSync(join(tmpdir(), "brain-web-"));
try {
  const modules = await buildWeb(root, built);
  say(compared(weighBuild(built), budget.web, "KB", "web "));
  const missing = unsourced(modules, readFileSync(join(root, "apps", "web", "src", "index.css"), "utf8"));
  say([{ ok: missing.length === 0, text: missing.length === 0 ? "the stylesheet names every component of the design system the build holds" : `the stylesheet has no @source for ${missing.join(", ")} (apps/web/src/index.css)` }]);
} finally {
  rmSync(built, { recursive: true, force: true });
}

// The database: the Governor runs here from its sources, its log kept quiet.
register({ tsconfig: join(root, "tsconfig.typecheck.json") });
const log = console.log;
console.log = (...said) => { if (!String(said[0]).startsWith("ts=")) log(...said); };
const db = await import("./resources/db.ts");
if (db.recorded(statements).size === 0) {
  log("     the tests have not recorded their statements since the Governor changed: running them (pnpm test:core)");
  const ran = spawnSync("pnpm", ["test:core"], { cwd: root, stdio: "inherit" });
  if (ran.status !== 0) process.exit(ran.status ?? 1);
}
// The counts first: the check of plans puts the tests' record of statements on this process's driver.
const [small, large] = await db.statementCounts();
say(db.countLines(small, large, budget.statements));
say(await db.planLines(statements, budget.plans));
console.log = log;

if (over) {
  console.error("The resource budget is passed: make it lighter, or raise the budget in docs/resources.json and say why in the commit.");
  process.exit(1);
}
process.exit(0);
