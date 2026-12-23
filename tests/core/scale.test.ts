import { MEGABYTE, sha256Digest } from "@brain/contracts";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// The harness first: it loads the Governor in the order the Governor loads itself.
import { createHarness, type Client, type Harness } from "./harness";
import { idleCheckpoint, optimize, tx } from "../../apps/governor/src/db";
import { DUE_CHECKPOINTS } from "../../apps/governor/src/tasks/checkpoint";
import { settle } from "../../apps/governor/src/tasks/orchestrator";
import { RESERVED } from "../../apps/governor/src/attempts/placement";
import { CACHED, CHANGED_SINCE } from "../../apps/governor/src/tools/cache";
import { BLOCKED_COUNT, BLOCKED_LISTED, DURATIONS, FOR_A_PERSON, QUEUED_UNDER, REFUSED, REPLANNING, SPENT_OUT } from "../../apps/governor/src/tasks/queue";
import { STEERED } from "../../apps/governor/src/tasks/priority";
import { listSql } from "../../apps/governor/src/tasks/goals";
import { PRIORITIES_OF, WAITING } from "../../apps/governor/src/tasks/inbox";
import { BEFORE, ENDED_GOALS, ENDED_TASKS, OPEN_GOALS } from "../../apps/governor/src/tasks/overview";
import { LISTED_ATTEMPTS, LISTED_CHECKS, LISTED_LINKS } from "../../apps/governor/src/tasks/record";
import { EXECUTING, OPEN_TASKS } from "../../apps/governor/src/tasks/startup";
import { CANDIDATES, NEWER_MATCH, OLDER_WAITING } from "../../apps/governor/src/tasks/superseded";
import { PARKED, settleAll, tick, UNDER_WAY } from "../../apps/governor/src/tasks/tick";
import { OPEN_WAITS } from "../../apps/governor/src/tasks/wait";
import { casPath } from "../../apps/governor/src/trust/artifacts";
import { slowCounts } from "../../apps/governor/src/slow";
import { seed } from "../../scripts/bench/seed";
import { enrolRunner, type Driver } from "./driver";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * What keeps a Governor quick however much it holds (docs/architecture.md sections 5 and 6): a change settles its own goal, the timer looks
 * only at what is due, and a claim, a settle and the queue's part of a task cost as many statements with 400 goals as with 200.
 */
const clock = testClock();
const HOUR = 3_600_000;
const paused = 'title = "Paused"\ncheckpoint = "1 rounds"\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "One."\n[[step]]\nid = "then"\nagent = "dev"\nafter = ["do"]\ngoal = "Two."\n';
const said = 'title = "Said"\n[inputs.what]\ntype = "string"\nrequired = true\n[inputs.how]\ntype = "string"\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "{{what}}"\n';

let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
let person: string;
const db = () => harness.governor.gov.db;
const gov = () => harness.governor.gov;

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done." });
  workspaceId = (await makeWorkspace(harness, "Scale", { agents: { dev: {}, planner: {} }, plays: { paused, said } })).workspaceId;
  member = await harness.member(workspaceId, "kim@example.com", "member");
  person = (await member.query("me", {})).user!.id;
});
afterAll(() => harness.close());
// What one case leaves under way is not the next one's.
afterEach(async () => void (await harness.admin.command("workspace.stopAll", { workspaceId })));

/** How many statements run while `work` does. */
async function statements(work: () => unknown): Promise<number> {
  const real = db().prepare.bind(db());
  let ran = 0;
  const counted = (statement: object): object => new Proxy(statement, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...values: unknown[]) => { if (name === "get" || name === "all" || name === "run" || name === "iterate") ran += 1; return (value as (...args: unknown[]) => unknown).apply(target, values); };
    },
  });
  const spy = vi.spyOn(db(), "prepare").mockImplementation(((source: string) => counted(real(source))) as never);
  try { await work(); } finally { spy.mockRestore(); }
  return ran;
}

