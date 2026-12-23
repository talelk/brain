import { serve } from "@hono/node-server";
import { partialDeepStrictEqual } from "node:assert/strict";
import type { Task } from "@brain/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { sweepAttempts } from "../../apps/governor/src/attempts/lease";
import { onChanged } from "../../apps/governor/src/events";
import { startStore, type Store } from "../../apps/store/src/store";
import { startGitServer, type GitServer } from "../core/git-server";
import { createHarness, type Harness } from "../core/harness";
import { getTask, makeWorkspace, step, testClock } from "../core/work";
import { bareRepository, tempDir } from "../runner/git-repo";

/**
 * The world the crash cases and the reliability benchmark run in (docs/architecture.md section 11): the real Governor over HTTP, the git
 * store, the launcher with a stub Docker, and the real runner as processes of their own that a tool script or a case kills; a clock moved
 * forward by hand; scripted MCP and model servers; and no fault switch in the product. A tool marks each time it runs, so what was done is
 * counted from the marks, never from what was asked.
 */
/** Only ever moved forward, from now: the runner reads its lease against its own clock. */
export let clock: ReturnType<typeof testClock>;
export let marks: string;
export const runs = (name: string): string[] => { try { return readFileSync(join(marks, name), "utf8").trim().split("\n"); } catch { return []; } };

export let harness: Harness;
let git: GitServer;
let store: Store & { readonly port: number };
let governorServer: ReturnType<typeof serve>;
let gates: Server;
export let workspaceId: string;
export let runnerState: string;
/** Where the scripted model answers, as a `[[model]]` of a workspace names it. */
export let modelUrl: string;
/** What a case changes about the world around the Governor; opening a world sets every one back. */
export const faults: {
  /** While set, the Governor cannot be reached; each refused request is told to whoever listens. */
  unreachable: { refused(): void } | undefined;
  /** While set, nothing the Governor sends gets out. */
  receiverDown: boolean;
  /** While set, a Teams post of a call is held: the case is told when it arrives, and answers or fails it. */
  heldPost: ((fail: () => void) => void) | undefined;
  /** While it answers true, the model's reply is cut in the middle. */
  dropModel: () => boolean;
  /** While set, the scripted model answers with this instead, given the request's body. */
  model: ((body: string, response: ServerResponse) => void) | undefined;
  modelRequests: number;
} = { unreachable: undefined, receiverDown: false, heldPost: undefined, dropModel: () => false, model: undefined, modelRequests: 0 };
export const received: Array<{ url: string; body: string }> = [];
/** An MCP server of one tool, and a model: both scripted. */
let mcp: Server;
let model: Server;
/** The calls the MCP server took, each with the operation id it came with, and the tickets it made: one for each operation. */
export const mcpCalls: Array<{ operation: string }> = [];
export const tickets = new Set<string>();
let launcher: ChildProcess;
export let launcherSocket: string;
/** The gates scripts wait at, by name: who is told when one arrives, and how it is let through. */
const arrivals = new Map<string, (response: ServerResponse) => void>();
export const atGate = (name: string): Promise<() => void> => new Promise((arrived) => arrivals.set(name, (response) => arrived(() => response.end("go"))));

// --- the runner, a process ---

