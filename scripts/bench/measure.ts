import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createGovernor, type Governor } from "../../apps/governor/src/app";
import { tx } from "../../apps/governor/src/db";
import { settle } from "../../apps/governor/src/tasks/orchestrator";
import { noteProgress } from "../../apps/governor/src/tasks/progress";
import { takeDue } from "../../apps/governor/src/tasks/store";
import { settleAll, tick } from "../../apps/governor/src/tasks/tick";
import { seed, seedLongGoal } from "./seed";

/**
 * Times a Governor on a seeded database (docs/architecture.md section 5): settle after a command, commands and queries, the timer, a claim
 * with many attempts queued, and the processor and memory of an idle Governor with one runner asking for work. Usage:
 *
 *   pnpm exec tsx scripts/bench/measure.ts --dir <empty folder> [--suspended 10000] [--finished 10000] [--queued 1000] [--runs 2000] [--idle 120] [--port 3173]
 *
 * It makes its own Brain in the folder, calls no model and starts no sandbox. The folder is removed first.
 */
const { values } = parseArgs({ options: { dir: { type: "string" }, suspended: { type: "string", default: "10000" }, finished: { type: "string", default: "10000" }, queued: { type: "string", default: "1000" }, runs: { type: "string", default: "2000" }, idle: { type: "string", default: "120" }, port: { type: "string", default: "3173" } } });
if (!values.dir) throw new Error("--dir names the folder to make the Brain in");
const dir = resolve(values.dir);
if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, "brain.db"))) throw new Error(`${dir} holds something else than a Brain: name another folder`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const [suspended, finished, queued, runsOfLong, idleSeconds, port] = [values.suspended, values.finished, values.queued, values.runs, values.idle, values.port].map(Number) as [number, number, number, number, number, number];
const base = `http://127.0.0.1:${port}`;
const repo = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

type Send = (path: string, init?: RequestInit) => Promise<Response>;
const inProcess = (governor: Governor): Send => (path, init = {}) => Promise.resolve(governor.app.fetch(new Request(`${base}${path}`, init)));
const overHttp: Send = (path, init) => fetch(`${base}${path}`, init);

let cookie = "";
async function api<T>(send: Send, kind: "command" | "query", type: string, input: object): Promise<T> {
  const response = await send(`/v1/${kind}`, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type, input, ...(kind === "command" ? { idempotencyKey: randomUUID() } : {}) }) });
  if (!cookie) cookie = response.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
  const answer = (await response.json()) as { output?: T; error?: { message: string } };
  if (answer.error) throw new Error(`${type}: ${answer.error.message}`);
  return answer.output as T;
}

// --- a runner that asks for work and runs nothing ---