describe("a change settles its own goal", () => {
  it("leaves what is due on another goal to the timer, which also looks at every open goal once at start", async () => {
    const start = async (): Promise<string> => (await member.command("task.create", { workspaceId, play: "paused" })).taskId;
    const first = await start();
    const second = await start();
    await driver.drain();
    expect(step(await getTask(member, workspaceId, first), "then").needs?.kind).toBe("checkpoint");
    clock.advance(25 * HOUR);
    // Another goal's change reads its own goal and what counts against its limits, never the workspace's other work.
    await member.command("task.create", { workspaceId, goal: "Something else entirely." });
    expect((await getTask(member, workspaceId, first)).state).toBe("running");
    tx(db(), () => settle(gov(), second));
    expect([(await getTask(member, workspaceId, second)).state, (await getTask(member, workspaceId, first)).state]).toEqual(["stopped", "running"]);
    await settleAll(gov());
    expect((await getTask(member, workspaceId, first)).state).toBe("stopped");
  });

  it("finds goals that are the same by one key: a Play with its inputs in any order, else the goal's words", async () => {
    const make = async (input: { play?: string; inputs?: Record<string, string>; goal?: string }): Promise<string | null> => {
      const { taskId } = await member.command("task.create", { workspaceId, ...input });
      return (db().prepare("SELECT kind_key AS key FROM tasks WHERE id=?").get(taskId) as { key: string | null }).key;
    };
    const one = await make({ play: "said", inputs: { what: "A", how: "B" } });
    expect(await make({ play: "said", inputs: { how: "B", what: "A" } })).toBe(one);
    expect(await make({ play: "said", inputs: { what: "A" } })).not.toBe(one);
    const words = await make({ goal: "Read the log." });
    expect(await make({ goal: "Read the log." })).toBe(words);
    expect(await make({ goal: "Read the other log." })).not.toBe(words);
    expect([one, words]).not.toContain(null);
    // A sub-task has none.
    expect(db().prepare("SELECT 1 FROM tasks WHERE parent_id IS NOT NULL AND kind_key IS NOT NULL").get()).toBeUndefined();
  });
});

