import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

/**
 * The Brain Reliability Benchmark (docs/wiki/reliability-benchmark.md): the scenarios of tests/bench run against the real Governor, git
 * store, launcher and runners, with no paid model and simulated time. It writes `bench/reliability-<commit>.json` and the same as a
 * Markdown table, prints the table and the outcome measures of the record the scenarios left, and fails when a scenario fails or does not
 * come to an end. A scenario that cannot be shown yet says why; none is skipped in silence.
 *
 *   pnpm bench [--scenario kill-runner[,replay]] [--deterministic] [--out bench]
 */
const { values } = parseArgs({ options: { scenario: { type: "string", multiple: true }, deterministic: { type: "boolean", default: false }, out: { type: "string", default: "bench" } } });
const wanted = (values.scenario ?? []).flatMap((one) => one.split(",")).filter(Boolean);
const root = resolve(import.meta.dirname, "..");
const git = (...args: string[]): string => { try { return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim(); } catch { return ""; } };
const commit = git("rev-parse", "--short=12", "HEAD") || "unknown";
const name = `reliability-${commit}${git("status", "--porcelain") === "" ? "" : "-dirty"}`;
const folder = resolve(root, values.out);
mkdirSync(folder, { recursive: true });
const raw = join(folder, `${name}.json`);
rmSync(raw, { force: true });

const run = spawnSync(process.execPath, ["scripts/with-tmpdir.mjs", "vitest", "run", "--config", "tests/bench/vitest.config.ts"], {
  cwd: root, stdio: "inherit", env: { ...process.env, PATH: `${join(root, "node_modules/.bin")}:${process.env["PATH"] ?? ""}`, BRAIN_BENCH: wanted.join(","), BRAIN_BENCH_DETERMINISTIC: values.deterministic ? "1" : "", BRAIN_BENCH_OUT: raw },
});

interface Ran { readonly id: string; readonly title: string; readonly required: string; readonly method: string; readonly status: string; readonly reason?: string; readonly measures: Readonly<Record<string, number | string>>; readonly seconds: number }
interface Figure { readonly name: string; readonly value: number | null; readonly missing?: string; readonly part?: number; readonly of?: number }
let result: { scenarios: Ran[]; kpis: Figure[] };
try { result = JSON.parse(readFileSync(raw, "utf8")) as typeof result; } catch { console.error("The benchmark wrote no result: see the output above."); process.exit(1); }

const known = new Set(result.scenarios.map((one) => one.id));
const strange = wanted.filter((id) => !known.has(id));
if (strange.length > 0) { console.error(`There is no scenario ${strange.join(", ")}. The scenarios are: ${[...known].join(", ")}`); process.exit(2); }

const report = { commit, at: new Date().toISOString(), machine: { cpus: cpus().length, node: process.version, platform: process.platform }, ...result };
writeFileSync(raw, `${JSON.stringify(report, null, 2)}\n`);

/** A measure as the table says it: money in dollars, any other figure to three places with what was divided by what. */
const said = (one: Figure): string => {
  if (one.value === null) return `not measured yet (${one.missing})`;
  if (one.name === "cost-per-verified") return `$${(one.value / 1_000_000).toFixed(4)}`;
  const over = one.part === undefined ? "" : ` (${one.part} of ${one.of})`;
  return `${Math.round(one.value * 1000) / 1000}${over}`;
};
const cell =(text: string): string => text.replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
const measures = (one: Ran): string => Object.entries(one.measures).map(([key, value]) => `${key}: ${value}`).join("; ");
const counted = (status: string): number => result.scenarios.filter((one) => one.status === status).length;
const markdown = [
  `# Brain Reliability Benchmark, commit ${commit}`, "",
  `${report.at.slice(0, 10)}, Node ${report.machine.node}, ${report.machine.cpus} processors. No paid model is called; the model is a script and time is simulated.`,
  `${counted("pass")} pass, ${counted("fail")} fail, ${counted("not yet supported")} not yet supported, ${counted("not run")} not run.`, "",
  "| Scenario | Required demonstration | Result | Measured | Seconds |", "|---|---|---|---|---|",
  ...result.scenarios.map((one) => `| ${cell(one.title)} | ${cell(one.required)} | **${one.status}**${one.reason ? `: ${cell(one.reason).slice(0, 300)}` : ""} | ${cell(measures(one))} | ${one.seconds} |`), "",
  "## Outcome measures of the record the scenarios left", "",
  "Worked out as Insights works them out (docs/model.md, \"Outcome measures\"). The work is scripted, so they show that the measures are computed, not how good any model is.", "",
  "| Measure | Value |", "|---|---|",
  ...result.kpis.map((one) => `| ${one.name} | ${said(one)} |`), "",
].join("\n");
writeFileSync(join(folder, `${name}.md`), markdown);
console.log(`\n${markdown}\nWritten to ${values.out}/${name}.json and ${values.out}/${name}.md`);

const chosen = result.scenarios.filter((one) => (wanted.length === 0 || wanted.includes(one.id)) && one.status !== "not run");
const expected = wanted.length > 0 ? wanted.length : result.scenarios.filter((one) => one.reason !== "not asked for").length;
if (run.status !== 0 || chosen.length < expected || chosen.some((one) => one.status === "fail")) process.exit(1);
