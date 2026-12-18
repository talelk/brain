import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Health, Inbox, Overview, ReadinessItem } from "../packages/contracts/src/api";
import { schemaSource } from "../apps/governor/src/db";
import { signIn, type BrainClient } from "./brain-client";
import { plan, Refused, upgrade, type Found } from "./schema-indexes";

/**
 * `pnpm ops <command>`: the operator's commands for a Brain somewhere else (docs/architecture.md section 1, "Operator commands"). These are
 * the ones in TypeScript; `scripts/ops.sh` runs them and the ones that work on the host over ssh.
 *
 *   check                       every workspace the account sees: its readiness blockers and warnings, what waits in its inbox, what runs
 *                               and what needs a person. Exits 1 when a workspace has a blocker.
 *   memory                      the memory the Governor holds resident against its budget, from Health. Exits 1 when it is over.
 *   indexes plan [--source <checkout>]
 *                               reads what a database holds (JSON on standard input: {digest, objects}) and says whether the schema of the
 *                               checkout (default this one) is the same, adds only indexes (exit 3) or is refused (exit 1).
 *   indexes apply [--backup <file>]
 *                               adds the indexes the schema of this checkout has and the database of BRAIN_DATA_DIR (or <BRAIN_HOME>/data)
 *                               lacks, after a backup; refused while any process has the database open, and for any other difference.
 *
 * `check` and `memory` sign in at BRAIN_URL as BRAIN_ADMIN_EMAIL with BRAIN_ADMIN_PASSWORD, an instance admin.
 */

/** One workspace as `check` reads it. */
export interface WorkspaceState {
  readonly slug: string;
  readonly name: string;
  readonly readiness: readonly ReadinessItem[];
  readonly inbox: Pick<Inbox, "total" | "counts">;
  readonly running: number;
  readonly needsYou: number;
  readonly attemptsRunning: number;
  readonly attemptsWaiting: number;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
const paramsOf = (item: ReadinessItem): string => {
  const entries = Object.entries(item.params);
  return entries.length === 0 ? "" : ` (${entries.map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`).join("; ")})`;
};

/** What `check` prints, and whether any workspace has a blocker. */
export function checkReport(workspaces: readonly WorkspaceState[]): { lines: string[]; blockers: number; warnings: number } {
  const lines: string[] = [];
  let blockers = 0;
  let warnings = 0;
  for (const one of [...workspaces].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const blocking = one.readiness.filter((item) => item.level === "blocker");
    const warning = one.readiness.filter((item) => item.level === "warning");
    blockers += blocking.length;
    warnings += warning.length;
    const kinds = Object.entries(one.inbox.counts).filter(([, count]) => (count ?? 0) > 0).map(([kind, count]) => `${kind} ${count}`);
    lines.push(`${blocking.length > 0 ? "!!" : "  "} ${one.slug} (${one.name}): ${plural(blocking.length, "blocker")}, ${plural(warning.length, "warning")}; inbox ${one.inbox.total}${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}; ${one.running} running, ${one.needsYou} need you; attempts ${one.attemptsRunning} running, ${one.attemptsWaiting} waiting`);
    for (const item of [...blocking, ...warning]) lines.push(`     ${item.level} ${item.id}${paramsOf(item)}`);
  }
  lines.push(`${plural(workspaces.length, "workspace")}: ${plural(blockers, "blocker")}, ${plural(warnings, "warning")}`);
  return { lines, blockers, warnings };
}

/** What `memory` prints, and whether the Governor holds more than its budget. */
export function memoryReport(resources: Health["resources"]): { line: string; over: boolean } {
  if (!resources) return { line: "the Governor's memory is shown to an instance admin only", over: false };
  const share = Math.round((resources.governorMb / resources.budgetMb) * 100);
  const over = resources.governorMb > resources.budgetMb;
  return { line: `the Governor holds ${resources.governorMb} MB resident, ${share}% of its ${resources.budgetMb} MB budget${over ? ": OVER" : ""}`, over };
}

/** Every workspace the account sees, as `check` reads it: one at a time, so that a Brain at work is asked little at once. */
async function workspaceStates(client: BrainClient): Promise<WorkspaceState[]> {
  const overview = (await client.query("overview", {})) as Overview;
  const states: WorkspaceState[] = [];
  for (const one of overview.workspaces) {
    const health = (await client.query("health", { workspaceId: one.id })) as Health;
    const inbox = (await client.query("inbox", { workspaceId: one.id, limit: 1 })) as Inbox;
    states.push({ slug: one.slug, name: one.name, readiness: health.readiness, inbox, running: one.running, needsYou: one.needsYou, attemptsRunning: one.attemptsRunning, attemptsWaiting: one.attemptsWaiting });
  }
  return states;
}

function signedIn(): Promise<BrainClient> {
  const { BRAIN_URL: url = "http://localhost:3100", BRAIN_ADMIN_EMAIL: email, BRAIN_ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) throw new Error("set BRAIN_URL, BRAIN_ADMIN_EMAIL and BRAIN_ADMIN_PASSWORD (an instance admin)");
  return signIn(url, email, password);
}

const option = (args: readonly string[], name: string): string | undefined => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function main(args: readonly string[]): Promise<number> {
  const [command, sub] = args;
  if (command === "check") {
    const report = checkReport(await workspaceStates(await signedIn()));
    for (const line of report.lines) console.log(line);
    return report.blockers > 0 ? 1 : 0;
  }
  if (command === "memory") {
    const client = await signedIn();
    const overview = (await client.query("overview", {})) as Overview;
    const any = overview.workspaces.find((one) => one.platform === "admin") ?? overview.workspaces[0];
    if (!any) throw new Error("the account sees no workspace, and Health is read in one");
    const report = memoryReport(((await client.query("health", { workspaceId: any.id })) as Health).resources);
    console.log(report.line);
    return report.over ? 1 : 0;
  }
  if (command === "indexes" && sub === "plan") {
    const source = resolve(option(args, "--source") ?? ROOT);
    const schema = schemaSource((name) => readFileSync(join(source, "apps", "governor", "src", name), "utf8"));
    const step = plan(JSON.parse(readFileSync(0, "utf8")) as Found, schema);
    if (step.kind === "same") { console.log("the database is of this schema"); return 0; }
    if (step.kind === "refused") { for (const reason of step.reasons) console.log(reason); return 1; }
    console.log(step.add.length > 0 ? `the schema adds only indexes: ${step.add.map((index) => index.name).join(", ")}` : "the schema differs in nothing the database holds: only its digest is set");
    return 3;
  }
  if (command === "indexes" && sub === "apply") {
    const home = resolve(process.env["BRAIN_HOME"] ?? join(homedir(), ".local", "share", "brain"));
    const data = resolve(process.env["BRAIN_DATA_DIR"] ?? join(home, "data"));
    const backupFile = resolve(option(args, "--backup") ?? join(home, "backups", `brain-before-indexes-${new Date().toISOString().replace(/[:.]/gu, "-")}.db`));
    const done = await upgrade(data, schemaSource(), backupFile);
    if (done.kind === "same") console.log(`${data}/brain.db is of this schema already: nothing was changed`);
    else console.log(`${data}/brain.db: ${done.added.length > 0 ? `added ${done.added.join(", ")}` : "nothing to add"}, digest set to ${done.digest}; objects, ${done.rows} rows and integrity checked. The database as it was is in ${done.backup}`);
    return 0;
  }
  console.error("usage: pnpm ops check | memory | indexes plan [--source <checkout>] | indexes apply [--backup <file>] | backup [--fetch <folder>] | remote <script>");
  return 2;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Refused ? "refused" : "ops"}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