export interface RunnerProcess {
  /** Claims and runs one attempt: `died` when the process ended in the middle of it. */
  run(): Promise<{ died: true } | { died: false; worked: boolean }>;
  /** Serves as a runner process does, until a signal stops it; resolves with the code it left with. */
  serve(): Promise<number | null>;
  /** Sends the process the signal a service manager stops it with. */
  terminate(): void;
  kill(): void;
}
const processes = new Set<ChildProcess>();
export async function startRunner(options: { waitMs?: number; stateDir?: string; fixtureFor?: readonly string[]; engines?: readonly string[]; launcherSocket?: string; /** How long one slice of work runs before it is cut. */ sliceMs?: number; /** What the runner says it can do, besides its engines. */ capabilities?: readonly string[] } = {}): Promise<RunnerProcess> {
  const stateDir = options.stateDir ?? runnerState;
  const cfg = {
    governorUrl: governorUrl(), stateDir, name: "crash runner", enrollToken: (await harness.admin.command("runner.token", {})).token, capabilities: options.capabilities ?? ["bash"], engines: options.engines ?? ["fixture"], slots: 1, ...(options.launcherSocket ? { launcherSocket: options.launcherSocket } : {}),
    attemptTimeoutMs: options.sliceMs ?? 60_000, drainMs: 5_000, sandbox: { cpuMillicores: 1000, memoryMb: 1024 }, approval: { pollMs: 20, waitMs: options.waitMs ?? 100 }, ...(options.fixtureFor ? { fixtureFor: options.fixtureFor } : {}),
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
    serve: () => { const left = new Promise<number | null>((done) => child.once("exit", done)); child.send("serve"); return left; },
    terminate: () => void child.kill("SIGTERM"),
    kill: () => void child.kill("SIGKILL"),
  };
}

// --- what a case does and reads ---

export const db = () => harness.governor.gov.db;
/** What crashes cost, per case: the runs that were cut and the attempts they belonged to. */
export const cost = new Map<string, { interrupted: number; attempts: Set<string> }>();
/** The runner is gone: its lease runs out, the Governor takes the attempt back, and the wait before the next try passes. */
export function takeBack(name: string): void {
  const entry = cost.get(name) ?? { interrupted: 0, attempts: new Set<string>() };
  cost.set(name, entry);
  for (const { id } of db().prepare("SELECT id FROM attempts WHERE state='running'").all() as Array<{ id: string }>) {
    entry.interrupted += 1;
    entry.attempts.add(id);
  }
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(2 * 3600_000);
}
/** The model tokens the lost runs of an attempt had used, as the Governor keeps them. */
export const lostTokens = (attemptId: string): number => (db().prepare("SELECT COALESCE(json_extract(payload_json, '$.lost.tokens'), 0) AS tokens FROM attempts WHERE id=?").get(attemptId) as { tokens: number }).tokens;
/** The engine's own calls and the effect calls of an attempt that were made more than once: work a crash made it do again. */
export const repeated = (attemptId: string): number => (db().prepare(`SELECT COALESCE(SUM(n - 1), 0) AS n FROM (
  SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id=? AND (kind='native.call' OR (kind='tool.call' AND json_extract(body_json, '$.effect') != 'read')) GROUP BY json_remove(body_json, '$.callId', '$.engineCallId'))`).get(attemptId) as { n: number }).n;
