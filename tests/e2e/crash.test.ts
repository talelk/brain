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
 * Crash injection (docs/architecture.md section 11): the real Governor, git store, runner and launcher, the runner a process of its own
 * that is killed, the Governor stopped and started again, a model whose connection drops, and no fault switch in the product. A tool marks
 * each time it runs and may kill the runner that started it; the test learns what happened from messages, exits, requests and the record,
 * never from a pause. What a killed runner had saved is gone on from: its save points; an effect it cut is never made again unless that is
 * safe. One case is one `test()`.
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
/** While set, a Teams post of a call is held: the test is told when it arrives, and answers or fails it. */
let heldPost: ((fail: () => void) => void) | undefined;
/** An MCP server of one tool, and a model: both scripted. */
let mcp: Server;
let model: Server;
/** The calls the MCP server took, each with the operation id it came with, and the tickets it made: one for each operation. */
const mcpCalls: Array<{ operation: string }> = [];
const tickets = new Set<string>();
/** While it answers true, the model's reply is cut in the middle. */
let dropModel: () => boolean = () => false;
let modelRequests = 0;
let launcher: ChildProcess;
let launcherSocket: string;
/** The gates scripts wait at, by name: who is told when one arrives, and how it is let through. */
const arrivals = new Map<string, (response: ServerResponse) => void>();
const atGate = (name: string): Promise<() => void> => new Promise((arrived) => arrivals.set(name, (response) => arrived(() => response.end("go"))));

// --- the runner, a process ---