const keys = generateKeyPairSync("ed25519");
const state = { capabilities: ["bash", "python3", "curl", "native-tools"], engines: ["fixture", "pi", "claude"], slots: 4, freeSlots: 4, version: "bench" };
interface Runner { post<T>(route: string, body: object): Promise<T> }
async function hello(send: Send, runnerId: string, engines = state.engines): Promise<Runner> {
  let session = "";
  const post = async <T>(route: string, body: object): Promise<T> => {
    const response = await send(`/runner/v1/${route}`, { method: "POST", headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };
  const challenge = await post<{ challengeId: string; nonce: string }>("challenge", { runnerId });
  session = (await post<{ sessionToken: string }>("hello", { ...state, engines, runnerId, challengeId: challenge.challengeId, signature: sign(null, Buffer.from(challenge.nonce), keys.privateKey).toString("base64url") })).sessionToken;
  return { post };
}
async function enrol(send: Send, name: string): Promise<string> {
  const { token } = await api<{ token: string }>(send, "command", "runner.token", { name });
  const response = await send("/runner/v1/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, name, publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString() }) });
  if (!response.ok) throw new Error(`enroll: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { runnerId: string }).runnerId;
}

// --- timing ---

const percentile = (sorted: readonly number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? 0;
function report(name: string, times: number[]): void {
  times.sort((a, b) => a - b);
  console.log(`${name.padEnd(44)} n=${String(times.length).padStart(3)}  p50 ${percentile(times, 0.5).toFixed(1).padStart(8)}  p95 ${percentile(times, 0.95).toFixed(1).padStart(8)}  max ${(times.at(-1) ?? 0).toFixed(1).padStart(8)} ms`);
}
async function time(name: string, n: number, work: (at: number) => unknown): Promise<void> {
  const times: number[] = [];
  for (let at = 0; at < n; at += 1) { const began = performance.now(); await work(at); times.push(performance.now() - began); }
  report(name, times);
}
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// --- set up and seed ---

// No model is called: every address the Governor asks answers at once.
const options = { dataDir: dir, baseUrl: base, fetch: (async () => Response.json({ data: [] })) as typeof fetch };
let governor = await createGovernor(options);
let send = inProcess(governor);
await api(send, "command", "setup.create", { token: readFileSync(join(dir, "setup.token"), "utf8").trim(), name: "Maya", email: "maya@example.com", password: "correct horse battery" });
const { workspaceId } = await api<{ workspaceId: string }>(send, "command", "workspace.create", { name: "Bench", packs: ["base"] });
const { content } = await api<{ content: string }>(send, "query", "file.read", { workspaceId, path: "brain.toml" });
await api(send, "command", "file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content}\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "https://model.example/v1"\nmodel = "bench"\n` }] });
const runnerId = await enrol(send, "bench");
const me = await api<{ user: { id: string } }>(send, "query", "me", {});
const person = me.user.id;
const began = performance.now();
const made = seed(governor.gov, { workspaceId, person, agent: "worker", suspended, finished, approvals: 100 });
const long = runsOfLong > 0 ? seedLongGoal(governor.gov, { workspaceId, person, agent: "worker" }, runsOfLong) : undefined;
takeDue(governor.gov.db);
console.log(`seeded ${suspended} suspended, ${finished} finished, 100 to approve and one goal of ${runsOfLong} runs in ${((performance.now() - began) / 1000).toFixed(1)} s`);
governor.close();

// --- an idle Governor, its own process, with a runner asking for work ---

/** The processor time, in seconds, and the resident memory, in MB, of a process and those it started. */
function used(pid: number): { cpu: number; rss: number } {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const rss = Number(/VmRSS:\s+(\d+)/u.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
  const own = { cpu: (Number(fields[11]) + Number(fields[12])) / 100, rss };
  const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number);
  return children.map(used).reduce((sum, child) => ({ cpu: sum.cpu + child.cpu, rss: sum.rss + child.rss }), own);
}

if (idleSeconds > 0) {
  const started = performance.now();
  const child = spawn(process.execPath, ["--import", "tsx", repo("apps/governor/src/main.ts")], { cwd: repo(""), env: { ...process.env, BRAIN_DATA_DIR: dir, PORT: String(port), BRAIN_BASE_URL: base, LOG_LEVEL: "warn" }, stdio: ["ignore", "inherit", "inherit"] });
  try {
    const readiness: number[] = [];
    let listening = 0;
    let polling = true;
    const probe = (async () => {
      while (polling) {
        const asked = performance.now();
        try {
          await fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(10_000) });
          listening ||= asked - started;
          readiness.push(performance.now() - asked);
        } catch (error) { if (listening) readiness.push(performance.now() - asked); else if ((error as Error).name === "TimeoutError") readiness.push(10_000); }
        await wait(100);
      }
    })();
    while (!listening) await wait(100);
    console.log(`listening after ${(listening / 1000).toFixed(1)} s`);
    const runner = await hello(overHttp, runnerId);
    // The look at start, and the first ticks of the timer, come first; the probe ends with them, so that it is no part of the idle figure.
    await wait(45_000);
    polling = false;
    await probe;
    report("/health/ready while starting and settling", readiness);
    const before = used(child.pid as number);
    const from = performance.now();
    for (let second = 0; second < idleSeconds; second += 2) {
      await runner.post("claim", { freeSlots: 4 });
      if (second % 14 === 0) await runner.post("heartbeat", { ...state, running: [] });
      await wait(2_000);
    }
    const after = used(child.pid as number);
    const seconds = (performance.now() - from) / 1000;
    console.log(`idle Governor over ${seconds.toFixed(0)} s: ${(((after.cpu - before.cpu) / seconds) * 100).toFixed(2)} % of one core, ${after.rss.toFixed(0)} MB resident (with what it started)`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((done) => child.once("exit", done));
  }
}

// --- in this process, with the same data ---

