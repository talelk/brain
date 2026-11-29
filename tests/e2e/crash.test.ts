import { serve } from "@hono/node-server";
import type { Task } from "@brain/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { onChanged } from "../../apps/governor/src/events";
import { deliveriesSettled, deliverNotifications } from "../../apps/governor/src/integrations/outbox";
import { casPath, readArtifact } from "../../apps/governor/src/trust/artifacts";
import { manifestOf } from "../../apps/governor/src/workspace/store";
import { startStore, type Store } from "../../apps/store/src/store";
import { startGitServer, type GitServer } from "../core/git-server";
import { createHarness, type Harness } from "../core/harness";
import { getTask, makeWorkspace, step, testClock } from "../core/work";
import { bareRepository, tempDir } from "../runner/git-repo";

/**
 * Crash injection (docs/architecture.md section 11): the real Governor, git store and runner, the runner a process of its own that is
 * killed, the Governor stopped and started again, and no fault switch in the product. A tool script marks each time it runs and may kill
 * the runner that started it; the test learns what happened from messages, exits, requests and the record, never from a pause.
 * One case is one `test()`.
 */
const origin = bareRepository({ "README.md": "# Shop\n" });
/** Only ever moved forward, from now: the runner reads its lease against its own clock. */
const clock = testClock(Date.now());
const marks = tempDir("marks");
const runs = (name: string): string[] => { try { return readFileSync(join(marks, name), "utf8").trim().split("\n"); } catch { return []; } };

let harness: Harness;
let git: GitServer;
let store: Store & { readonly port: number };
let governorServer: ReturnType<typeof serve>;
let gates: Server;
let workspaceId: string;
let runnerState: string;
/** While set, the Governor cannot be reached; each refused request is told to whoever listens. */
let unreachable: { refused(): void } | undefined;
/** While set, nothing the Governor sends gets out. */
let receiverDown = false;
const received: Array<{ url: string; body: string }> = [];
/** The gates scripts wait at, by name: who is told when one arrives, and how it is let through. */
const arrivals = new Map<string, (response: ServerResponse) => void>();
const atGate = (name: string): Promise<() => void> => new Promise((arrived) => arrivals.set(name, (response) => arrived(() => response.end("go"))));

// --- the runner, a process ---

interface RunnerProcess {
  /** Claims and runs one attempt: `died` when the process ended in the middle of it. */
  run(): Promise<{ died: true } | { died: false; worked: boolean }>;
  kill(): void;
}
const processes = new Set<ChildProcess>();
async function startRunner(options: { waitMs?: number; stateDir?: string } = {}): Promise<RunnerProcess> {
  const stateDir = options.stateDir ?? runnerState;
  const cfg = {
    governorUrl: `http://127.0.0.1:${(governorServer.address() as AddressInfo).port}`, stateDir, name: "crash runner", enrollToken: (await harness.admin.command("runner.token", {})).token, capabilities: ["bash"], engines: ["fixture"], slots: 1,
    attemptTimeoutMs: 60_000, sandbox: { cpuMillicores: 1000, memoryMb: 1024 }, approval: { pollMs: 20, waitMs: options.waitMs ?? 100 },
  };
  const child = spawn(process.execPath, ["--import", "tsx", "tests/e2e/runner-process.ts"], { env: { ...process.env, BRAIN_TEST_RUNNER: JSON.stringify(cfg) }, stdio: ["ignore", "inherit", "inherit", "ipc"], detached: true });
  processes.add(child);
  const next = (): Promise<{ ready?: boolean; worked?: boolean; failed?: string } | undefined> => new Promise((done) => {
    const message = (value: object): void => { child.off("exit", exit); done(value); };
    const exit = (): void => { child.off("message", message); done(undefined); };
    child.once("message", message).once("exit", exit);
  });
  if (!(await next())?.ready) throw new Error("the runner process did not start");
  return {
    async run() {
      const answer = next();
      child.send("run");
      const result = await answer;
      if (result?.failed) throw new Error(`the runner failed: ${result.failed}`);
      return result ? { died: false, worked: result.worked === true } : { died: true };
    },
    kill: () => void child.kill("SIGKILL"),
  };
}

// --- what a case does and reads ---