/** The status lines of an attempt that say where a run went on from. */
export const resumed = (attemptId: string): string[] => (db().prepare("SELECT json_extract(body_json, '$.detail') AS detail FROM attempt_events WHERE attempt_id=? AND kind='status' AND detail LIKE 'going on from%' ORDER BY seq").all(attemptId) as Array<{ detail: string }>).map((row) => row.detail);
export const savepoint = (attemptId: string): { seq: number; session?: { digest: string } } => JSON.parse((db().prepare("SELECT json_extract(payload_json, '$.savepoint') AS point FROM attempts WHERE id=?").get(attemptId) as { point: string }).point) as { seq: number; session?: { digest: string } };
/** One line per case that cut a run: how many were cut, how many of their attempts still came to an end of their own, and what was repeated. */
export const report = (): string => ["case: runs interrupted / attempts recovered / model tokens the lost runs had used / calls asked again, those answered from the record included", ...[...cost].map(([name, entry]) => {
  const attempts = [...entry.attempts];
  const recovered = attempts.filter((id) => db().prepare("SELECT 1 FROM attempts WHERE id=? AND state IN ('succeeded','held')").get(id)).length;
  return `${name}: ${entry.interrupted} / ${recovered} of ${attempts.length} / ${attempts.reduce((sum, id) => sum + lostTokens(id), 0)} / ${attempts.reduce((sum, id) => sum + repeated(id), 0)}`;
})].join("\n");
/** Runs attempts, each life of the runner after the one that died, until the queue gives nothing; how many lives ended in a crash. */
export async function toRest(name: string, options: Parameters<typeof startRunner>[0] = {}): Promise<number> {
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
export function until<T>(read: () => T | undefined, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const look = (): void => {
      const found = read();
      if (found === undefined) return;
      stop();
      clearTimeout(limit);
      resolve(found);
    };
    const stop = onChanged(db(), 0, look);
    const limit = setTimeout(() => { stop(); reject(new Error(`never happened: ${what}`)); }, 30_000);
    look();
  });
}
export const governorUrl = (): string => `http://127.0.0.1:${(governorServer.address() as AddressInfo).port}`;
export const start = async (play: string): Promise<string> => (await harness.admin.command("task.create", { workspaceId, play })).taskId;
/** The sub-task of a goal that waits to know whether a call happened. */
export const asked = async (taskId: string, tool: string): Promise<string> => {
  const work = step(await record(taskId), "work");
  partialDeepStrictEqual(work, { state: "needs_you", needs: { kind: "reconcile", tool } });
  return work.id;
};
export const answer = (taskId: string, happened: boolean): Promise<unknown> => harness.admin.command("task.check", { workspaceId, taskId, pass: happened, findings: "" });
/** Kills every runner process that is alive: the one carrying out what a server was just asked. */
export const killRunners = (): void => { for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
/** Each attempt of a task as its kind and state. */
export const shape = (task: Task): Array<[string, string]> => task.attempts.map((attempt) => [attempt.kind, attempt.state]);
export const listen = async (server: Server): Promise<number> => { await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); return (server.address() as AddressInfo).port; };
export const record = (taskId: string): Promise<Task> => getTask(harness.admin, workspaceId, taskId);
export const pendingApproval = (): Promise<{ id: string; subjectDigest: string }> =>
  until(() => db().prepare("SELECT id, subject_digest AS subjectDigest FROM approvals WHERE state='pending' LIMIT 1").get() as { id: string; subjectDigest: string } | undefined, "an approval is asked for");
export const decide = (approval: { id: string; subjectDigest: string }, decision: "approve" | "reject") => harness.admin.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest as `sha256:${string}`, reason: "" });
export const eventNumbers = (attemptId: string): number[] => (db().prepare("SELECT seq FROM attempt_events WHERE attempt_id=? ORDER BY seq").all(attemptId) as Array<{ seq: number }>).map((row) => row.seq);
export const counting = (length: number): number[] => Array.from({ length }, (_unused, index) => index + 1);

const play = (id: string, agent: string, ...lines: string[]): string => `title = "${id}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = """The case ${id}.\n${lines.map((line) => `FIXTURE @work ${line}`).join("\n")}"""\n`;
/**
 * A script that marks that it ran and, the first `kills` times, kills its runner: only once the Governor holds the report of this call
 * (and so every report before it) and a save point of the attempt, so that what is on record does not depend on which was faster.
 */
const crashes = (gate: string, tool: string, kills: number): string => `#!/bin/bash\ncat > /dev/null\nfile=${join(marks, tool)}\necho ran >> $file\nn=$(wc -l < $file)\nif [ "$n" -le ${kills} ]; then curl -s --max-time 40 ${gate}/recorded/${tool}/$n > /dev/null; kill -9 $PPID; fi\necho '{"ran": true}'\n`;