interface RunnerProcess {
  /** Claims and runs one attempt: `died` when the process ended in the middle of it. */
  run(): Promise<{ died: true } | { died: false; worked: boolean }>;
  /** Serves as a runner process does, until a signal stops it; resolves with the code it left with. */
  serve(): Promise<number | null>;
  /** Sends the process the signal a service manager stops it with. */
  terminate(): void;
  kill(): void;
}
const processes = new Set<ChildProcess>();
async function startRunner(options: { waitMs?: number; stateDir?: string; fixtureFor?: readonly string[]; engines?: readonly string[]; launcherSocket?: string } = {}): Promise<RunnerProcess> {
  const stateDir = options.stateDir ?? runnerState;
  const cfg = {
    governorUrl: governorUrl(), stateDir, name: "crash runner", enrollToken: (await harness.admin.command("runner.token", {})).token, capabilities: ["bash"], engines: options.engines ?? ["fixture"], slots: 1, ...(options.launcherSocket ? { launcherSocket: options.launcherSocket } : {}),
    attemptTimeoutMs: 60_000, drainMs: 5_000, sandbox: { cpuMillicores: 1000, memoryMb: 1024 }, approval: { pollMs: 20, waitMs: options.waitMs ?? 100 }, ...(options.fixtureFor ? { fixtureFor: options.fixtureFor } : {}),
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

const db = () => harness.governor.gov.db;
/** What crashes cost, per case: the runs that were cut and the attempts they belonged to. */
const cost = new Map<string, { interrupted: number; attempts: Set<string> }>();
/** The runner is gone: its lease runs out, the Governor takes the attempt back, and the wait before the next try passes. */
function takeBack(name: string): void {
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
const lostTokens = (attemptId: string): number => (db().prepare("SELECT COALESCE(json_extract(payload_json, '$.lost.tokens'), 0) AS tokens FROM attempts WHERE id=?").get(attemptId) as { tokens: number }).tokens;
/** The engine's own calls and the effect calls of an attempt that were made more than once: work a crash made it do again. */
const repeated = (attemptId: string): number => (db().prepare(`SELECT COALESCE(SUM(n - 1), 0) AS n FROM (
  SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id=? AND (kind='native.call' OR (kind='tool.call' AND json_extract(body_json, '$.effect') != 'read')) GROUP BY json_remove(body_json, '$.callId', '$.engineCallId'))`).get(attemptId) as { n: number }).n;
/** The status lines of an attempt that say where a run went on from. */
const resumed = (attemptId: string): string[] => (db().prepare("SELECT json_extract(body_json, '$.detail') AS detail FROM attempt_events WHERE attempt_id=? AND kind='status' AND detail LIKE 'going on from%' ORDER BY seq").all(attemptId) as Array<{ detail: string }>).map((row) => row.detail);
const savepoint = (attemptId: string): { seq: number; session?: { digest: string } } => JSON.parse((db().prepare("SELECT json_extract(payload_json, '$.savepoint') AS point FROM attempts WHERE id=?").get(attemptId) as { point: string }).point) as { seq: number; session?: { digest: string } };
/** One line per case that cut a run: how many were cut, how many of their attempts still came to an end of their own, and what was repeated. */
const report = (): string => ["case: runs interrupted / attempts recovered / model tokens the lost runs had used / calls made again", ...[...cost].map(([name, entry]) => {
  const attempts = [...entry.attempts];
  const recovered = attempts.filter((id) => db().prepare("SELECT 1 FROM attempts WHERE id=? AND state IN ('succeeded','held')").get(id)).length;
  return `${name}: ${entry.interrupted} / ${recovered} of ${attempts.length} / ${attempts.reduce((sum, id) => sum + lostTokens(id), 0)} / ${attempts.reduce((sum, id) => sum + repeated(id), 0)}`;
})].join("\n");
/** Runs attempts, each life of the runner after the one that died, until the queue gives nothing; how many lives ended in a crash. */
async function toRest(name: string, options: Parameters<typeof startRunner>[0] = {}): Promise<number> {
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
const governorUrl = (): string => `http://127.0.0.1:${(governorServer.address() as AddressInfo).port}`;
const start = async (play: string): Promise<string> => (await harness.admin.command("task.create", { workspaceId, play })).taskId;
/** The sub-task of a goal that waits to know whether a call happened. */
const asked = async (taskId: string, tool: string): Promise<string> => {
  const work = step(await record(taskId), "work");
  expect(work).toMatchObject({ state: "needs_you", needs: { kind: "reconcile", tool } });
  return work.id;
};
const answer = (taskId: string, happened: boolean): Promise<unknown> => harness.admin.command("task.check", { workspaceId, taskId, pass: happened, findings: "" });
/** Kills every runner process that is alive: the one carrying out what a server was just asked. */
const killRunners = (): void => { for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
/** Each attempt of a task as its kind and state. */
const shape = (task: Task): Array<[string, string]> => task.attempts.map((attempt) => [attempt.kind, attempt.state]);
const listen = async (server: Server): Promise<number> => { await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); return (server.address() as AddressInfo).port; };
const record = (taskId: string): Promise<Task> => getTask(harness.admin, workspaceId, taskId);
const pendingApproval = (): Promise<{ id: string; subjectDigest: string }> =>
  until(() => db().prepare("SELECT id, subject_digest AS subjectDigest FROM approvals WHERE state='pending' LIMIT 1").get() as { id: string; subjectDigest: string } | undefined, "an approval is asked for");
const decide = (approval: { id: string; subjectDigest: string }, decision: "approve" | "reject") => harness.admin.command("approval.decide", { workspaceId, approvalId: approval.id, decision, subjectDigest: approval.subjectDigest as `sha256:${string}`, reason: "" });
const eventNumbers = (attemptId: string): number[] => (db().prepare("SELECT seq FROM attempt_events WHERE attempt_id=? ORDER BY seq").all(attemptId) as Array<{ seq: number }>).map((row) => row.seq);
const counting = (length: number): number[] => Array.from({ length }, (_unused, index) => index + 1);

const play = (id: string, agent: string, ...lines: string[]): string => `title = "${id}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = """The case ${id}.\n${lines.map((line) => `FIXTURE @work ${line}`).join("\n")}"""\n`;
/**
 * A script that marks that it ran and, the first `kills` times, kills its runner: only once the Governor holds the report of this call
 * (and so every report before it) and a save point of the attempt, so that what is on record does not depend on which was faster.
 */
const crashes = (gate: string, tool: string, kills: number): string => `#!/bin/bash\ncat > /dev/null\nfile=${join(marks, tool)}\necho ran >> $file\nn=$(wc -l < $file)\nif [ "$n" -le ${kills} ]; then curl -s --max-time 40 ${gate}/recorded/${tool}/$n > /dev/null; kill -9 $PPID; fi\necho '{"ran": true}'\n`;

beforeAll(async () => {
  git = await startGitServer(dirname(origin.repo));
  store = await startStore({ root: tempDir("crash-store"), publicKeyPem: () => readFileSync(join(harness.dataDir, "store.pub"), "utf8") }, 0, "127.0.0.1");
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
  harness = await createHarness({
    clock, storeUrl: `http://127.0.0.1:${store.port}`, gatewayUrl: governorUrl(),
    fetch: (input, init) => {
      const url = String(input);
      if (!url.includes(".example.test")) return fetch(input, init);
      const body = String(init?.body);
      if (heldPost && body.includes("crash-message")) return new Promise<Response>((_done, reject) => heldPost?.(() => reject(new TypeError("fetch failed"))));
      if (receiverDown) return Promise.reject(new TypeError("fetch failed"));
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
    request.resume();
    request.on("end", () => {
      modelRequests += 1;
      const chunk = (delta: object, finish: string | null, extra: object = {}): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "main", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (dropModel()) { response.write(chunk({ role: "assistant", content: "Half an ans" }, null), () => response.destroy()); return; }
      response.end(`${chunk({ role: "assistant", content: "A whole answer." }, null)}${chunk({}, "stop", { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}data: [DONE]\n\n`);
    });
  });
  const modelPort = await listen(model);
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
});
afterAll(async () => {
  process.stdout.write(`${report()}\n`);
  for (const child of processes) if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
  for (const server of [gates, mcp, model]) { server?.closeAllConnections(); server?.close(); }
  launcher?.kill("SIGKILL");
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
    // Six runs of one attempt: each has call ids of its own, and its events follow those of the run before. Each run after the first goes
    // on after the note the first one wrote, so the call that kills is the first it makes.
    expect(task.toolCalls.filter((call) => call.tool === "crash.five").map((call) => call.id)).toEqual(counting(6).map((fence) => `${work?.id}:${work?.id}-f${fence}-call-${fence === 1 ? 2 : 1}`));
    expect(task.notes.map((note) => note.text)).toEqual(["Looked."]);
    const numbers = eventNumbers(work?.id ?? "");
    expect(numbers).toEqual(counting(numbers.length));
    expect((db().prepare("SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id=? AND kind='tool.call' AND json_extract(body_json, '$.tool')='crash.five'").get(work?.id) as { n: number }).n).toBe(6);
    // The tokens used before the first save were counted lost once, not once for every kill: each later run adds only its own first reply.
    expect(lostTokens(work?.id ?? "")).toBeGreaterThanOrEqual(1100);
    expect(lostTokens(work?.id ?? "")).toBeLessThan(5 * 1100);
    expect(work?.savepointAt).toEqual(expect.any(Number));
  });

  test("killed five times along the work, each time during a call with an effect: its check finds it happened, and nothing done is done again", async () => {
    const taskId = await start("steps");
    expect(await toRest("five kills along the work")).toBe(5);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "All five." });
    const [work] = task.attempts;
    // Each cut call is unknown until its check, an act of its own, finds the mark left under its operation id.
    expect(task.attempts.map((attempt) => attempt.kind)).toEqual(["work", "act", "act", "act", "act", "act", "check"]);
    for (const word of ["one", "two", "three", "four", "five"]) expect(runs(`step.${word}`)).toEqual(["ran"]);
    const effects = task.toolCalls.filter((call) => call.effect === "write");
    expect(effects.map((call) => [call.outcome, call.reconciled?.by, call.reconciled?.happened])).toEqual(effects.map(() => ["succeeded", "check", true]));
    expect(repeated(work?.id ?? "")).toBe(0);
    expect(resumed(work?.id ?? "")).toHaveLength(5);
    expect(resumed(work?.id ?? "").every((line) => line.endsWith("the fixture session is reopened"))).toBe(true);
    const kept = task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name);
    expect(kept).toEqual([1, 2, 3, 4, 5].map((number) => `step${number}.md`));
    const patch = task.artifacts.filter((artifact) => artifact.kind === "patch").at(-1);
    const diff = new TextDecoder().decode(readArtifact(harness.governor.gov, patch?.digest as `sha256:${string}`));
    for (const number of [1, 2, 3, 4, 5]) expect(diff).toContain(`b/shop/step${number}.txt`);
    // A finished task keeps no engine session and no saved copy of /out, and none was ever shown.
    expect(db().prepare("SELECT 1 FROM artifact_links WHERE task_id=? AND kind='session'").get(work?.taskId)).toBeUndefined();
    expect(task.artifacts.some((artifact) => artifact.kind === ("session" as string))).toBe(false);
  });

  test("another runner with an empty state folder goes on with the same files, /out and session", async () => {
    const taskId = await start("other");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = db().prepare("SELECT id, runner_id AS runner FROM attempts WHERE state='running'").get() as { id: string; runner: string };
    takeBack("other runner");
    expect(await toRest("other runner", { stateDir: tempDir("crash-other") })).toBe(0);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "kept across runners" });
    expect((db().prepare("SELECT runner_id AS runner FROM attempts WHERE id=?").get(lost.id) as { runner: string }).runner).not.toBe(lost.runner);
    expect(resumed(lost.id)).toMatchObject([expect.stringContaining("1 changed files, 1 saved files): the fixture session is reopened") as string]);
    expect(task.toolCalls.filter((call) => call.tool === "deploy.ping")).toHaveLength(1);
    expect(repeated(lost.id)).toBe(0);
    expect(task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name)).toEqual(["notes.md"]);
  });

  test("an engine that cannot reopen the session goes on from the record, on the saved files, and says so", async () => {
    const taskId = await start("portable");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = (db().prepare("SELECT id FROM attempts WHERE state='running'").get() as { id: string }).id;
    takeBack("engine without resume");
    // The next runner runs the agent on its other engine, which reopens no session.
    expect(await toRest("engine without resume", { fixtureFor: ["codex"] })).toBe(0);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(resumed(lost)).toMatchObject([expect.stringContaining("with a new session built from the record: codex cannot reopen a session") as string]);
    // The new session starts the script over and finds what the lost run had written.
    expect(runs("state").slice(-2)).toEqual(["absent", "written before the switch"]);
  });

  test("a corrupted save point is not used: the work goes on from the record and says so", async () => {
    const taskId = await start("corrupt");
    const first = await startRunner();
    expect(await first.run()).toEqual({ died: true });
    const lost = (db().prepare("SELECT id FROM attempts WHERE state='running'").get() as { id: string }).id;
    takeBack("corrupted save point");
    const path = casPath(harness.dataDir, savepoint(lost).session?.digest as `sha256:${string}`);
    const bytes = readFileSync(path);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    writeFileSync(path, bytes);
    expect(await toRest("corrupted save point", { stateDir: tempDir("crash-corrupt") })).toBe(0);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(resumed(lost)).toMatchObject([expect.stringContaining("with a new session built from the record: the saved session is damaged") as string]);
    const patch = task.artifacts.filter((artifact) => artifact.kind === "patch").at(-1);
    expect(new TextDecoder().decode(readArtifact(harness.governor.gov, patch?.digest as `sha256:${string}`))).toContain("b/shop/notes.txt");
  });

  test("a Brain-run tool called before a crash is not called again by the resumed session: its work is done once", async () => {
    const taskId = await start("note");
    expect(await toRest("brain tool")).toBe(1);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(runs("crash.once")).toHaveLength(2);
    expect(task.notes.map((note) => note.text)).toEqual(["Seen once."]);
    expect(task.toolCalls.filter((call) => call.tool === "task.note")).toHaveLength(1);
  });

  test("a runner killed during a call a person approved: a person says it happened, an identical call is answered from the record, and a second one waits for a new decision", async () => {
    const taskId = await start("asked");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    expect(await crashed).toEqual({ died: true });
    takeBack("approved call");
    // Nothing of the task starts until a person says whether the restart happened.
    const work = await asked(taskId, "deploy.restart");
    const idle = await startRunner();
    expect(await idle.run()).toEqual({ died: false, worked: false });
    idle.kill();
    await answer(work, true);
    const second = await startRunner({ waitMs: 30_000 });
    const rerun = second.run();
    await decide(await pendingApproval(), "reject");
    expect(await rerun).toEqual({ died: false, worked: true });
    second.kill();
    await toRest("approved call");
    expect(runs("restart-staging")).toEqual(["ran"]);
    const task = await record(taskId);
    expect(task.approvals.map((approval) => approval.state).sort()).toEqual(["approved", "rejected"]);
    expect(task.toolCalls.map((call) => [call.outcome, (call.output as { replayed?: unknown } | null)?.replayed !== undefined])).toEqual([["succeeded", false], ["rejected", true], ["rejected", false]]);
  });

  test("a runner killed while it carries out a held call: the call runs once, a person says whether it happened, and the work goes on", async () => {
    const taskId = await start("held");
    const waiting = await startRunner();
    expect(await waiting.run()).toEqual({ died: false, worked: true });
    waiting.kill();
    await decide(await pendingApproval(), "approve");
    expect(await toRest("held call")).toBe(1);
    await answer(await asked(taskId, "deploy.restart"), true);
    await toRest("held call");
    expect(runs("restart-db")).toEqual(["ran"]);
    const task = await record(taskId);
    expect(shape(task)).toEqual([["work", "held"], ["act", "failed"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "deploy.restart", outcome: "succeeded", reconciled: { happened: true, by: "person" } }]);
    expect(task.state).toBe("done");
  });

  test("an idempotent script cut off during its effect is made again with the same operation id, which does it once", async () => {
    const taskId = await start("once");
    expect(await toRest("idempotent script")).toBe(1);
    expect(runs("effect")).toEqual(["ran"]);
    const operations = runs("operations");
    expect(operations).toHaveLength(2);
    expect(new Set(operations).size).toBe(1);
    expect(operations[0]).toMatch(/^op_[0-9a-f]{32}$/u);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(shape(task)).toEqual([["work", "succeeded"], ["act", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls).toMatchObject([{ tool: "effect.once", outcome: "succeeded", reconciled: { happened: true, by: "repeat" } }]);
  });

  test("an idempotent MCP tool cut off while its server answers is called again with the same operation id", async () => {
    const taskId = await start("ticket");
    const first = await startRunner({ waitMs: 30_000 });
    const crashed = first.run();
    await decide(await pendingApproval(), "approve");
    expect(await crashed).toEqual({ died: true });
    takeBack("idempotent MCP tool");
    await toRest("idempotent MCP tool");
    expect([mcpCalls.length, tickets.size]).toEqual([2, 1]);
    expect(new Set(mcpCalls.map((call) => call.operation))).toEqual(new Set([expect.stringMatching(/^op_[0-9a-f]{32}$/u) as string]));
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(task.toolCalls).toMatchObject([{ tool: "tickets.create", outcome: "succeeded", reconciled: { happened: true, by: "repeat" } }]);
  });

  test("a host command cut off is run once, and its check, another host command, says whether it happened", async () => {
    const taskId = await start("hosted");
    expect(await toRest("host command", { launcherSocket })).toBe(1);
    expect(runs("host")).toEqual(["ping"]);
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(shape(task)).toEqual([["work", "succeeded"], ["act", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls[0]).toMatchObject({ tool: "host.mark", outcome: "succeeded", reconciled: { happened: true, by: "check", name: "host.marked" } });
  });

  test("a call Brain carries out, cut off by a stop of the Governor, is posted once: a person says whether it arrived", async () => {
    const taskId = await start("message");
    let posts = 0;
    let failPost = (): void => undefined;
    const arrived = new Promise<void>((done) => { heldPost = (fail) => { posts += 1; failPost = fail; done(); }; });
    const runner = await startRunner();
    const running = runner.run();
    await arrived;
    await harness.restart();
    heldPost = undefined;
    // The old Governor's request fails once the new one is there; what it answers reaches the runner as a failure of the call.
    failPost();
    expect(await running).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("brain call");
    expect(posts).toBe(1);
    expect(received.filter((one) => one.body.includes("crash-message"))).toEqual([]);
    await answer(await asked(taskId, "message.send"), true);
    await toRest("brain call");
    const task = await record(taskId);
    expect(task.state).toBe("done");
    expect(task.toolCalls).toMatchObject([{ tool: "message.send", outcome: "succeeded", reconciled: { happened: true, by: "person" } }]);
  });

  test("a model connection dropped in the middle of a reply: the attempt is tried again from where it was saved", async () => {
    const taskId = await start("modeled");
    const work = (): { id: string; state: string } | undefined => db().prepare("SELECT a.id, a.state FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work' ORDER BY a.rowid LIMIT 1").get(taskId) as { id: string; state: string } | undefined;
    dropModel = () => work()?.state === "running" && (db().prepare("SELECT COUNT(*) AS n FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=? AND a.kind='work'").get(taskId) as { n: number }).n === 1;
    const runner = await startRunner({ engines: ["pi", "fixture"] });
    expect(await runner.run()).toEqual({ died: false, worked: true });
    const dropped = (await record(taskId)).attempts[0];
    expect(dropped).toMatchObject({ state: "failed", failure: { cause: "endpoint", infrastructure: true } });
    clock.advance(10_000);
    expect(await runner.run()).toEqual({ died: false, worked: true });
    runner.kill();
    await toRest("model drop");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "A whole answer." });
    expect(shape(task).slice(0, 2)).toEqual([["work", "failed"], ["work", "succeeded"]]);
    expect(modelRequests).toBeGreaterThanOrEqual(2);
    expect(task.heal).toBeNull();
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
    // The first look was before the crash and is not made again; the second finds the file the lost run wrote.
    expect(runs("state").slice(-2)).toEqual(["absent", "written before the crash"]);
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

  test("an approval answered the next day: no runner holds the work meanwhile, and exactly the approved call runs, once", async () => {
    const taskId = await start("later");
    await toRest("approval next day");
    const held = await record(taskId);
    expect(step(held, "work").state).toBe("needs_you");
    expect(held.attempts).toMatchObject([{ state: "held", yield: "approval" }]);
    expect(db().prepare("SELECT 1 FROM attempts WHERE state IN ('queued','offered','running')").get()).toBeUndefined();
    clock.advance(24 * 3600_000);
    sweepAttempts(harness.governor.gov);
    await decide(await pendingApproval(), "approve");
    await toRest("approval next day");
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Restart handled." });
    expect(runs("later")).toEqual(["ran"]);
    expect(task.attempts.map((attempt) => [attempt.kind, attempt.state])).toEqual([["work", "held"], ["act", "succeeded"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(resumed(task.attempts[2]?.id ?? "")).toMatchObject([expect.stringContaining("the fixture session is reopened") as string]);
    expect(task.toolCalls).toMatchObject([{ tool: "deploy.later", outcome: "succeeded" }]);
  });

  test("a runner told to stop with SIGTERM saves and gives its work back: another goes on at once, no try used and nothing done twice", async () => {
    const taskId = await start("drain");
    const first = await startRunner();
    const arrived = atGate("hold");
    const left = first.serve();
    const release = await arrived;
    const before = runs("gate").length;
    first.terminate();
    release();
    expect(await left).toBe(0);
    const drained = await record(taskId);
    expect(drained.attempts).toMatchObject([{ state: "held", yield: "drain", failure: null }, { state: "queued" }]);
    const queued = db().prepare("SELECT tries, available_at_ms AS at FROM attempts WHERE state='queued'").all() as Array<{ tries: number; at: number }>;
    expect(queued).toEqual([{ tries: 0, at: clock.now }]);
    await toRest("drain", { stateDir: tempDir("crash-drain") });
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "written before the drain" });
    expect(runs("gate")).toHaveLength(before);
    expect(task.toolCalls.map((call) => call.tool)).toEqual(["gate.wait", "deploy.ping"]);
    expect(task.heal).toBeNull();
  });

  test("a goal that used up its limit starts nothing more, whatever runner asks, until a person raises it", async () => {
    const taskId = await start("spent");
    await toRest("budget exhausted");
    const held = step(await record(taskId), "work");
    expect(held).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget", limit: "goal.tokens", value: 40_000 } });
    const idle = await startRunner();
    expect(await idle.run()).toEqual({ died: false, worked: false });
    idle.kill();
    await harness.restart();
    expect(step(await record(taskId), "work").state).toBe("needs_you");
    await harness.admin.command("task.checkpoint", { workspaceId, taskId: held.id, raise: { tokens: 100_000 } });
    await toRest("budget exhausted");
    expect((await record(taskId)).state).toBe("done");
  });

  test("a wait outlives a restart of the Governor: no runner holds the work meanwhile, it wakes once at its time and nothing is done twice", async () => {
    const taskId = await start("waiting");
    const runner = await startRunner();
    expect(await runner.run()).toEqual({ died: false, worked: true });
    expect(await runner.run()).toEqual({ died: false, worked: false });
    runner.kill();
    await harness.restart();
    clock.advance(3600_000);
    expect(await toRest("wait over a restart")).toBe(0);
    const task = await record(taskId);
    expect(task).toMatchObject({ state: "done", result: "Waited." });
    expect(shape(task)).toEqual([["work", "held"], ["work", "succeeded"], ["check", "succeeded"]]);
    expect(task.toolCalls.map((call) => call.tool)).toEqual(["task.note", "task.wait"]);
    expect(task.toolCalls[1]?.output).toMatchObject({ status: "woken", by: "time" });
    expect((db().prepare("SELECT COUNT(*) AS n FROM events WHERE type='task.woken' AND subject=?").get(`task:${task.attempts[0]?.taskId}`) as { n: number }).n).toBe(1);
    expect(task.notes.map((note) => note.text)).toEqual(["Asked for the export."]);
    expect(resumed(task.attempts[1]?.id ?? "")).toMatchObject([expect.stringContaining("the fixture session is reopened") as string]);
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
