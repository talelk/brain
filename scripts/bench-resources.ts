import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createGovernor, type Governor } from "../apps/governor/src/app";
import { tx } from "../apps/governor/src/db";
import { settle } from "../apps/governor/src/tasks/orchestrator";
import { queueOf } from "../apps/governor/src/tasks/queue";
import { takeDue } from "../apps/governor/src/tasks/store";
import type { User } from "../packages/contracts/src/api";
import { connectModel, REPO, signedIn, startBrain, used, wait, type Api, type Brain, type Part } from "./bench/processes";
import { enrol, hello, type Send } from "./bench/runner";
import { seed, seedInto } from "./bench/seed";
import { browser, firstScreens, PROFILES, steadyCpu, type Shown } from "./bench/screens";
import { bundle, RUN_ENV } from "./bundle.mjs";
import { measuredLines, type Measured } from "./resources/measured.mjs";

/**
 * The resource budget's measured part (docs/architecture.md section 11): a Brain of the bundled processes in a folder of its own, with the
 * fixture engine and no Docker. It measures the memory and processor of the idle control plane, empty and with many goals waiting, and
 * empty with a runner of Pi and Claude beside the launcher and with none; that no sandbox is started while nothing runs; how long queries, commands and a settle take; how long a page takes to show its heading on a slow
 * network and processor; and what the village costs. Writes `bench/resources-<commit>.json` and fails over a budget of docs/resources.json.
 *
 * The seeded installation also holds `--decided` goals whose call a person approved, each with a text of `--decided-kb` KB, which the
 * standing approvals Brain offers and what it learned are read from: `workspace.get` and `approval.get` are timed on their first call too,
 * before anything is kept. `--jemalloc <library>` runs every part with that library and the image's MALLOC_CONF (Dockerfile) in place of the
 * C library's settings, as the image does, and writes `bench/resources-<commit>-jemalloc.json`.
 *
 *   pnpm bench:resources [--suspended 10000] [--decided 1000] [--decided-kb 300] [--idle 60] [--tolerance 1.5] [--skip screens] [--jemalloc /usr/lib/x86_64-linux-gnu/libjemalloc.so.2]
 */
