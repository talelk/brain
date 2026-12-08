import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createGovernor } from "../../apps/governor/src/app";
import { takeDue } from "../../apps/governor/src/tasks/store";
import { bundle } from "../bundle.mjs";
import { type Api, EMAIL, PASSWORD, REPO, signedIn, startBrain, until, used, wait } from "./processes";
import { seed } from "./seed";

/**
 * The resident memory of a Governor that holds a real installation's data, over time (docs/architecture.md section 11). It makes a Brain in
 * `--dir` with eleven workspaces, 260 goals, a scheduled Play in each and tens of thousands of audit events, starts the Governor from its
 * bundle as an installation starts it (and a runner on the fixture engine, which does the scheduled work), then reads what the screens read
 * again and again for `--minutes`, noting every minute the anonymous and file-backed resident sizes and, from the Governor's own report
 * (`--report-signal`), its heap per thread. Usage:
 *
 *   pnpm exec tsx scripts/bench/resident.ts --dir <folder> [--minutes 30] [--events 20000] [--port 3231] [--from <seeded folder to copy first>] [--env NAME=value] [--use] [--askFor 20]
 *
 * `--use` adds what a page of the newer features asks: a question about a goal with a document attached every so often (the Play ask, run on the
 * fixture engine), the questions of a goal, the transcript of an attempt read from its end and earlier (`task.events` with `before`) and from
 * its start, the goal's page with its documents, and a long answer that is being written (the `talk` Play) with its draft read.
 * The last workspace is a platform workspace, so that listing the packs reads its folder.
 * `--askFor` stops the questions after that many minutes while the reads go on, which tells a rise that follows the data from one that does not
 * (0 on a copy of a finished run's data, `--from`, is that data read with nothing added). The Governor's report is written at minute 10 and at the end.
 * It calls no model and starts no sandbox. The folder is removed first.
 */
const { values } = parseArgs({ options: { dir: { type: "string" }, minutes: { type: "string", default: "30" }, events: { type: "string", default: "20000" }, port: { type: "string", default: "3231" }, goals: { type: "string", default: "260" }, seedOnly: { type: "boolean", default: false }, noWorker: { type: "boolean", default: false }, rest: { type: "string", default: "0" }, snapshot: { type: "boolean", default: false }, from: { type: "string" }, env: { type: "string", multiple: true }, keep: { type: "boolean", default: false }, use: { type: "boolean", default: false }, askFor: { type: "string" } } });
if (!values.dir) throw new Error("--dir names the folder to make the Brain in");
const home = resolve(values.dir);
const [minutes, eventsWanted, port, goals] = [values.minutes, values.events, values.port, values.goals].map(Number) as [number, number, number, number];
const data = join(home, "data");
const base = `http://127.0.0.1:${port}`;

const PACKS = [["base"], ["base", "software-factory"], ["base", "sre"], ["base", "security"], ["base", "data-engineering"], ["base", "customer-operations"], ["base", "frontend-qa"], ["base", "presales"], ["base", "modernization"], ["base", "ai-factory"], ["base", "platform"]];

// An engine that writes its words as it goes, for a minute and a half: what a running attempt's draft holds.
const TALK = `title = "Talk"\ndescription = "A long answer, written as it goes."\n\n[[step]]\nid = "say"\nagent = "worker"\ngoal = "FIXTURE @work stream 400 ${"A word of a long answer. ".repeat(40).trim()}"\n`;