describe("statements", () => {
  /** The statements of a settle after a command, of the timer, of two claims and of a goal's page, on a database with `size` goals of each kind. */
  async function measured(size: number): Promise<Record<string, number>> {
    const have = (db().prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL AND title LIKE 'Seeded goal%, queued' AND state='running'").get() as { n: number }).n;
    const made = seed(gov(), { workspaceId, person, agent: "dev", suspended: size - have, finished: size - have, queued: size - have, parked: size - have, events: 1 });
    const waiting = (db().prepare("SELECT id FROM tasks WHERE state='needs_you' AND agent='dev' ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
    const goal = made.suspended[0] as string;
    // The goal claimed is one just seeded, whatever an earlier round left in the queue.
    await member.command("task.steer", { workspaceId, taskId: made.queued.at(-1) as string, priority: "high" });
    // The timer has seen what the seeding changed.
    tick(gov());
    const codex = await enrolRunner(harness, {}, { engines: ["codex"], name: `codex ${size}` });
    // The first request of each runner, and the first look at how long runs take, set up what later ones keep.
    await codex.claim();
    await driver.heartbeat([]);
    await member.query("task.get", { workspaceId, taskId: made.queued.at(-2) as string });
    const refused = await statements(() => codex.claim());
    let taken: Awaited<ReturnType<Driver["claim"]>> = null;
    const claim = await statements(async () => { taken = await driver.claim(); });
    expect(taken).not.toBeNull();
    const idle = await statements(() => member.query("task.get", { workspaceId, taskId: goal }));
    const queued = await statements(() => member.query("task.get", { workspaceId, taskId: made.queued.at(-2) as string }));
    const timer = await statements(() => tick(gov()));
    const answer = await statements(() => member.command("task.answer", { workspaceId, taskId: waiting, answer: "This one." }));
    const settled = await statements(() => tx(db(), () => settle(gov(), goal)));
    // With the workspace running all it may, every entry is held back and none costs a reading of its own.
    await limits("running_tasks = 1");
    tick(gov());
    const full = await statements(async () => expect(await driver.claim()).toBeNull());
    await limits("running_tasks = 0");
    await driver.ack(taken!);
    await driver.complete(taken!, "Done.");
    return { refused, claim, full, idle, queued, timer, answer, settled, ...await pages(goal) };
  }

  /**
   * The statements of each read a page makes, with nothing kept from before the last change: after one read of each, which settles what is
   * asked for once in a while, a task changes and the same reads are counted.
   */
  async function pages(goal: string): Promise<Record<string, number>> {
    const reads = {
      overview: () => harness.admin.query("overview", {}), here: () => harness.admin.query("overview", { workspaceId }), inbox: () => harness.admin.query("inbox", {}),
      needing: () => member.query("tasks.list", { workspaceId, rootsOnly: true, state: "needs_you" }), going: () => member.query("tasks.list", { workspaceId, rootsOnly: true, state: "running" }),
      health: () => member.query("health", { workspaceId }), approvals: () => member.query("approvals.list", { workspaceId }), memory: () => member.query("memory.list", { workspaceId }),
    };
    const counts: Record<string, number> = {};
    for (const [name, read] of Object.entries(reads)) {
      await read();
      db().prepare("UPDATE tasks SET version=version WHERE id=?").run(goal);
      counts[name] = await statements(read);
    }
    return counts;
  }

  /** The workspace's limits, beside a limit of tokens and of elapsed time that every goal has. */
  const limits = async (more: string): Promise<void> => {
    const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content.replace(/\n\[limits\][^[]*/u, "")}\n[limits]\ngoal_tokens = 10000000\ngoal_elapsed_time = "30d"\n${more}\n` }] });
  };

  it("do not grow between 200 and 400 goals, for a settle, a claim, the timer, a task and what a page reads", async () => {
    await limits("running_tasks = 0");
    const small = await measured(200);
    const large = await measured(400);
    expect(large).toEqual(small);
    // And a settle after a command reads one goal: tens of statements, not hundreds.
    expect(small["settled"]).toBeLessThan(60);
  }, 120_000);
});

describe("the queue with an entry that cannot be offered", () => {
  it("leaves it out, says so once, and offers the one after it", async () => {
    const first = (await member.command("task.create", { workspaceId, play: "said", inputs: { what: "Broken." } })).taskId;
    const second = (await member.command("task.create", { workspaceId, play: "said", inputs: { what: "Sound." } })).taskId;
    db().prepare("UPDATE tasks SET snapshot_digest=? WHERE root_id=?").run(`sha256:${"0".repeat(64)}`, first);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const offer = await driver.claim();
    await driver.claim();
    expect(offer?.task.id).toBe(step(await getTask(member, workspaceId, second), "do").id);
    expect(log.mock.calls.filter(([line]) => String(line).includes("queue.entry_failed"))).toHaveLength(1);
    // The queue a person sees leaves it out too, and still answers.
    expect((await member.query("queue", { workspaceId })).waiting.some((item) => item.rootId === first)).toBe(false);
    log.mockRestore();
    db().prepare("UPDATE tasks SET snapshot_digest=(SELECT snapshot_digest FROM tasks WHERE id=?) WHERE root_id=?").run(second, first);
    await driver.finish(offer!);
  });
});

describe("stored files", () => {
  it("are written as they arrive and sent as a stream, an upload too large leaving nothing, and bytes that no longer match read as missing", async () => {
    await member.command("task.create", { workspaceId, play: "said", inputs: { what: "Keep a big file." } });
    const offer = (await driver.claim())!;
    await driver.ack(offer);
    const upload = (body: Uint8Array, name: string): Promise<Response> => driver.fetch(`/runner/v1/attempts/${offer.attemptId}/artifacts?${new URLSearchParams({ fence: String(offer.fence), name, kind: "output", mediaType: "application/octet-stream" })}`, { method: "POST", body: Buffer.from(body) });
    const bytes = randomBytes(3 * MEGABYTE);
    expect((await upload(bytes, "big.bin")).status).toBe(200);
    const digest = sha256Digest(bytes);
    expect((await upload(new Uint8Array(64 * MEGABYTE + 1), "too-big.bin")).status).toBe(400);
    const incoming = join(harness.dataDir, "incoming");
    expect(existsSync(incoming) ? readdirSync(incoming) : []).toEqual([]);
    await driver.complete(offer, "Kept.");
    await driver.drain();
    const sent = await harness.admin.fetch(`/v1/artifacts/${encodeURIComponent(digest)}`);
    expect([sent.status, sent.headers.get("content-length")]).toEqual([200, String(bytes.length)]);
    expect(sha256Digest(new Uint8Array(await sent.arrayBuffer()))).toBe(digest);
    const kept = (await harness.admin.query("workspace.files", { workspaceId })).files.find((file) => file.path.endsWith("big.bin"))!;
    const listed = await harness.admin.fetch(`/v1/workspaces/${workspaceId}/files/${kept.path}`);
    expect([listed.status, kept.bytes, sha256Digest(new Uint8Array(await listed.arrayBuffer()))]).toEqual([200, bytes.length, digest]);
    const path = casPath(harness.dataDir, digest);
    const changed = readFileSync(path);
    changed[0] = (changed[0] as number) ^ 1;
    writeFileSync(path, changed);
    expect((await harness.admin.fetch(`/v1/artifacts/${encodeURIComponent(digest)}`)).status).toBe(404);
  });
});

describe("a Governor that is starved", () => {
  it("logs and counts a transaction that takes over a second, and empties its log of writes when nothing happens", async () => {
    const before = slowCounts().transaction;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    tx(db(), () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_050), "slow thing");
    expect(log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("governor.slow"))).toEqual([expect.stringMatching(/kind=transaction name="slow thing" ms=1\d{3}/u)]);
    log.mockRestore();
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    const text = await (await harness.anonymous.fetch("/metrics", { headers: { authorization: "Bearer scrape-token-123" } })).text();
    delete process.env["BRAIN_METRICS_TOKEN"];
    expect(text).toContain(`brain_slow_total{kind="transaction"} ${before + 1}`);
    expect(text).toContain('brain_slow_total{kind="timer"} 0');
    const idle = idleCheckpoint(db());
    idle();
    idle();
    const wal = join(harness.dataDir, "brain.db-wal");
    expect(existsSync(wal) ? readFileSync(wal).length : 0).toBe(0);
    expect(db().pragma("journal_size_limit", { simple: true })).toBe(64 * MEGABYTE);
  });
});

describe("indexes", () => {
  it("serve what each pass reads, also once the planner has statistics", () => {
    optimize(db());
    const plan = (query: string, ...values: unknown[]): string => (db().prepare(`EXPLAIN QUERY PLAN ${query}`).all(...values) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    const ws = { workspace: workspaceId };
    expect(plan(CANDIDATES, { ...ws, from: 0, to: 1 })).toMatch(/tasks_workspace_state[\s\S]*tasks_kind_key[\s\S]*tasks_root/u);
    expect(plan(NEWER_MATCH, { ...ws, kind: "k", root: "r", target: "t", isRoot: 1, title: "", agent: "", step: "", item: 0, goal: "" })).toMatch(/tasks_kind_key[\s\S]*tasks_root/u);
    // The history of a kind is not walked: only its goals that are not over.
    expect(plan(OLDER_WAITING, { root: "r", to: 1 })).toContain("tasks_kind_open");
    for (const query of [plan(UNDER_WAY, 1), plan(PARKED, 1, workspaceId, 0)]) expect(query).toContain("attempts_");
    expect(plan(SPENT_OUT, "[]")).toContain("tasks_root");
    expect(plan(DUE_CHECKPOINTS, 1)).toContain("tasks_needs_you");
    for (const query of [BLOCKED_COUNT, BLOCKED_LISTED]) expect(plan(query)).toContain("tasks_waiting");
    // A walk down a tree, and what is read of many queued attempts, go along the index of each task: none reads a table through.
    expect(plan(QUEUED_UNDER, "t")).toMatch(/tasks_parent[\s\S]*attempts_task/u);
    expect(plan(REPLANNING, { roots: "[]" })).toContain("attempts_task");
    expect(plan(REFUSED, "[]")).toContain("events_subject");
    expect(plan(OPEN_TASKS)).toMatch(/tasks_workspace_state[\s\S]*tool_calls_task/u);
    for (const query of [plan(QUEUED_UNDER, "t"), plan(OPEN_TASKS), plan(REPLANNING, { roots: "[]" })]) expect(query).not.toMatch(/SCAN (t|a|c|e|tasks|attempts|tool_calls|events)\b/u);
    expect(plan(DURATIONS)).toContain("attempts_succeeded");
    // What the runners' attempts reserve, read at every claim: only the attempts under way.
    expect(plan(RESERVED)).toMatch(/attempts USING INDEX attempts_(queue|runner)/u);
    // A cached call is answered, and held against every later effect, along the two indexes made for it.
    expect(plan(CACHED, workspaceId, "k", 0)).toContain("tool_calls_cache");
    expect(plan(CHANGED_SINCE, workspaceId, 0)).toContain("tool_calls_effects");
    expect(plan(FOR_A_PERSON, workspaceId)).toContain("tasks_workspace_state");
    expect(plan(STEERED, "[]")).toContain("events_steered");
    // What a page reads goes along what is open or the newest of a state, never through what ended.
    expect(plan(WAITING, workspaceId)).toContain("tasks_needs_you");
    expect(plan(PRIORITIES_OF, "[]")).toContain("events_steered");
    expect(plan(OPEN_GOALS, workspaceId)).toContain("tasks_workspace_state_created");
    for (const query of [ENDED_GOALS, ENDED_TASKS]) expect(plan(query, workspaceId, 1)).toContain("COVERING INDEX tasks_workspace_finished");
    const list = (state: "needs_you" | "running" | "failed" | null, roots = true): string => plan(listSql({ state, roots, parent: false, oldest: false }), { workspace: workspaceId, search: null, limit: 50 });
    for (const query of [list("failed"), list("failed", false)]) {
      expect(query).toContain("tasks_workspace_state_created");
      expect(query).not.toContain("USE TEMP B-TREE");
    }
    expect(list("needs_you")).toContain("tasks_needs_you");
    expect(list("running")).toContain("tasks_workspace_state_created");
    expect(list("needs_you", false)).toContain("tasks_needs_you");
    expect(list(null)).toContain("tasks_workspace_created");
    // The page after another is read along the same index from the row the cursor names, by a range and not by walking the rows before it; a Play or an agent narrows it.
    const after = (state: "needs_you" | "running" | "failed" | null, oldest = false): string => plan(listSql({ state, roots: true, parent: false, oldest, after: true, play: "is", agent: "none" }), { workspace: workspaceId, at: 1, seq: 1, play: "p", search: null, limit: 51 });
    expect(after(null)).toMatch(/tasks_workspace_created \(workspace_id=\? AND created_at_ms<\?\)/u);
    expect(after(null, true)).toMatch(/tasks_workspace_created \(workspace_id=\? AND created_at_ms>\?\)/u);
    expect(after("failed")).toContain("tasks_workspace_state_created (workspace_id=? AND state=? AND created_at_ms<?)");
    expect(after("running")).toContain("tasks_workspace_state_created");
    expect(after("needs_you")).toContain("tasks_needs_you");
    // The goals that need a person are few and sorted when read; the rest come in the order of their index.
    for (const state of [null, "failed", "running"] as const) expect(after(state)).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    // The questions put to a goal are found by the goal they name, never through the workspace's later history.
    const about = plan(listSql({ state: null, roots: true, parent: false, oldest: false, about: true }), { workspace: workspaceId, about: "t", search: null, limit: 31 });
    expect(about).toContain("tasks_about (workspace_id=? AND <expr>=?)");
    expect(about).not.toContain("USE TEMP B-TREE");
    const long = [plan(LISTED_ATTEMPTS, "t"), plan(LISTED_CHECKS, "t"), plan(LISTED_LINKS, "t"), plan(BEFORE, { cut: 1 })];
    for (const query of long) expect(query).not.toMatch(/SCAN (t|a|c|l|tasks|attempts|checks|artifact_links|events)\b/u);
    expect(plan(EXECUTING)).toContain("tool_calls_unfinished");
    expect(plan(OPEN_WAITS, workspaceId)).toContain("tool_calls_waiting");
    expect(plan("SELECT COALESCE(SUM(COALESCE(settled_micro_usd, MAX(reserved_micro_usd, metered_micro_usd))), 0) FROM usage WHERE workspace_id=? AND day=?", workspaceId, "2026-01-01")).toContain("COVERING INDEX usage_workspace_day");
    expect(plan("SELECT * FROM approvals WHERE attempt_id=? AND state='pending'", "a")).toContain("approvals_attempt");
    expect(plan("SELECT * FROM approvals WHERE state='pending' AND expires_at_ms<=?", 1)).toContain("approvals_pending");
    expect(plan("SELECT * FROM tool_calls WHERE approval_id=?", "a")).toContain("tool_calls_approval");
    expect(plan("SELECT 1 FROM attempts WHERE working_copy = ?", "d")).toContain("attempts_working_copy");
    expect(plan("SELECT kind, state, COUNT(*) FROM attempts WHERE created_at_ms >= ? GROUP BY kind, state", 1)).toContain("attempts_created");
    expect(plan("SELECT 1 FROM artifact_links WHERE workspace_id=? ORDER BY created_at_ms DESC LIMIT 5", workspaceId)).toContain("artifact_links_workspace");
  });
});