const budget = JSON.parse(readFileSync(join(REPO, "docs", "resources.json"), "utf8")) as { installation: Record<string, number>; screens: Record<string, number>; tolerance: { ci: number } };
const { values } = parseArgs({ options: { suspended: { type: "string", default: String(budget.installation["suspended"]) }, decided: { type: "string", default: "1000" }, "decided-kb": { type: "string", default: "300" }, idle: { type: "string", default: "60" }, tolerance: { type: "string" }, skip: { type: "string", default: "" }, jemalloc: { type: "string" } } });
const suspended = Number(values.suspended);
const idleSeconds = Number(values.idle);
// Shared machines of a continuous integration are slower and noisier: each figure of time, memory and processor may pass its budget by this.
const tolerance = Number(values.tolerance ?? (process.env["CI"] ? budget.tolerance.ci : 1));
const commit = ((): string => {
  const head = spawnSync("git", ["-C", REPO, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" });
  const dirty = spawnSync("git", ["-C", REPO, "status", "--porcelain"], { encoding: "utf8" }).stdout?.trim();
  return head.status === 0 ? `${head.stdout.trim()}${dirty ? "-dirty" : ""}` : "unknown";
})();

/** The attempts queued while claims are timed. */
const CLAIM_QUEUE = 1000;
/** Pending calls seeded beside the decided ones, for `approval.get` and a decision. */
const PENDING = 30;

/**
 * What every part runs with for `--jemalloc`: the library, and the image's own MALLOC_CONF read from the Dockerfile, so that the two cannot
 * differ. The C library's MALLOC_ settings are left out, as the image leaves them out.
 */
const allocator = ((): { env: Record<string, string>; drop: readonly string[] } | undefined => {
  if (!values.jemalloc) return undefined;
  const conf = /MALLOC_CONF=(\S+)/u.exec(readFileSync(join(REPO, "Dockerfile"), "utf8"))?.[1];
  if (!existsSync(values.jemalloc) || !conf) throw new Error(`--jemalloc needs a library that exists (${values.jemalloc}) and the Dockerfile's MALLOC_CONF`);
  return { env: { LD_PRELOAD: values.jemalloc, MALLOC_CONF: conf }, drop: Object.keys(RUN_ENV) };
})();
/** Every part runs on the allocator it was meant to: a library that could not be preloaded is only a warning, and would measure the C library's. */
const onAllocator = (running: Brain): void => {
  if (!allocator) return;
  for (const part of PARTS) {
    const one = running.parts[part];
    if (one && !readFileSync(`/proc/${one.pid}/maps`, "utf8").includes("libjemalloc")) throw new Error(`the ${part} does not run on jemalloc:\n${one.output().slice(-2000)}`);
  }
};

const home = mkdtempSync(join(tmpdir(), "brain-resources-"));
/** A `docker` for the launcher that only writes down what it was asked: no container may be started while nothing runs. */
const dockerLog = join(home, "docker.log");
mkdirSync(join(home, "no-programs"), { recursive: true });
writeFileSync(join(home, "no-programs", "docker"), `#!/bin/sh\necho "$@" >> ${dockerLog}\nexit 1\n`);
chmodSync(join(home, "no-programs", "docker"), 0o755);
const sandboxesStarted = (): number => (existsSync(dockerLog) ? readFileSync(dockerLog, "utf8").split("\n").filter((line) => /^(?:run|create|start)\b/u.test(line)).length : 0);

const PARTS: readonly Part[] = ["governor", "store", "launcher", "runner"];
/** The memory of each part that runs and the processor they took together over `seconds`, as a percentage of one core. */
async function idle(brain: Brain, seconds: number): Promise<{ rssMb: Record<string, number>; totalRssMb: number; cpuPercent: number }> {
  const now = (): Array<{ part: Part; cpu: number; rss: number }> => PARTS.filter((part) => brain.parts[part]).map((part) => ({ part, ...used(brain.parts[part]!.pid) }));
  const before = now();
  const from = performance.now();
  await wait(seconds * 1000);
  const after = now();
  const took = (performance.now() - from) / 1000;
  const cpu = after.reduce((sum, one, at) => sum + one.cpu - before[at]!.cpu, 0);
  const rssMb = Object.fromEntries(after.map((one) => [one.part, Math.round(one.rss)]));
  return { rssMb, totalRssMb: Math.round(after.reduce((sum, one) => sum + one.rss, 0)), cpuPercent: Math.round((cpu / took) * 10_000) / 100 };
}
const percentile = (list: number[], p: number): number => { const sorted = [...list].sort((a, b) => a - b); return Math.round((sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0) * 10) / 10; };
async function p95(times: number, work: (at: number) => Promise<unknown>): Promise<number> {
  const took: number[] = [];
  for (let at = 0; at < times; at += 1) { const began = performance.now(); await work(at); took.push(performance.now() - began); }
  return percentile(took, 0.95);
}

/**
 * What claims cost with many attempts queued, in this process on the seeded data: the first claim of an agent that routes by results, which
 * reads them; claims of the queue after it; and the longest the Governor is held while a plan, whose catalogue says every agent's results,
 * is given away.
 */
async function claims(governor: Governor, base: string, cookie: string, token: string, workspaceId: string): Promise<NonNullable<Measured["claims"]>> {
  const { gov } = governor;
  const send: Send = (path, init = {}) => Promise.resolve(governor.app.fetch(new Request(`${base}${path}`, init)));
  const { id: person } = gov.db.prepare('SELECT id FROM "user" ORDER BY rowid LIMIT 1').get() as { id: string };
  const runner = await hello(send, await enrol(send, token, "claims"), undefined, 64);
  seed(gov, { workspaceId, person, agent: "worker", queued: CLAIM_QUEUE });
  takeDue(gov.db);
  const claim = async (): Promise<{ offer: { kind: string } | null }> => runner.post("claim", { freeSlots: 64 });
  const taken = async (): Promise<number> => {
    const began = performance.now();
    const { offer } = await claim();
    const took = performance.now() - began;
    if (!offer) throw new Error(`a claim of the measure took nothing: ${JSON.stringify(queueOf(gov, { id: person, instanceAdmin: true } as User).waiting.slice(0, 3).map((item) => item.wait))}`);
    return took;
  };
  const routedColdMs = Math.round((await taken()) * 10) / 10;
  const queuedP95Ms = percentile(await (async () => { const took: number[] = []; for (let at = 0; at < 30; at += 1) took.push(await taken()); return took; })(), 0.95);
  const asked = await send("/v1/command", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type: "task.create", input: { workspaceId, goal: "Plan the next release." }, idempotencyKey: randomUUID() }) });
  const { output } = (await asked.json()) as { output: { taskId: string } };
  await send("/v1/command", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type: "task.steer", input: { workspaceId, taskId: output.taskId, priority: "high" }, idempotencyKey: randomUUID() }) });
  let planStallMs = 0;
  let last = performance.now();
  const probe = setInterval(() => { const now = performance.now(); planStallMs = Math.max(planStallMs, now - last - 5); last = now; }, 5);
  const planned = await claim();
  await wait(10);
  clearInterval(probe);
  if (planned.offer?.kind !== "plan") throw new Error(`the claim of the measure was given ${planned.offer?.kind ?? "nothing"}, not the plan`);
  return { queuedP95Ms, routedColdMs, planStallMs: Math.round(planStallMs * 10) / 10 };
}