async function seedHome(): Promise<void> {
  if (existsSync(home) && readdirSync(home).length > 0 && !existsSync(join(data, "brain.db"))) throw new Error(`${home} holds something else than a Brain: name another folder`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  let cookie = "";
  const governor = await createGovernor({ dataDir: data, baseUrl: base, packsDir: resolve("packs"), fetch: (async () => Response.json({ data: [] })) as typeof fetch });
  const send = (path: string, init: RequestInit = {}): Promise<Response> => Promise.resolve(governor.app.fetch(new Request(`${base}${path}`, init)));
  const call = async <T>(kind: "command" | "query", type: string, input: object): Promise<T> => {
    const response = await send("/v1/" + kind, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ type, input, ...(kind === "command" ? { idempotencyKey: randomUUID() } : {}) }) });
    if (!cookie) cookie = response.headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
    const answer = (await response.json()) as { output?: T; error?: { message: string } };
    if (answer.error) throw new Error(`${type}: ${answer.error.message}`);
    return answer.output as T;
  };
  try {
    await call("command", "setup.create", { token: readFileSync(join(data, "setup.token"), "utf8").trim(), name: "Maya", email: EMAIL, password: PASSWORD });
    const me = await call<{ user: { id: string } }>("query", "me", {});
    const ids: string[] = [];
    for (const [at, packs] of PACKS.entries()) {
      const made = await call<{ workspaceId: string }>("command", "workspace.create", { name: `Team ${at + 1}`, packs, ...(packs.includes("platform") ? { platform: "admin" } : {}), model: { name: "main", provider: "openai-compatible", url: "https://model.example/v1", model: "bench" } });
      ids.push(made.workspaceId);
      // A Play that is due every ten minutes, in the way a real workspace has scheduled work every half hour.
      await call("command", "file.write", { workspaceId: made.workspaceId, files: [{ path: "plays/pulse.toml", content: 'title = "Pulse"\ndescription = "A scheduled look."\n\n[trigger]\nschedule = "*/10 * * * *"\n\n[[step]]\nid = "look"\nagent = "worker"\ngoal = "Look at the state of things and say what you see."\n' }, { path: "plays/talk.toml", content: TALK }, { path: "memory/notes.md", content: `---\ntype: Note\n---\n\n# Notes of team ${at + 1}\n\n${"A line of what the team knows. ".repeat(60)}\n` }] });
    }
    // Goals ran over days while the files kept changing: every goal is made on the snapshot of its moment, so that the tasks span as many
    // snapshots as the files changed in all.
    for (let at = 0; at < goals; at += 1) {
      const workspaceId = ids[at % ids.length] as string;
      await call("command", "file.write", { workspaceId, files: [{ path: `memory/notes.md`, content: `---\ntype: Note\n---\n\n# Notes ${at}\n\n${"A line of what the team knows. ".repeat(40 + (at % 7))}\n` }] });
      const kind = at % 10 < 2 ? "suspended" : at % 10 === 2 ? "approvals" : "finished";
      seed(governor.gov, { workspaceId, person: me.user.id, agent: "worker", [kind]: 1, events: 12 + (at % 3) * 4 });
    }
    writeFileSync(join(home, "workspaces.json"), JSON.stringify(ids));
    takeDue(governor.gov.db);
    // Real use leaves more events than goals do: edits of files, in many small commits.
    for (let n = 0; ; n += 1) {
      const count = (governor.gov.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
      if (count >= eventsWanted) { console.log(`seeded ${ids.length} workspaces, ${goals} goals, ${count} events`); break; }
      await call("command", "file.write", { workspaceId: ids[n % ids.length], files: [{ path: `memory/log-${n % 40}.md`, content: `---\ntype: Note\n---\n\nEntry ${n}\n` }] });
    }
  } finally {
    governor.close();
  }
}

/** Every file of the web app, as a browser that has the app open asks for them, once in each encoding. */
async function pages(): Promise<void> {
  const html = await (await fetch(`${base}/`, { headers: { "accept-encoding": "br" } })).text();
  const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/gu)].map((one) => one[1] as string);
  const dist = join(REPO, "apps/web/dist");
  const found: string[] = [...assets];
  const walk = (dir: string): void => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else if (!/\.(br|gz)$/u.test(entry.name)) found.push(`/${path.slice(dist.length + 1)}`); } };
  walk(dist);
  for (const path of new Set(found)) for (const encoding of ["br", "gzip", "identity"]) await (await fetch(`${base}${path}`, { headers: { "accept-encoding": encoding } })).arrayBuffer();
}

/** What a person's browser asks as they go from screen to screen: one screen for each round, its few reads together. */
async function reads(api: Api, workspaceIds: readonly string[], round: number, worker: boolean): Promise<void> {
  const workspaceId = workspaceIds[round % workspaceIds.length] as string;
  const screen = round % 8;
  if (screen === 0) await Promise.all([api.query("me", {}), api.query("overview", {}), api.query("inbox", {}), api.query("overview", { workspaceId })]);
  else if (screen === 1) await Promise.all([api.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 }), api.query("queue", {}), api.query("schedules.list", {})]);
  else if (screen === 2) {
    const tasks = await api.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 });
    const first = tasks.tasks[round % Math.max(1, tasks.tasks.length)]?.id;
    if (first) await Promise.all([api.query("task.get", { workspaceId, taskId: first }), api.query("approvals.list", { workspaceId })]);
  } else if (screen === 3) await Promise.all([api.query("workspace.files", { workspaceId, folder: "", limit: 50 }), api.query("memory.list", { workspaceId, limit: 40 }), api.query("workspace.get", { workspaceId, view: "brief" })]);
  else if (screen === 4) await Promise.all(worker ? [api.query("health", { workspaceId }), api.query("runners.list", {})] : [api.query("runners.list", {})]);
  else if (screen === 5) await Promise.all(worker ? [api.query("insights", { days: 30, timeZone: "UTC" })] : [api.query("usage.summary", { workspaceId, days: 30 })]);
  else if (screen === 6) await Promise.all([api.query("packs.list", {}), api.query("usage.summary", { workspaceId, days: 30 })]);
  else await api.query("tasks.list", { rootsOnly: true, order: "oldest", limit: 200 });
}