const db = () => harness.governor.gov.db;
/** What crashes cost, per case: the runs that were cut, the attempts they belonged to, and the model tokens those runs had spent, which are spent again. */
const cost = new Map<string, { interrupted: number; attempts: Set<string>; repeatedTokens: number }>();
const marked = new Map<string, number>();
/** The runner is gone: its lease runs out, the Governor takes the attempt back, and the wait before the next try passes. */
function takeBack(name: string): void {
  const entry = cost.get(name) ?? { interrupted: 0, attempts: new Set<string>(), repeatedTokens: 0 };
  cost.set(name, entry);
  for (const { id } of db().prepare("SELECT id FROM attempts WHERE state='running'").all() as Array<{ id: string }>) {
    const spent = db().prepare("SELECT COALESCE(MAX(json_extract(body_json, '$.inputTokens') + json_extract(body_json, '$.outputTokens')), 0) AS tokens, MAX(seq) AS seq FROM attempt_events WHERE attempt_id=? AND kind='usage' AND seq > ?").get(id, marked.get(id) ?? 0) as { tokens: number; seq: number | null };
    marked.set(id, spent.seq ?? marked.get(id) ?? 0);
    entry.interrupted += 1;
    entry.attempts.add(id);
    entry.repeatedTokens += spent.tokens;
  }
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(2 * 3600_000);
}
/** One line per case that cut a run: how many were cut, how many of their attempts still came to an end of their own, and the tokens spent again. */
const report = (): string => ["case: runs interrupted / attempts recovered / model tokens spent again", ...[...cost].map(([name, entry]) => {
  const recovered = [...entry.attempts].filter((id) => db().prepare("SELECT 1 FROM attempts WHERE id=? AND state IN ('succeeded','held')").get(id)).length;
  return `${name}: ${entry.interrupted} / ${recovered} of ${entry.attempts.size} / ${entry.repeatedTokens}`;
})].join("\n");
/** Runs attempts, each life of the runner after the one that died, until the queue gives nothing; how many lives ended in a crash. */
async function toRest(name: string, options: { waitMs?: number } = {}): Promise<number> {
  let crashes = 0;
  let runner = await startRunner(options);
  for (;;) {
    const result = await runner.run();
    if (result.died) {
      crashes += 1;
      takeBack(name);
      runner = await startRunner(options);
    } else if (!result.worked) break;
  }
  runner.kill();
  return crashes;
}
/** Resolves once the record says so; it is looked at after every change the Governor tells of. */
function until<T>(read: () => T | undefined, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const look = (): void => {
      const found = read();
      if (found === undefined) return;
      stop();
      clearTimeout(limit);
      resolve(found);
    };
    const stop = onChanged(db(), look);
    const limit = setTimeout(() => { stop(); reject(new Error(`never happened: ${what}`)); }, 30_000);
    look();
  });
}
const start = async (play: string): Promise<string> => (await harness.admin.command("task.create", { workspaceId, play })).taskId;
const record = (taskId: string): Promise<Task> => getTask(harness.admin, workspaceId, taskId);
const pendingApproval = (): Promise<{ id: string; subjectDigest: string }> =>
  until(() => db().prepare("SELECT id, subject_digest AS subjectDigest FROM approvals WHERE state='pending' LIMIT 1").get() as { id: string; subjectDigest: string } | undefined, "an approval is asked for");
const decide = (approval: { id: string; subjectDigest: string }, decision: "approve" | "reject") => harness.admin.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest as `sha256:${string}`, reason: "" });
const eventNumbers = (attemptId: string): number[] => (db().prepare("SELECT seq FROM attempt_events WHERE attempt_id=? ORDER BY seq").all(attemptId) as Array<{ seq: number }>).map((row) => row.seq);
const counting = (length: number): number[] => Array.from({ length }, (_unused, index) => index + 1);

const play = (id: string, agent: string, ...lines: string[]): string => `title = "${id}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = """The case ${id}.\n${lines.map((line) => `FIXTURE @work ${line}`).join("\n")}"""\n`;
/**
 * A script that marks that it ran and, the first `kills` times, kills its runner: only once the Governor holds the report of this call
 * (and so every report before it), so that what is on record does not depend on which was faster.
 */
const crashes = (gate: string, tool: string, kills: number): string => `#!/bin/bash\ncat > /dev/null\nfile=${join(marks, tool)}\necho ran >> $file\nn=$(wc -l < $file)\nif [ "$n" -le ${kills} ]; then curl -s --max-time 40 ${gate}/recorded/${tool}/$n > /dev/null; kill -9 $PPID; fi\necho '{"ran": true}'\n`;