const measured: Measured = {};
let brain: Brain | undefined;
const begin = async (parts: readonly Part[] = PARTS, engines?: string): Promise<{ brain: Brain; api: Api }> => {
  brain = await startBrain(home, { parts, ...(engines ? { engines } : {}), ...(port === undefined ? {} : { port }), ...(storePort === undefined ? {} : { storePort }), ...(allocator ? { env: allocator.env, drop: allocator.drop } : {}) });
  onAllocator(brain);
  return { brain, api: await signedIn(brain) };
};
let port: number | undefined;
let storePort: number | undefined;
try {
  console.log("bundling and building the web app");
  await bundle();
  if (spawnSync("pnpm", ["--filter", "@brain/web", "build"], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] }).status !== 0) throw new Error("the web app did not build");

  // --- an empty installation ---
  let { api } = await begin();
  port = Number(new URL(brain!.url).port);
  storePort = Number(new URL(brain!.storeUrl).port);
  const workspaceId = (await api.query("me", {})).workspaces[0]!.id;
  await connectModel(api, workspaceId);
  console.log("idle, empty: settling, then measuring");
  await wait(30_000);
  measured.empty = await idle(brain!, idleSeconds);
  console.log(measured.empty);

  // --- a runner that loads Pi and Claude itself, as one with no engine sandbox does; nothing has run yet, so it has loaded neither ---
  for (const [name, parts] of [["launcher", PARTS], ["alone", PARTS.filter((part) => part !== "launcher")]] as const) {
    await brain!.stop();
    ({ api } = await begin(parts, "pi,claude"));
    console.log(`idle, with Pi and Claude, ${name === "alone" ? "no launcher" : "beside the launcher"}`);
    await wait(30_000);
    const announced = (await api.query("queue", {})).runners.flatMap((runner) => (runner.online ? runner.engines : []));
    if (!announced.includes("pi") || !announced.includes("claude")) throw new Error(`the runner to be measured offers ${announced.join(", ") || "nothing"}, not Pi and Claude`);
    measured[name === "alone" ? "enginesAlone" : "enginesBesideLauncher"] = await idle(brain!, idleSeconds);
    console.log(measured[name === "alone" ? "enginesAlone" : "enginesBesideLauncher"]);
  }
  await brain!.stop();
  ({ api } = await begin());

  // --- first screens and the village, on a small installation ---
  if (!values.skip.includes("screens")) {
    console.log("first screens");
    let goal = "";
    for (const words of ["Summarise what changed this week", "Write a short note about the release", "Check the certificates"]) goal = (await api.command("task.create", { workspaceId, goal: words })).taskId;
    await wait(8_000);
    const slug = (await api.query("me", {})).workspaces[0]!.slug;
    const screens = [{ name: "home", path: "/" }, { name: "inbox", path: "/inbox" }, { name: "queue", path: "/work/queue" }, { name: "task", path: `/w/${slug}/tasks/${goal}` }, { name: "workspace", path: `/w/${slug}` }, { name: "insights", path: "/insights" }, { name: "live", path: "/live" }, { name: "signin", path: "/", signedOut: true }];
    const chrome = await browser();
    try {
      const shown: Record<string, Shown[]> = { audit: await firstScreens(chrome, brain!.url, api.cookie, screens, PROFILES.audit), slow: await firstScreens(chrome, brain!.url, api.cookie, screens, PROFILES.slow) };
      console.table(shown["audit"]);
      console.table(shown["slow"]);
      measured.screens = { audit: shown["audit"]!, slow: shown["slow"]!, villageCpuPercent: await steadyCpu(chrome, brain!.url, api.cookie, "/live?view=village") };
      console.log("village:", measured.screens.villageCpuPercent, "% of a core at a quarter speed");
    } finally {
      await chrome.close();
    }
  }
  await brain!.stop();

  // --- many goals waiting ---
  console.log(`seeding ${suspended} waiting and ${suspended} finished goals`);
  await seedInto(brain!.data, workspaceId, { suspended, finished: suspended, events: 10, approvals: PENDING, decided: Number(values.decided), decidedKb: Number(values["decided-kb"]) });
  // Counted as seeded: the commands timed below answer some of them.
  const counter = await createGovernor({ dataDir: brain!.data, baseUrl: brain!.url, fetch: (async () => Response.json({ data: [] })) as typeof fetch });
  measured.suspended = (counter.gov.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NOT NULL AND state='needs_you'").get() as { n: number }).n;
  counter.close();
  ({ api } = await begin());
  console.log("idle, seeded: the first pass over the log and the first ticks, then measuring");
  await wait(30_000);
  // The reading thread is alive while a page was opened lately; a few idle seconds end it.
  measured.reading = await idle(brain!, 20);
  await api.query("overview", {});
  await wait(150_000);
  measured.seeded = await idle(brain!, idleSeconds);
  console.log({ reading: measured.reading, seeded: measured.seeded });
  measured.sandboxesStarted = sandboxesStarted();

  // The first calls after a start, and after a decision, work out the offers and what Brain learned from every decided call of 30 days.
  const once = async (run: () => Promise<unknown>): Promise<number> => { const began = performance.now(); await run(); return Math.round((performance.now() - began) * 10) / 10; };
  const pending = (await api.query("inbox", { kind: ["approval"] })).items.flatMap((item) => (item.approval ? [item.approval] : [])).slice(0, 2);
  if (pending.length < 2) throw new Error(`the measure needs two pending calls in the Inbox, and it shows ${pending.length}`);
  const decide = (one: (typeof pending)[number]): Promise<unknown> => api.command("approval.decide", { workspaceId, approvalId: one.id, decision: "approve", subjectDigest: one.subjectDigest });
  measured.firstCallMs = { "workspace.get": await once(() => api.query("workspace.get", { workspaceId, view: "brief" })) };
  await decide(pending[0]!);
  measured.firstCallMs["approval.get after a decision"] = await once(() => api.query("approval.get", { workspaceId, approvalId: pending[1]!.id }));
  await decide(pending[1]!);
  measured.firstCallMs["workspace.get after a decision"] = await once(() => api.query("workspace.get", { workspaceId, view: "brief" }));
  measured.offered = (await api.query("workspace.get", { workspaceId, view: "brief" })).suggested.length;
  console.log({ firstCallMs: measured.firstCallMs, offered: measured.offered });

  const waiting = (await api.query("tasks.list", { workspaceId, rootsOnly: true, state: "needs_you", limit: 100 })).tasks;
  const task = waiting[0]!.id;
  const queries: Array<[string, () => Promise<unknown>]> = [
    ["overview", () => api.query("overview", {})], ["inbox", () => api.query("inbox", {})], ["queue", () => api.query("queue", {})], ["tasks.list", () => api.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 })],
    ["tasks.list needs_you", () => api.query("tasks.list", { workspaceId, rootsOnly: true, state: "needs_you", limit: 50 })], ["task.get", () => api.query("task.get", { workspaceId, taskId: task })],
    // The questions put to the oldest goal of a busy workspace (a conversation's thread): by the goal they name, so the history after it is not read.
    ["tasks.list about", () => api.query("tasks.list", { workspaceId, about: waiting.at(-1)!.id, order: "newest", limit: 31 })],
    ["workspace.get", () => api.query("workspace.get", { workspaceId, view: "brief" })], ["health", () => api.query("health", { workspaceId })], ["insights", () => api.query("insights", { days: 30, timeZone: "UTC" })],
  ];
  measured.queryP95Ms = {};
  for (const [name, run] of queries) { await run(); measured.queryP95Ms[name] = await p95(30, run); }
  // Sub-tasks that wait for an answer (a goal whose call was approved above runs again instead).
  const sub = async (goal: string): Promise<string[]> => (await api.query("task.get", { workspaceId, taskId: goal, view: "summary" })).subtasks.filter((one) => one.state === "needs_you" && one.needs?.kind === "answer").map((one) => one.id);
  const asked = (await Promise.all(waiting.slice(0, 40).map((one) => sub(one.id)))).flat().slice(0, 30);
  const made: string[] = [];
  measured.commandP95Ms = {
    "task.answer": await p95(asked.length, (at) => api.command("task.answer", { workspaceId, taskId: asked[at]!, answer: "This one." })),
    "task.create": await p95(30, async (at) => { made.push((await api.command("task.create", { workspaceId, goal: `A new goal ${at}` })).taskId); }),
    "task.steer": await p95(30, (at) => api.command("task.steer", { workspaceId, taskId: made[at]!, priority: "high" })),
    "task.stop": await p95(30, (at) => api.command("task.stop", { workspaceId, taskId: made[at]! })),
  };
  console.log({ queries: measured.queryP95Ms, commands: measured.commandP95Ms });

  // What the claims below need of the running Brain: a runner's token, and an agent that chooses between two models by results.
  const { token } = await api.command("runner.token", { name: "claims" });
  const { content } = await api.query("file.read", { workspaceId, path: "brain.toml" });
  await api.command("file.write", { workspaceId, files: [
    // No cap of money: a claim is to be timed on what it reads, not refused once a few have reserved the day's.
    { path: "brain.toml", content: `${content.replace(/^daily_spend_usd\s*=.*$/mu, "daily_spend_usd = 0")}\n[[model]]\nname = "cheap"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "cheap"\n` },
    { path: "agents/worker/agent.toml", content: 'description = "Does the work."\nengine = ["fixture"]\n[routing]\nmodels = ["cheap", "main"]\n' },
    { path: "agents/worker/prompt.md", content: "You do the work.\n" },
  ] });
  await brain!.stop();

  // --- a settle of one goal, in this process, on the same data ---
  const governor = await createGovernor({ dataDir: brain!.data, baseUrl: brain!.url, fetch: (async () => Response.json({ data: [] })) as typeof fetch });
  try {
    const goals = (governor.gov.db.prepare("SELECT DISTINCT root_id AS id FROM tasks WHERE state='needs_you' LIMIT 200").all() as Array<{ id: string }>).map((row) => row.id);
    class Back extends Error {}
    measured.settleP95Ms = await p95(goals.length, async (at) => { try { tx(governor.gov.db, () => { settle(governor.gov, goals[at]!); throw new Back(); }); } catch (error) { if (!(error instanceof Back)) throw error; } });
    console.log("claims");
    measured.claims = await claims(governor, brain!.url, api.cookie, token, workspaceId);
    console.log(measured.claims);
  } finally {
    governor.close();
  }

  const out = join(REPO, "bench", `resources-${commit}${allocator ? "-jemalloc" : ""}.json`);
  const lines = measuredLines(measured, budget, tolerance);
  mkdirSync(join(REPO, "bench"), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ commit, at: new Date().toISOString(), machine: { cores: cpus().length, memoryGb: Math.round(totalmem() / 1_073_741_824), node: process.version }, ...(allocator ? { allocator: allocator.env } : {}), tolerance, measured, lines }, null, 2)}\n`);
  for (const line of lines) console.log(`${line.ok ? "ok  " : "OVER"} ${line.text}`);
  console.log(`written to ${out}`);
  if (lines.some((line) => !line.ok)) { console.error("A resource budget is passed (docs/resources.json)."); process.exitCode = 1; }
} finally {
  await brain?.stop();
  rmSync(home, { recursive: true, force: true });
}