const one_pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
let asked = 0;
const askUntil = values.askFor === undefined ? Number.POSITIVE_INFINITY : Date.now() + Number(values.askFor) * 60_000;
const done = { about: 0, events: 0, before: 0, refused: 0, talked: 0, drafts: 0, draftMost: 0, packs: 0 };
let talking: { workspaceId: string; taskId: string } | undefined;
/** What the Conversation and the transcript ask for: a question with documents, the questions of a goal, an attempt's events from the end and before. */
async function uses(api: Api, workspaceIds: readonly string[], round: number): Promise<void> {
  const workspaceId = workspaceIds[round % workspaceIds.length] as string;
  const tasks = await api.query("tasks.list", { workspaceId, rootsOnly: true, limit: 50 });
  const goal = tasks.tasks[round % Math.max(1, tasks.tasks.length)];
  if (!goal) return;
  if (round % 12 === 0 && asked < 120 && Date.now() < askUntil) {
    asked += 1;
    // A few hundred KB of text each, as the documents people attach are, so that the folder grows by tens of MB over a run.
    const text = `Question ${asked} about this goal. ${randomBytes(150_000).toString("hex")}`;
    await api.command("task.create", { workspaceId, play: "ask", inputs: { about: goal.id, question: `What did goal ${asked} come to?` }, documents: [{ name: `note-${asked}.md`, content: Buffer.from(text).toString("base64") }, { name: `pic-${asked}.png`, content: one_pixel }] } as never).catch(() => undefined);
  }
  // A goal that is being written all the time, and the page that watches it.
  if (round % 50 === 0 && Date.now() < askUntil) {
    const started = await api.command("task.create", { workspaceId, play: "talk", inputs: {} } as never).catch(() => undefined) as { taskId?: string } | undefined;
    if (started?.taskId) { done.talked += 1; talking = { workspaceId, taskId: started.taskId }; }
  }
  if (talking) {
    const step = (await api.query("tasks.list", { workspaceId: talking.workspaceId, parentId: talking.taskId, limit: 1 })).tasks[0]?.id;
    const attempt = step ? (await api.query("task.get", { workspaceId: talking.workspaceId, taskId: step })).attempts[0]?.id : undefined;
    if (step && attempt) {
      const draft = (await api.query("task.events", { workspaceId: talking.workspaceId, taskId: step, attemptId: attempt, after: 0, limit: 50 })).draft;
      if (draft) { done.drafts += 1; done.draftMost = Math.max(done.draftMost, draft.text.length); }
    }
  }
  await api.query("tasks.list", { workspaceId, about: goal.id, limit: 50 }).then(() => { done.about += 1; }, () => { done.refused += 1; });
  await api.query("task.get", { workspaceId, taskId: goal.id });
  // A goal's runs are those of its sub-tasks.
  const step = (await api.query("tasks.list", { workspaceId, parentId: goal.id, limit: 10 })).tasks[0]?.id ?? goal.id;
  const attempt = (await api.query("task.get", { workspaceId, taskId: step })).attempts[0]?.id;
  if (!attempt) return;
  const end = await api.query("task.events", { workspaceId, taskId: step, attemptId: attempt, after: 0, limit: 200 });
  const last = end.events.at(-1)?.seq;
  if (!last) return;
  done.events += 1;
  await api.query("task.events", { workspaceId, taskId: step, attemptId: attempt, before: last, limit: 50 }).then(() => { done.before += 1; }, () => { done.refused += 1; });
}

function memoryOf(pid: number): { anon: number; file: number; rss: number } {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const of = (key: string): number => Number(new RegExp(`${key}:\\s+(\\d+)`, "u").exec(status)?.[1] ?? 0) / 1024;
  return { anon: of("RssAnon"), file: of("RssFile"), rss: of("VmRSS") };
}