beforeAll(async () => {
  git = await startGitServer(dirname(origin.repo));
  store = await startStore({ root: tempDir("crash-store"), publicKeyPem: () => readFileSync(join(harness.dataDir, "store.pub"), "utf8") }, 0, "127.0.0.1");
  harness = await createHarness({
    clock, storeUrl: `http://127.0.0.1:${store.port}`,
    fetch: (input, init) => {
      const url = String(input);
      if (!url.includes(".example.test")) return fetch(input, init);
      if (receiverDown) return Promise.reject(new TypeError("fetch failed"));
      received.push({ url, body: String(init?.body) });
      return Promise.resolve(new Response(""));
    },
  });
  // One address for the Governor's whole life, whichever process of it answers.
  governorServer = serve({
    fetch: (request) => {
      if (!unreachable) return harness.governor.app.fetch(request);
      unreachable.refused();
      return new Response("", { status: 503 });
    },
    port: 0, hostname: "127.0.0.1",
  });
  await new Promise((done) => governorServer.once("listening", done));
  gates = createServer((request, response) => {
    const [what = "", tool = "", times = ""] = (request.url ?? "").slice(1).split("/");
    if (what !== "recorded") return arrivals.get(what)?.(response);
    const reported = (): true | undefined => ((db().prepare("SELECT COUNT(*) AS n FROM attempt_events WHERE kind='tool.call' AND json_extract(body_json, '$.tool')=?").get(tool) as { n: number }).n >= Number(times) ? true : undefined);
    void until(reported, `the report of call ${times} of ${tool}`).then(() => response.end("recorded"));
  });
  await new Promise<void>((done) => gates.listen(0, "127.0.0.1", done));
  const gate = `http://127.0.0.1:${(gates.address() as AddressInfo).port}`;

  const tool = (effect: string, input?: string): string => `description = "A tool of the crash cases."\neffect = "${effect}"\nneeds = ["bash"]\n${input ? `[inputs.${input}]\ntype = "string"\nrequired = true\n` : ""}`;
  const tools = {
    "crash.five": tool("read"), "crash.once": tool("read"), "crash.after": tool("read"), "state.look": tool("read"), "gate.wait": tool("read"),
    "deploy.restart": tool("privileged", "container"), "deploy.ping": tool("write", "target"),
  };
  ({ workspaceId } = await makeWorkspace(harness, "Crash", {
    brain: `[[project]]\nname = "shop"\nrepo = "${git.origin}/origin.git"\nbranch = "main"\naccess = "write"\ncredential = "secret:github"\n[teams]\nwebhook = "secret:teams"\n[webhook]\nurl = "https://ci.example.test/brain"\nsecret = "secret:signing"\n[approvals."deploy.ping"]\ntargets = ["ping"]\nper_day = 100\nuntil = "2099-01-01"\n`,
    agents: { dev: { tools: [...Object.keys(tools), "task.note"] }, author: { native: "all", tools: ["state.look", "deploy.ping", "crash.after"] }, plain: {} },
    tools,
    plays: {
      five: play("five", "dev", "usage 1000 100", "tool task.note {\"text\": \"Looked.\"}", "tool crash.five {}", "reply Survived: %last%"),
      note: play("note", "dev", "tool task.note {\"text\": \"Seen once per run.\"}", "tool crash.once {}", "reply Noted."),
      asked: play("asked", "dev", "tool deploy.restart {\"container\": \"staging\"}", "reply Restart handled."),
      held: play("held", "dev", "tool deploy.restart {\"container\": \"db\"}", "reply Restart handled."),
      state: play("state", "author", "tool state.look {}", "write shop/notes.txt written before the crash", "tool deploy.ping {\"target\": \"ping\"}", "tool crash.after {}", "reply Done."),
      gate: play("gate", "dev", "tool gate.wait {}", "reply Through."),
      plain: play("plain", "plain", "reply Finished."),
      report: play("report", "plain", "out report.md The report.", "reply Saved /out/report.md"),
    },
  }));
  const scripts: Record<string, string> = {
    "crash.five": crashes(gate, "crash.five", 5), "crash.once": crashes(gate, "crash.once", 1), "crash.after": crashes(gate, "crash.after", 1),
    "state.look": `#!/bin/bash\ncat > /dev/null\n{ cat shop/notes.txt 2>/dev/null || echo absent; echo; } | head -n 1 >> ${join(marks, "state")}\necho '{"ran": true}'\n`,
    "gate.wait": `#!/bin/bash\ncat > /dev/null\necho ran >> ${join(marks, "gate")}\ncurl -s --max-time 40 ${gate}/hold > /dev/null\necho '{"ran": true}'\n`,
    // Marks each container it restarted, and kills its runner the first time.
    "deploy.restart": `#!/bin/bash\nname=$(sed -n 's/.*"container": *"\\([a-z]*\\)".*/\\1/p')\nfile=${marks}/restart-$name\necho ran >> $file\nif [ "$(wc -l < $file)" -le 1 ]; then kill -9 $PPID; fi\necho '{"restarted": true}'\n`,
    "deploy.ping": "#!/bin/bash\ncat > /dev/null\necho '{\"pong\": true}'\n",
  };
  await harness.admin.command("file.write", { workspaceId, files: Object.entries(scripts).map(([name, content]) => ({ path: `tools/${name}/run.sh`, content })) });
  for (const [name, value] of [["github", "ghp-test-token"], ["teams", "https://teams.example.test/hook"], ["signing", "shared-signing-secret"]] as const) await harness.admin.command("secret.set", { workspaceId, name, value });
  runnerState = tempDir("crash-runner");
});
afterAll(async () => {
  process.stdout.write(`${report()}\n`);
  for (const child of processes) if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
  gates?.closeAllConnections();
  gates?.close();
  governorServer?.close();
  harness?.close();
  await git?.close();
  await store?.close();
});