governor = await createGovernor(options);
send = inProcess(governor);
const { gov } = governor;
cookie = "";
const signIn = await send("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email: "maya@example.com", password: "correct horse battery" }) });
cookie = signIn.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
await time("settle of every open goal, at start", 1, () => settleAll(gov));
await time("timer: first tick (looks for every old goal)", 1, () => tick(gov));
await time("timer: later ticks", 10, () => tick(gov));

class Back extends Error {}
const suspendedGoals = made.suspended;
await time("settle of one goal", Math.min(200, suspendedGoals.length), (at) => { try { tx(gov.db, () => { settle(gov, suspendedGoals[at * 7 % suspendedGoals.length] as string); throw new Back(); }); } catch (error) { if (!(error instanceof Back)) throw error; } });

const waiting = gov.db.prepare("SELECT id FROM tasks WHERE workspace_id=? AND state='needs_you' AND agent='worker' AND json_extract(needs_json, '$.kind')='answer' AND root_id IS NOT ? ORDER BY rowid DESC LIMIT 100").all(workspaceId, long ?? null) as Array<{ id: string }>;
await time("command task.answer", Math.min(50, waiting.length), (at) => api(send, "command", "task.answer", { workspaceId, taskId: (waiting[at] as { id: string }).id, answer: "This one." }));
const created: string[] = [];
await time("command task.create", 50, async (at) => { created.push((await api<{ taskId: string }>(send, "command", "task.create", { workspaceId, goal: `A new goal ${at}` })).taskId); });
await time("command task.steer", 50, (at) => api(send, "command", "task.steer", { workspaceId, taskId: created[at], priority: "high" }));
await time("command task.stop", 50, (at) => api(send, "command", "task.stop", { workspaceId, taskId: created[at] }));

const pending = (await api<{ approvals: Array<{ id: string; subjectDigest: string }> }>(send, "query", "approvals.list", { workspaceId, state: "pending", limit: 100 })).approvals;
await time("command approval.decide", Math.min(30, pending.length), (at) => api(send, "command", "approval.decide", { workspaceId, approvalId: pending[at]!.id, subjectDigest: pending[at]!.subjectDigest, decision: "reject" }));
await time("command task.retry", 30, (at) => api(send, "command", "task.retry", { workspaceId, taskId: created[at] }));

const root = suspendedGoals[0] as string;
const queries: ReadonlyArray<readonly [string, object, string?]> = [
  ["me", {}], ["overview", {}], ["overview", { workspaceId }, "overview of a workspace"], ["inbox", {}], ["inbox", { workspaceId, kind: ["answer"], limit: 2 }, "inbox of a kind"], ["queue", {}],
  ["tasks.list", { workspaceId, rootsOnly: true, limit: 50 }], ["tasks.list", { rootsOnly: true, order: "oldest", limit: 200 }, "tasks.list oldest of all"],
  ...(["needs_you", "running", "done", "failed", "waiting"] as const).map((state) => ["tasks.list", { workspaceId, rootsOnly: true, state, limit: 50 }, `tasks.list ${state}`] as const),
  ["tasks.list", { workspaceId, search: "item 77", limit: 50 }, "tasks.list search"],
  ["task.get", { workspaceId, taskId: root }], ["schedules.list", {}], ["approvals.list", { workspaceId }], ["memory.list", { workspaceId }], ["usage.summary", { workspaceId, days: 90 }],
  ["workspace.get", { workspaceId }], ["workspace.files", { workspaceId }], ["file.read", { workspaceId, path: "brain.toml" }], ["packs.list", {}], ["health", { workspaceId }], ["runners.list", {}],
  ["secrets.list", { workspaceId }], ["tokens.list", { workspaceId }], ["members.list", { workspaceId }], ["users.list", {}], ["user.get", {}], ["setup.status", {}], ["insights", { days: 30, timeZone: "UTC" }],
];
for (const [type, input, name] of queries) await time(`query ${name ?? type}`, 20, () => api(send, "query", type, input));
// The same reads once a task changed, so that nothing kept from the one before answers them.
const touched = (): void => { gov.db.prepare("UPDATE tasks SET version=version WHERE id=?").run(root); };
for (const [type, input, name] of [["overview", {}], ["inbox", {}], ["task.get", { workspaceId, taskId: root }], ["health", { workspaceId }]] as ReadonlyArray<readonly [string, object, string?]>) {
  await time(`query ${name ?? type}, after a change`, 20, () => { touched(); return api(send, "query", type, input); });
}
{
  const held = await send("/v1/query", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type: "overview", input: {} }) });
  const tag = held.headers.get("etag") as string;
  await time("query overview, unchanged", 20, async () => { const answer = await send("/v1/query", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie, "if-none-match": tag }, body: JSON.stringify({ type: "overview", input: {} }) }); await answer.arrayBuffer(); });
}
if (long) {
  for (const view of ["summary", "full"] as const) await time(`query task.get of the long goal, ${view}`, 20, () => api(send, "query", "task.get", { workspaceId, taskId: long, view }));
  const answered = await send("/v1/query", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type: "task.get", input: { workspaceId, taskId: long } }) });
  console.log(`the full answer of the long goal is ${((await answered.arrayBuffer()).byteLength / 1024 / 1024).toFixed(1)} MB`);
  const last = gov.db.prepare("SELECT a.id FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.root_id=? ORDER BY a.rowid DESC LIMIT 1").get(long) as { id: string };
  await time("query task.events", 20, () => api(send, "query", "task.events", { workspaceId, taskId: long, attemptId: last.id, limit: 200 }));
  await time("noting what a run of the long goal found", 20, () => { try { tx(gov.db, () => { gov.db.prepare("UPDATE attempts SET payload_json=json_remove(payload_json, '$.progress') WHERE id=?").run(last.id); noteProgress(gov, last.id); throw new Back(); }); } catch (error) { if (!(error instanceof Back)) throw error; } });
  // Last of all that reads it, since it ends the goal: the proof is written from every run of it, and then read.
  await time("command task.stop of the long goal, which writes its proof", 1, () => api(send, "command", "task.stop", { workspaceId, taskId: long }));
  await time("query task.get of the long goal, ended", 20, () => api(send, "query", "task.get", { workspaceId, taskId: long, view: "summary" }));
}
await time("verification of the whole log, in the worker", 3, () => api(send, "query", "audit.verify", {}));
// How long the Governor is held while the worker reads the whole log: what a request waits behind it.
{
  const held: number[] = [];
  let reading = true;
  const reads = api(send, "query", "audit.verify", {}).finally(() => { reading = false; });
  while (reading) { const began = performance.now(); await api(send, "query", "tasks.list", { workspaceId, rootsOnly: true, limit: 50 }); held.push(performance.now() - began); await wait(20); }
  await reads;
  report("query tasks.list while the log is verified", held);
  // And how long another of the worker's reads waits behind a verification of the whole log.
  const verifying = gov.reader.run("verify", { whole: true });
  await wait(200);
  await time("a worker read while the log is verified", 5, () => gov.reader.run("workspaceHeld", { workspaceId }));
  await verifying;
}

