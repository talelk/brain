import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { signIn } from "./brain-client";
import { capsOf, readSuite, reportMarkdown, runSuite, spentThisMonth, type Report } from "./bench/real";

/**
 * `pnpm bench:real <suite.toml> [--out bench] [--poll 15]`: runs a suite of real work on a Brain (docs/architecture.md section 1, "The
 * real-work benchmark") and writes `<out>/real-<suite>-<day>.json` and `.md`, compared with the suite's previous report there.
 *
 * It signs in at BRAIN_URL as BRAIN_ADMIN_EMAIL (BRAIN_ADMIN_PASSWORD), an admin of the suite's workspace. It refuses to start without
 * BRAIN_BENCH_MONTHLY_USD and BRAIN_BENCH_RUN_USD: the month's cap counts every report of this UTC month in <out>, or what Brain says
 * the workspace spent this month when that is more. SIGINT or SIGTERM stops the goal under way, counts it and writes brain.toml back.
 */
const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string", default: "bench" }, poll: { type: "string", default: "15" } } });
const fail = (text: string): never => { console.error(text); process.exit(2); };
const file = positionals[0] ?? fail("usage: pnpm bench:real <suite.toml> [--out bench] [--poll seconds]");
const caps = (() => { try { return capsOf(process.env); } catch (error) { return fail((error as Error).message); } })();
const suite = (() => { try { return readSuite(readFileSync(file, "utf8")); } catch (error) { return fail((error as Error).message); } })();
const url = process.env["BRAIN_URL"] ?? fail("BRAIN_URL is not set: the address of the Brain to measure.");
const email = process.env["BRAIN_ADMIN_EMAIL"] ?? fail("BRAIN_ADMIN_EMAIL is not set: an admin of the suite's workspace.");
const password = process.env["BRAIN_ADMIN_PASSWORD"] ?? fail("BRAIN_ADMIN_PASSWORD is not set.");
const pollMs = Number.isFinite(Number(values.poll)) && Number(values.poll) >= 1 ? Number(values.poll) * 1000 : fail("--poll is a number of seconds, 1 or more.");

const folder = resolve(values.out);
mkdirSync(folder, { recursive: true });
const reports = readdirSync(folder).filter((name) => /^real-.+\.json$/u.test(name)).sort().map((name) => ({ name, report: JSON.parse(readFileSync(join(folder, name), "utf8")) as Report }));
const now = Date.now();
const day = new Date(now).toISOString().slice(0, 10);
const taken = new Set(reports.map((one) => one.name));
let base = `real-${suite.name}-${day}`;
for (let n = 2; taken.has(`${base}.json`); n += 1) base = `real-${suite.name}-${day}-${n}`;
// A run that started no goal measured nothing to compare with.
const previous = reports.filter((one) => one.report.suite === suite.name && one.report.rows.length > 0).sort((a, b) => a.report.at.localeCompare(b.report.at)).at(-1)?.report ?? null;
const monthBefore = spentThisMonth(reports.map((one) => one.report), now);
let commit = "unknown";
try { commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a checkout */ }

/** Written whole each time, through a file beside it, so a run cut short leaves the last whole report. */
const save = (report: Report): void => {
  for (const [ext, text] of [["json", `${JSON.stringify(report, null, 2)}\n`], ["md", reportMarkdown(report, previous)]] as const) {
    writeFileSync(join(folder, `${base}.${ext}.part`), text);
    renameSync(join(folder, `${base}.${ext}.part`), join(folder, `${base}.${ext}`));
  }
};

// Asked to end: the goal under way is stopped and counted, the report saved and brain.toml written back; asked again, it ends at once.
const ending = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const) {
  process.on(name, () => {
    if (ending.signal.aborted) process.exit(130);
    console.log("Ending: the goal under way is stopped and counted (press again to leave at once).");
    ending.abort();
  });
}

const brain = await signIn(url, email, password);
const report = await runSuite({
  signal: ending.signal,
  brain, suite, caps, monthBefore, now: Date.now, awake: () => performance.now(),
  report: { suite: suite.name, at: new Date(now).toISOString(), brain: new URL(url).origin, commit, caps: { monthlyUsd: caps.monthlyMicroUsd / 1e6, runUsd: caps.runMicroUsd / 1e6, monthSpentBeforeUsd: monthBefore / 1e6 } },
  wait: () => new Promise((done) => setTimeout(done, pollMs)),
  save, say: (text) => console.log(text),
});
save(report);
console.log(`\n${reportMarkdown(report, previous)}\nWritten to ${join(values.out, base)}.json and .md`);
process.exit(report.partial ? 1 : 0);