describe("crash injection", () => {
  test("the runner killed five times: the attempt completes, and every run's events and calls are on record", async () => {
    const taskId = await start("five");
    expect(await toRest("five kills")).toBe(5);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Survived: {\"ran\":true}" });
    expect(runs("crash.five")).toHaveLength(6);
    const [work, ...rest] = task.attempts;
    expect(rest.map((attempt) => attempt.kind)).toEqual(["check"]);
    // Six runs of one attempt: each has call ids of its own, and its events follow those of the run before.
    expect(task.toolCalls.filter((call) => call.tool === "crash.five").map((call) => call.id)).toEqual(counting(6).map((fence) => `${work?.id}:${work?.id}-f${fence}-call-2`));
    const numbers = eventNumbers(work?.id ?? "");
    expect(numbers).toEqual(counting(numbers.length));
    expect((db().prepare("SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id=? AND kind='tool.call' AND json_extract(body_json, '$.tool')='crash.five'").get(work?.id) as { n: number }).n).toBe(6);
    expect(cost.get("five kills")?.repeatedTokens).toBeGreaterThanOrEqual(5 * 1100);
  });

  test("a Brain-run tool called again after a crash does its work again, and answers nothing of the call before", async () => {
    const taskId = await start("note");
    expect(await toRest("brain tool")).toBe(1);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(task.notes.map((note) => note.text)).toEqual(["Seen once per run.", "Seen once per run."]);
    expect(new Set(task.toolCalls.filter((call) => call.tool === "task.note").map((call) => (call.output as { id: string }).id)).size).toBe(2);
  });

  test("a runner killed during a call a person approved: the next run asks again, and nothing runs without a new decision", async () => {
    const taskId = await start("asked");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    expect(await crashed).toEqual({ died: true });
    takeBack("approved call");
    const second = await startRunner({ waitMs: 30_000 });
    const rerun = second.run();
    await decide(await pendingApproval(), "reject");
    expect(await rerun).toEqual({ died: false, worked: true });
    second.kill();
    await toRest("approved call");
    expect(runs("restart-staging")).toEqual(["ran"]);
    expect((await record(taskId)).approvals.map((approval) => approval.state).sort()).toEqual(["approved", "rejected"]);
  });

  test("a runner killed while it carries out a held call: the call runs once, is recorded as unknown, and the agent is run again", async () => {
    const taskId = await start("held");
    const waiting = await startRunner();
    expect(await waiting.run()).toEqual({ died: false, worked: true });
    waiting.kill();
    await decide(await pendingApproval(), "approve");
    // The approved call kills its runner; the agent, run again, asks anew and its call waits for a person.
    expect(await toRest("held call")).toBe(1);
    expect(runs("restart-db")).toEqual(["ran"]);
    const task = await record(taskId);
    expect(task.attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "held"], ["act", "failed"], ["work", "held"]]);
    expect(task.toolCalls[0]).toMatchObject({ tool: "deploy.restart", outcome: "failed", output: { unknown: true } });
    await harness.admin.command("task.stop", { workspaceId, taskId });
  });

  test("a recovered attempt starts from what it had pushed to the git store, not from the base commit", async () => {
    const taskId = await start("state");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    takeBack("pushed state");
    // The runner was stopped with a git command of its mirror unfinished: the lock it left stops nothing.
    writeFileSync(join(runnerState, "repos", workspaceId, "shop.git", "refs", "heads", "main.lock"), "");
    await toRest("pushed state");
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(runs("state")).toEqual(["absent", "written before the crash"]);
  });

  test("the Governor stopped and started while an attempt runs: the attempt goes on and completes, run once", async () => {
    const taskId = await start("gate");
    const runner = await startRunner();
    const arrived = atGate("hold");
    const running = runner.run();
    const release = await arrived;
    // The Governor stops. The tool ends while it is away, and the runner's first report is refused.
    let refused = (): void => undefined;
    const noticed = new Promise<void>((done) => (refused = done));
    unreachable = { refused: () => refused() };
    release();
    await noticed;
    await harness.restart();
    unreachable = undefined;
    expect(await running).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("governor restart");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Through." });
    expect(task.attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "gate.wait", outcome: "succeeded" }]);
    expect(runs("gate")).toEqual(["ran"]);
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true });
  });

  test("a webhook receiver that is down across a restart of the Governor gets the Teams card and the event after it, in order", async () => {
    // What earlier cases left to be sent goes first.
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    received.length = 0;
    receiverDown = true;
    const first = await start("plain");
    const second = await start("plain");
    await toRest("webhook down");
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    expect(received).toEqual([]);
    await harness.restart();
    receiverDown = false;
    clock.advance(3600_000);
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    const events = received.filter((one) => one.url.startsWith("https://ci.")).map((one) => JSON.parse(one.body) as { id: string; subject: string });
    expect(events.map((event) => event.subject)).toEqual([first, second]);
    const numbers = [first, second].map((taskId) => (db().prepare("SELECT seq FROM events WHERE subject=? AND type='task.done'").get(`task:${taskId}`) as { seq: number }).seq);
    expect(events.map((event) => Number(event.id))).toEqual(numbers);
    const cards = received.filter((one) => one.url.startsWith("https://teams.")).map((one) => one.body);
    expect(cards.map((card) => [first, second].find((taskId) => card.includes(`/w/crash/tasks/${taskId}`)))).toEqual([first, second]);
  });

  test("one flipped byte in stored content is refused on read, by a person and by a runner", async () => {
    const taskId = await start("report");
    await toRest("flipped byte");
    const artifact = (await record(taskId)).artifacts.find((one) => one.name === "report.md");
    const digest = artifact?.digest ?? "";
    const flip = (of: string): void => { const path = casPath(harness.dataDir, of); const bytes = readFileSync(path); bytes[0] = (bytes[0] ?? 0) ^ 1; writeFileSync(path, bytes); };
    expect((await harness.admin.fetch(`/v1/artifacts/${digest}`)).status).toBe(200);
    flip(digest);
    expect(() => readArtifact(harness.governor.gov, digest)).toThrow("no longer matches");
    expect((await harness.admin.fetch(`/v1/artifacts/${digest}`)).status).toBe(404);
    flip(digest);
    // The agent's prompt: a runner that has no copy is refused it, and does not run the agent on other words.
    const { snapshot } = db().prepare("SELECT active_snapshot AS snapshot FROM workspaces WHERE id=?").get(workspaceId) as { snapshot: string };
    const prompt = manifestOf(harness.governor.gov, snapshot as never).agents["plain"]?.prompt.digest ?? "";
    flip(prompt);
    const next = await start("plain");
    const empty = await startRunner({ stateDir: tempDir("crash-empty") });
    expect(await empty.run()).toEqual({ died: false, worked: true });
    empty.kill();
    const failed = (await record(next)).attempts[0];
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed?.failure?.detail).toContain("blob");
    flip(prompt);
    await harness.admin.command("task.stop", { workspaceId, taskId: next });
    expect(step(await record(next), "work").state).toBe("stopped");
  });
});