/** Where the anonymous memory is: the largest mappings by resident size, and what the small ones add up to (Linux). */
function mappingsOf(pid: number): string {
  const text = readFileSync(`/proc/${pid}/smaps`, "utf8").split("\n");
  const maps: Array<{ name: string; size: number; rss: number; anon: number }> = [];
  for (const line of text) {
    if (/^[0-9a-f]+-[0-9a-f]+ /u.test(line)) { const parts = line.split(/\s+/u); maps.push({ name: parts[5] ?? "[anon]", size: 0, rss: 0, anon: 0 }); }
    else if (maps.length > 0) {
      const last = maps[maps.length - 1] as { size: number; rss: number; anon: number };
      const value = Number(/:\s+(\d+) kB/u.exec(line)?.[1] ?? 0);
      if (line.startsWith("Size:")) last.size = value; else if (line.startsWith("Rss:")) last.rss = value; else if (line.startsWith("Anonymous:")) last.anon = value;
    }
  }
  const anonymous = maps.filter((one) => one.anon > 0);
  const big = anonymous.filter((one) => one.anon >= 4096).sort((a, b) => b.anon - a.anon).slice(0, 8).map((one) => `${one.name} ${(one.anon / 1024).toFixed(0)}/${(one.size / 1024).toFixed(0)} MB`);
  const small = anonymous.filter((one) => one.anon < 4096);
  return `${anonymous.length} mappings, ${(anonymous.reduce((sum, one) => sum + one.anon, 0) / 1024).toFixed(0)} MB; large: ${big.join("; ")}; ${small.length} smaller ones ${(small.reduce((sum, one) => sum + one.anon, 0) / 1024).toFixed(0)} MB`;
}

if (values.from) { rmSync(home, { recursive: true, force: true }); cpSync(resolve(values.from), home, { recursive: true }); }
if (!(values.keep || values.from) || !existsSync(join(data, "brain.db"))) await seedHome();
if (values.seedOnly) process.exit(0);

const reportDir = join(home, "reports");
mkdirSync(reportDir, { recursive: true });
await bundle(["governor", "runner"]);
const brain = await startBrain(home, { parts: ["governor", "runner"], port, env: { ...Object.fromEntries((values.env ?? []).map((one) => [one.slice(0, one.indexOf("=")), one.slice(one.indexOf("=") + 1)])), NODE_OPTIONS: `${values.snapshot ? `--heapsnapshot-signal=SIGUSR1 --diagnostic-dir=${reportDir} ` : ""}--report-on-signal --report-signal=SIGUSR2 --report-directory=${reportDir} --report-compact` }, slots: 2 });
try {
  const api = await signedIn(brain);
  const ids = JSON.parse(readFileSync(join(home, "workspaces.json"), "utf8")) as string[];
  // A page that stays open holds the stream.
  const stream = new AbortController();
  void fetch(`${base}/v1/events`, { headers: { cookie: api.cookie }, signal: stream.signal }).then(async (response) => { const reader = response.body?.getReader(); while (reader && !(await reader.read()).done); }).catch(() => undefined);
  const pid = brain.parts.governor?.pid as number;
  const rows: string[] = [];
  const note = async (label: string): Promise<void> => {
    const { anon, file, rss } = memoryOf(pid);
    const threads = readdirSync(`/proc/${pid}/task`).length;
    const line = `${label.padEnd(8)} resident ${rss.toFixed(0)} MB (anonymous ${anon.toFixed(0)}, file ${file.toFixed(0)}), ${threads} threads`;
    rows.push(line);
    console.log(line);
  };
  await wait(5_000);
  await note("start");
  await pages();
  const end = Date.now() + minutes * 60_000;
  let round = 0;
  let next = Date.now() + 60_000;
  let minute = 0;
  while (Date.now() < end) {
    await reads(api, ids, round, !values.noWorker);
    if (values.use) await uses(api, ids, round);
    round += 1;
    if (round % 150 === 0 && !values.noWorker) await api.query("audit.verify", {});
    if (Date.now() >= next) {
      minute += 1; next += 60_000; await note(`${minute} min`);
      if (minute === 10) process.kill(pid, "SIGUSR2");
    }
    await wait(2_000);
  }
  if (values.use) console.log(`asked ${asked}, lists about a goal ${done.about}, transcripts read ${done.events}, earlier pages ${done.before}, refused ${done.refused}, long answers ${done.talked}, drafts read ${done.drafts} of up to ${done.draftMost} characters`);
  console.log(`mappings under load: ${mappingsOf(pid)}`);
  for (let at = 1; at <= Number(values.rest); at += 1) { await wait(60_000); await note(`rest ${at}`); }
  if (values.snapshot) { process.kill(pid, "SIGUSR1"); await wait(15_000); }
  process.kill(pid, "SIGUSR2");
  await wait(3_000);
  console.log(`end: ${used(pid).rss.toFixed(0)} MB with its children; reports in ${reportDir}`);
  stream.abort();
  await until("the stream ending", () => true);
} finally {
  await brain.stop();
}