if (queued > 0) {
  const lined = seed(gov, { workspaceId, person, agent: "worker", queued });
  takeDue(gov.db);
  // None of these engines is one the worker may use, so a claim of this runner reads the whole queue and takes nothing.
  const other = await hello(send, await enrol(send, "other"), ["codex"]);
  await time(`claim, ${queued} queued, none for this runner`, 30, () => other.post("claim", { freeSlots: 4 }));
  const runner = await hello(send, runnerId);
  await time(`claim, ${queued} queued, the first taken`, 30, () => runner.post("claim", { freeSlots: 4 }));
  await time(`query queue, ${queued} queued`, 10, () => { gov.db.prepare("UPDATE instance SET value=value WHERE key='schema_digest'").run(); return api(send, "query", "queue", {}); });
  await time(`query task.get of a queued goal`, 10, () => { gov.db.prepare("UPDATE instance SET value=value WHERE key='schema_digest'").run(); return api(send, "query", "task.get", { workspaceId, taskId: lined.queued.at(-1) }); });
  await time("query task.get of a goal with nothing queued", 20, () => api(send, "query", "task.get", { workspaceId, taskId: root }));
  // Every entry held back by a limit of the workspace, in goals that each have a limit of their own.
  const limit = async (limits: string): Promise<void> => {
    const now = await api<{ content: string }>(send, "query", "file.read", { workspaceId, path: "brain.toml" });
    await api(send, "command", "file.write", { workspaceId, files: [{ path: "brain.toml", content: `${now.content.replace(/\n\[limits\][^[]*/u, "")}\n[limits]\ngoal_tokens = 1000000\n${limits}\n` }] });
    takeDue(gov.db);
  };
  await limit("running_tasks = 1");
  await time(`claim, ${queued} queued, running_tasks full`, 30, () => runner.post("claim", { freeSlots: 4 }));
  await limit("daily_spend_usd = 0.01");
  await time(`claim, ${queued} queued, daily cap reached`, 30, () => runner.post("claim", { freeSlots: 4 }));
  await limit("daily_spend_usd = 0");
}

// One job run again and again: a goal that gets a result looks among the open goals of its kind, not through its history.
for (const history of [200, 2000]) {
  const runs = seed(gov, { workspaceId, person, agent: "worker", finished: history - (history === 2000 ? 200 : 0), alike: true });
  takeDue(gov.db);
  const newest = runs.finished.at(-1) as string;
  await time(`settle of a goal run ${history} times before`, 30, () => { try { tx(gov.db, () => { settle(gov, newest); throw new Back(); }); } catch (error) { if (!(error instanceof Back)) throw error; } });
}
governor.close();