/** Opens a world of its own: a Governor, a git store, scripted MCP and model servers, the launcher and one workspace of the cases' Plays. */
export async function openWorld(): Promise<void> {
  const origin = bareRepository({ "README.md": "# Shop\n" });
  clock = testClock(Date.now());
  marks = tempDir("marks");
  Object.assign(faults, { unreachable: undefined, receiverDown: false, heldPost: undefined, dropModel: () => false, model: undefined, modelRequests: 0 });
  for (const list of [received, mcpCalls]) list.splice(0);
  tickets.clear();
  cost.clear();
  processes.clear();
  arrivals.clear();
  git = await startGitServer(dirname(origin.repo));
  store = await startStore({ root: tempDir("crash-store"), publicKeyPem: () => readFileSync(join(harness.dataDir, "store.pub"), "utf8") }, 0, "127.0.0.1");
  // One address for the Governor's whole life, whichever process of it answers.
  governorServer = serve({
    fetch: (request) => {
      if (!faults.unreachable) return harness.governor.app.fetch(request);
      faults.unreachable.refused();
      return new Response("", { status: 503 });
    },
    port: 0, hostname: "127.0.0.1",
  });
  await new Promise((done) => governorServer.once("listening", done));
  harness = await createHarness({
    clock, storeUrl: `http://127.0.0.1:${store.port}`, gatewayUrl: governorUrl(),
    fetch: (input, init) => {
      const url = String(input);
      if (!url.includes(".example.test")) return fetch(input, init);
      const body = String(init?.body);
      const heldPost = faults.heldPost;
      if (heldPost && body.includes("crash-message")) return new Promise<Response>((_done, reject) => heldPost(() => reject(new TypeError("fetch failed"))));
      if (faults.receiverDown) return Promise.reject(new TypeError("fetch failed"));
      received.push({ url, body });
      return Promise.resolve(new Response(""));
    },
  });
  // The first tool call it takes is carried out and never answered: its runner is killed instead.
  mcp = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      const message = JSON.parse(raw || "{}") as { id?: number; method?: string; params?: { _meta?: Record<string, string> } };
      const reply = (result: object): void => void response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      if (message.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "tickets", version: "1" } });
      if (message.method !== "tools/call") return void response.writeHead(202).end();
      const operation = message.params?._meta?.["io.github.talelk.brain/operationId"] ?? "";
      mcpCalls.push({ operation });
      const made = !tickets.has(operation);
      tickets.add(operation);
      if (mcpCalls.length === 1) { killRunners(); return void response.destroy(); }
      return reply({ content: [{ type: "text", text: made ? "created" : "already there" }] });
    });
  });
  const mcpPort = await listen(mcp);
  // A model that answers in one reply; while told to, it cuts the connection halfway through the stream.
  model = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      faults.modelRequests += 1;
      if (faults.model) return faults.model(raw, response);
      const chunk = (delta: object, finish: string | null, extra: object = {}): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (faults.dropModel()) { response.write(chunk({ role: "assistant", content: "Half an ans" }, null), () => response.destroy()); return; }
      response.end(`${chunk({ role: "assistant", content: "A whole answer." }, null)}${chunk({}, "stop", { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}data: [DONE]\n\n`);
    });
  });
  const modelPort = await listen(model);
  modelUrl = `http://127.0.0.1:${modelPort}/v1`;
  // The real launcher, with no Docker: a stub answers for it, first on the PATH. It runs the operator's host commands.
  const host = tempDir("crash-host");
  writeFileSync(join(host, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  gates = createServer((request, response) => {
    const [what = "", tool = "", times = ""] = (request.url ?? "").slice(1).split("/");
    // The host command made its mark: its runner is killed before it hears how the command ended.
    if (what === "host-ran") { if (runs("host").length === 1) killRunners(); return void response.end("ran"); }
    if (what !== "recorded") return arrivals.get(what)?.(response);
    const reported = (): true | undefined => ((db().prepare(`SELECT COUNT(*) AS n FROM attempt_events e JOIN attempts a ON a.id = e.attempt_id WHERE e.kind='tool.call' AND json_extract(e.body_json, '$.tool')=? AND json_type(a.payload_json, '$.savepoint') IS NOT NULL`).get(tool) as { n: number }).n >= Number(times) ? true : undefined);
    void until(reported, `the report of call ${times} of ${tool}`).then(() => response.end("recorded"));
  });
  const gate = `http://127.0.0.1:${await listen(gates)}`;
  writeFileSync(join(host, "mark.sh"), `#!/bin/bash\necho "$1" >> ${join(marks, "host")}\ncurl -s --max-time 5 ${gate}/host-ran > /dev/null\n`, { mode: 0o755 });
  writeFileSync(join(host, "marked.sh"), `#!/bin/bash\nif grep -qx "$1" ${join(marks, "host")} 2>/dev/null; then echo '{"done": true}'; else echo '{"done": false}'; fi\n`, { mode: 0o755 });
  const command = (script: string, effect: string) => ({ argv: ["/bin/bash", join(host, script), "{target}"], effect, args: { target: "^[a-z]{1,20}$" }, timeoutMs: 20_000 });
  writeFileSync(join(host, "commands.json"), JSON.stringify({ commands: { "host.mark": command("mark.sh", "privileged"), "host.marked": command("marked.sh", "read") } }));
  launcherSocket = join(host, "run", "launcher.sock");
  launcher = spawn(process.execPath, ["--import", "tsx", "apps/launcher/src/main.ts"], { env: { PATH: `${host}:/usr/bin:/bin`, DOCKER_HOST: `unix://${join(host, "no-docker.sock")}`, BRAIN_LAUNCHER_SOCKET: launcherSocket, BRAIN_LAUNCHER_HOST_COMMANDS: join(host, "commands.json") }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ready, failed) => {
    launcher.stdout?.on("data", (chunk: Buffer) => { if (chunk.toString().includes("listening")) ready(); });
    launcher.once("exit", (code) => failed(new Error(`the launcher left with ${code}`)));
  });

  const tool = (effect: string, input?: string, settle = ""): string => `description = "A tool of the crash cases."\neffect = "${effect}"\nneeds = ["bash"]\n${settle}${input ? `[inputs.${input}]\ntype = "string"\nrequired = true\n` : ""}`;
  const hostTool = (effect: string, command: string, settle = ""): string => `description = "A host command of the crash cases."\neffect = "${effect}"\nhost_command = "${command}"\n${settle}[inputs.target]\ntype = "string"\nrequired = true\n`;
  const steps = ["one", "two", "three", "four", "five"].map((word) => `step.${word}`);
  const tools = {
    "deploy.later": tool("privileged", "container"), "crash.five": tool("read"), "crash.once": tool("read"), "crash.after": tool("read"), "crash.other": tool("read"), "crash.portable": tool("read"), "crash.corrupt": tool("read"), "state.look": tool("read"), "gate.wait": tool("read"),
    "deploy.restart": tool("privileged", "container"), "deploy.ping": tool("write", "target"), ...Object.fromEntries(steps.map((name) => [name, tool("write", "target", 'check = "step.check"\n')])), "step.check": tool("read", "target"),
    "effect.once": tool("write", "target", "idempotent = true\n"), "host.mark": hostTool("privileged", "host.mark", 'check = "host.marked"\n'), "host.marked": hostTool("read", "host.marked"),
    "message.send": 'description = "Posts a message."\neffect = "write"\nruns = "brain"\n[inputs.text]\ntype = "string"\nrequired = true\n',
  };
  const standing = (name: string, target = "ping"): string => `[approvals."${name}"]\ntargets = ["${target}"]\nper_day = 100\nuntil = "2099-01-01"\n`;
  const plays = {
    five: play("five", "dev", "usage 1000 100", "tool task.note {\"text\": \"Looked.\"}", "tool crash.five {}", "reply Survived: %last%"),
    note: play("note", "dev", "tool task.note {\"text\": \"Seen once.\"}", "tool crash.once {}", "reply Noted."),
    asked: play("asked", "dev", ...[1, 2, 3].map(() => "tool deploy.restart {\"container\": \"staging\"}"), "reply Restart handled."),
    once: play("once", "dev", "tool effect.once {\"target\": \"ping\"}", "reply Once: %last%"),
    ticket: play("ticket", "ticketer", "tool tickets.create {}", "reply Ticket: %last%"),
    hosted: play("hosted", "operator", "tool host.mark {\"target\": \"ping\"}", "reply Marked."),
    message: play("message", "dev", "tool message.send {\"text\": \"crash-message\"}", "reply Sent: %last%"),
    modeled: play("modeled", "modeler", "reply unused"),
    held: play("held", "dev", "tool deploy.restart {\"container\": \"db\"}", "reply Restart handled."),
    state: play("state", "author", "tool state.look {}", "write shop/notes.txt written before the crash", "tool deploy.ping {\"target\": \"ping\"}", "tool crash.after {}", "tool state.look {}", "reply Done."),
    steps: play("steps", "author", ...steps.flatMap((name, index) => [`write shop/step${index + 1}.txt done ${index + 1}`, `out step${index + 1}.md kept ${index + 1}`, `tool ${name} {"target": "ping"}`]), "reply All five."),
    other: play("other", "author", "write shop/notes.txt kept across runners", "out notes.md the report", "tool deploy.ping {\"target\": \"ping\"}", "tool crash.other {}", "read shop/notes.txt", "reply %last%"),
    portable: play("portable", "switcher", "tool state.look {}", "write shop/notes.txt written before the switch", "tool deploy.ping {\"target\": \"ping\"}", "tool crash.portable {}", "reply Done."),
    corrupt: play("corrupt", "author", "write shop/notes.txt kept", "tool deploy.ping {\"target\": \"ping\"}", "tool crash.corrupt {}", "reply Done."),
    gate: play("gate", "dev", "tool gate.wait {}", "reply Through."),
    plain: play("plain", "plain", "reply Finished."),
    report: play("report", "plain", "out report.md The report.", "reply Saved /out/report.md"),
    later: play("later", "dev", "tool deploy.later {\"container\": \"web\"}", "reply Restart handled."),
    waiting: play("waiting", "dev", "tool task.note {\"text\": \"Asked for the export.\"}", "tool task.wait {\"why\": \"the export\", \"for\": \"1h\"}", "reply Waited."),
    drain: play("drain", "author", "write shop/notes.txt written before the drain", "tool gate.wait {}", "tool deploy.ping {\"target\": \"ping\"}", "read shop/notes.txt", "reply %last%"),
    spent: `[budget]\ngoal_tokens = 40000\n${play("spent", "plain", "usage 50000 100", "reply Used it all.")}`.replace(/^(\[budget\]\n.*\n)(title = .*\n)/u, "$2$1"),
  };
  ({ workspaceId } = await makeWorkspace(harness, "Crash", {
    brain: `[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:${modelPort}/v1"\nmodel = "scripted"\n[[project]]\nname = "shop"\nrepo = "${git.origin}/origin.git"\nbranch = "main"\naccess = "write"\ncredential = "secret:github"\n[teams]\nwebhook = "secret:teams"\n[webhook]\nurl = "https://ci.example.test/brain"\nsecret = "secret:signing"\n${["deploy.ping", ...steps, "effect.once", "host.mark"].map((name) => standing(name)).join("")}${standing("message.send", "crash-message")}`,
    agents: { dev: { tools: [...Object.keys(tools).filter((name) => !name.startsWith("host.") && name !== "step.check"), "task.note", "task.wait"] }, operator: { tools: ["host.mark"] }, modeler: {}, author: { native: "all", tools: ["gate.wait", "state.look", "deploy.ping", "crash.after", "crash.other", "crash.portable", "crash.corrupt", ...steps] }, plain: {} },
    tools,
  }));
  const scripts: Record<string, string> = {
    "crash.five": crashes(gate, "crash.five", 5), "crash.once": crashes(gate, "crash.once", 1), "crash.after": crashes(gate, "crash.after", 1),
    ...Object.fromEntries(["crash.other", "crash.portable", "crash.corrupt"].map((name) => [name, crashes(gate, name, 1)])),
    // Each step leaves its mark under its operation id, then kills its runner: its check finds the mark and says it happened.
    ...Object.fromEntries(steps.map((name) => [name, crashes(gate, name, 1).replace("echo ran >> $file\n", `echo ran >> $file\ntouch ${marks}/done-$BRAIN_OPERATION_ID\n`)])),
    "step.check": `#!/bin/bash\ncat > /dev/null\nif [ -e ${marks}/done-$BRAIN_OPERATION_ID ]; then echo '{"done": true, "result": {"ran": true}}'; else echo '{"done": false}'; fi\n`,
    // Idempotent: the operation it already did is not done again. It kills its runner right after the first time.
    "effect.once": `#!/bin/bash\ncat > /dev/null\necho $BRAIN_OPERATION_ID >> ${marks}/operations\nif [ -e ${marks}/done-$BRAIN_OPERATION_ID ]; then echo '{"ran": true}'; exit 0; fi\necho ran >> ${marks}/effect\ntouch ${marks}/done-$BRAIN_OPERATION_ID\nkill -9 $PPID\n`,
    "state.look": `#!/bin/bash\ncat > /dev/null\n{ cat shop/notes.txt 2>/dev/null || echo absent; echo; } | head -n 1 >> ${join(marks, "state")}\necho '{"ran": true}'\n`,
    "gate.wait": `#!/bin/bash\ncat > /dev/null\necho ran >> ${join(marks, "gate")}\ncurl -s --max-time 40 ${gate}/hold > /dev/null\necho '{"ran": true}'\n`,
    // Marks each container it restarted, and kills its runner the first time.
    "deploy.restart": `#!/bin/bash\nname=$(sed -n 's/.*"container": *"\\([a-z]*\\)".*/\\1/p')\nfile=${marks}/restart-$name\necho ran >> $file\nif [ "$(wc -l < $file)" -le 1 ]; then kill -9 $PPID; fi\necho '{"restarted": true}'\n`,
    "deploy.ping": "#!/bin/bash\ncat > /dev/null\necho '{\"pong\": true}'\n",
    "deploy.later": `#!/bin/bash\ncat > /dev/null\necho ran >> ${join(marks, "later")}\necho '{"restarted": true}'\n`,
  };
  await harness.admin.command("file.write", { workspaceId, files: [...Object.entries(scripts).map(([name, content]) => ({ path: `tools/${name}/run.sh`, content }))] });
  // An agent a runner may run with either of two engines.
  const author = ["state.look", "deploy.ping", "crash.portable"];
  await harness.admin.command("file.write", { workspaceId, files: [
    { path: "tools/tickets.create/tool.toml", content: `description = "A ticket."\neffect = "write"\nneeds = ["bash"]\nidempotent = true\nnetwork = ["127.0.0.1:${mcpPort}"]\n[mcp]\nurl = "http://127.0.0.1:${mcpPort}/mcp"\ntool = "create_ticket"\n` },
    { path: "tools/tickets.create/input.schema.json", content: '{"type": "object", "properties": {}}' },
    { path: "agents/ticketer/agent.toml", content: `description = "Files tickets."\nengine = ["fixture"]\ntools = ["tickets.create"]\n` },
    { path: "agents/ticketer/prompt.md", content: "File.\n" },
    { path: "agents/modeler/agent.toml", content: `description = "Asks the model."\nengine = ["pi"]\n` },
    { path: "agents/switcher/agent.toml", content: `description = "Switches."\nengine = ["codex", "fixture"]\nnative = "all"\ntools = ${JSON.stringify(author)}\n` },
    { path: "agents/switcher/prompt.md", content: "Switch.\n" },
    { path: "agents/modeler/prompt.md", content: "Ask.\n" },
    ...Object.entries(plays).map(([name, content]) => ({ path: `plays/${name}.toml`, content })),
  ] });
  for (const [name, value] of [["github", "ghp-test-token"], ["teams", "https://teams.example.test/hook"], ["signing", "shared-signing-secret"]] as const) await harness.admin.command("secret.set", { workspaceId, name, value });
  runnerState = tempDir("crash-runner");
}
/** Ends every process and server of the world. */
export async function closeWorld(): Promise<void> {
  for (const child of processes) if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
  for (const server of [gates, mcp, model]) { server?.closeAllConnections(); server?.close(); }
  launcher?.kill("SIGKILL");
  governorServer?.close();
  harness?.close();
  await git?.close();
  await store?.close();
}
