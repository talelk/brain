import { existsSync } from "node:fs";
import type { Digest } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { casPath } from "../../apps/governor/src/trust/artifacts";
import { forgetEnded, TO_EXPIRE, TO_FORGET } from "../../apps/governor/src/trust/retention";
import type { Store } from "../../apps/store/src/store";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { startCoreStore } from "./store";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/**
 * Retention (docs/model.md, "How long Brain keeps what is large"): a goal that ended forgets its bytes after `bytes_days` but for its proof
 * and what the proof lists, which go after `proof_days` unless a person keeps them; the record stays.
 */
const DAY = 86_400_000;
const clock = testClock();
const asked: string[] = [];
let harness: Harness;
let store: Store & { readonly port: number };
let driver: Driver;
let member: Client;
let workspaceId: string;
let blocked = false;
const play = 'title = "One"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Write the report."\n';

beforeAll(async () => {
  store = await startCoreStore(() => harness);
  harness = await createHarness({
    clock, storeUrl: `http://127.0.0.1:${store.port}`,
    fetch: (input, init) => { asked.push(`${init?.method ?? "GET"} ${String(input)}`); return blocked ? Promise.reject(new Error("the store is down")) : fetch(input, init); },
  });
  ({ workspaceId } = await makeWorkspace(harness, "Keep", { agents: { dev: {}, other: {} }, plays: { one: play } }));
  member = await harness.member(workspaceId, "ann@example.com", "member");
  driver = await enrolRunner(harness, {
    checker: () => pass(),
    dev: async (turn) => {
      await turn.event({ kind: "text", channel: "assistant", text: `Writing the report of ${turn.offer.attemptId}.` });
      await turn.upload("run.log", `a log of ${turn.offer.attemptId}`, "log");
      return { result: "Wrote the report.", files: { "report.md": `# Report ${turn.offer.attemptId}\n` }, patch: `diff --git a/x b/x\n+${turn.offer.attemptId}\n` };
    },
  });
});
afterAll(async () => {
  harness.close();
  await store.close();
});

const db = () => harness.governor.gov.db;
const count = (sql: string, ...values: unknown[]): number => (db().prepare(sql).get(...values) as { n: number }).n;
const links = (taskId: string) => db().prepare("SELECT l.name, l.kind, l.digest FROM artifact_links l JOIN tasks t ON t.id=l.task_id WHERE t.root_id=? ORDER BY l.id").all(taskId) as Array<{ name: string; kind: string; digest: Digest }>;
const events = (taskId: string) => count("SELECT COUNT(*) AS n FROM attempt_events WHERE attempt_id IN (SELECT a.id FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE t.root_id=?)", taskId);
const said = (type: string, taskId: string) => count("SELECT COUNT(*) AS n FROM events WHERE type=? AND subject=?", type, `task:${taskId}`);
const on = (digest: Digest) => existsSync(casPath(harness.governor.gov.dataDir, digest));
const task = (taskId: string) => getTask(harness.admin, workspaceId, taskId);
const run = async (): Promise<string> => {
  const { taskId } = await member.command("task.create", { workspaceId, play: "one" });
  await driver.drain();
  expect((await task(taskId)).state).toBe("done");
  return taskId;
};
const forget = () => forgetEnded(harness.governor.gov);
/** Sessions end after a while: the people are signed in again after the clock moved far. */
const later = async (ms: number): Promise<void> => { clock.advance(ms); member = await harness.signIn("ann@example.com"); };

describe("retention", () => {
  it("forgets at bytes_days everything but the proof and what it lists, and at proof_days those too; the record stays", async () => {
    const taskId = await run();
    const before = links(taskId);
    const logDigest = before.find((link) => link.kind === "log")!.digest;
    const listed = before.filter((link) => link.kind === "proven").map((link) => link.digest);
    const done = await task(taskId);
    expect(listed.sort()).toEqual([...done.artifacts.filter((one) => one.kind !== "log").map((one) => one.digest)].sort());
    expect([events(taskId) > 0, before.every((link) => on(link.digest))]).toEqual([true, true]);

    // Not yet a week: nothing is forgotten.
    await later(7 * DAY - 60_000);
    expect(await forget()).toBe(0);
    // A goal still open a week later is never touched.
    const open = (await member.command("task.create", { workspaceId, play: "one" })).taskId;
    await later(120_000);
    // The git store is down: nothing is half forgotten, and the goal is tried again.
    blocked = true;
    expect(await forget()).toBe(0);
    expect(links(taskId)).toHaveLength(before.length);
    blocked = false;
    expect(await forget()).toBe(1);
    expect(asked.filter((line) => line.startsWith("DELETE ")).at(-1)).toBe(`DELETE http://127.0.0.1:${store.port}/${workspaceId}/_goals/${taskId}`);
    expect([events(taskId), on(logDigest), listed.every(on)]).toEqual([0, false, true]);
    expect(links(taskId).filter((link) => link.kind === "log")).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM attempts WHERE working_copy IS NOT NULL AND task_id IN (SELECT id FROM tasks WHERE root_id=?)", taskId)).toBe(0);
    const kept = await task(taskId);
    expect([kept.state, kept.result, kept.checks.length > 0, kept.proof?.forgotten, kept.proof?.summary?.state, kept.progress?.evidence]).toEqual(["done", done.result, true, false, "done", done.progress?.evidence]);
    expect(kept.artifacts.map((one) => one.name).sort()).toEqual(["report.md", "working-copy.patch"]);
    expect((await harness.admin.fetch(`/v1/artifacts/${encodeURIComponent(kept.proof!.files.markdown)}`)).status).toBe(200);
    expect((await harness.admin.query("health", { workspaceId })).proofBytes).toBeGreaterThan(0);
    // Forgotten once: the next look finds nothing more.
    expect([await forget(), said("retention.forgot", taskId)]).toEqual([0, 1]);
    expect((await task(open)).state).not.toBe("done");

    await later(358 * DAY);
    await forget();
    expect([said("retention.expired", taskId), links(taskId), listed.some(on), on(kept.proof!.files.json)]).toEqual([1, [], false, false]);
    const gone = await task(taskId);
    expect([gone.result, gone.artifacts, gone.proof?.forgotten, gone.proof?.summary]).toEqual([done.result, [], true, null]);
    expect((await harness.admin.query("audit.verify", {})).ok).toBe(true);
    await member.command("task.stop", { workspaceId, taskId: open });
  });

  it("keeps the proof of a goal while a person says so, and says it in the audit log as task.kept", async () => {
    await later(0);
    const taskId = await run();
    await member.command("task.steer", { workspaceId, taskId, keep: true });
    expect([said("task.kept", taskId), said("task.steered", taskId)]).toEqual([1, 0]);
    await expect(member.command("task.steer", { workspaceId, taskId, priority: "high" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(member.command("task.steer", { workspaceId, taskId: (await task(taskId)).subtasks[0]!.id, keep: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await later(8 * DAY);
    await forget();
    await later(400 * DAY);
    await forget();
    const kept = await task(taskId);
    expect([said("retention.forgot", taskId), said("retention.expired", taskId), kept.proof?.keep, kept.proof?.proofUntil, kept.proof?.forgotten]).toEqual([1, 0, true, null, false]);
    await member.command("task.steer", { workspaceId, taskId, keep: false });
    await forget();
    expect(said("retention.expired", taskId)).toBe(1);
    await expect(member.command("task.steer", { workspaceId, taskId, keep: true })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("follows the workspace's [retention] as it is now, 0 keeping for good, and forgets again what a revived goal produced", async () => {
    await later(0);
    const brain = async (retention: string): Promise<void> => {
      const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
      await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${content.replace(/\n\[retention\][^[]*/u, "")}\n[retention]\n${retention}\n` }] });
    };
    await brain("bytes_days = 0");
    const taskId = await run();
    await later(1000 * DAY);
    expect([await forget(), (await task(taskId)).proof?.bytesUntil, (await task(taskId)).proof?.proofUntil]).toEqual([0, null, null]);
    await brain("bytes_days = 30\nproof_days = 10");
    await later(0);
    // The proof is never forgotten before the rest: both are due at 30 days, long past.
    await forget();
    expect([said("retention.forgot", taskId), said("retention.expired", taskId)]).toEqual([1, 1]);
    await brain("bytes_days = 7");
    await later(0);
    const again = await run();
    await later(8 * DAY);
    await forget();
    await member.command("task.stop", { workspaceId, taskId: again }).catch(() => undefined);
    db().prepare("UPDATE tasks SET state='failed' WHERE id IN (SELECT id FROM tasks WHERE root_id=?)").run(again);
    await member.command("task.retry", { workspaceId, taskId: again });
    await driver.drain();
    expect((await task(again)).state).toBe("done");
    await later(8 * DAY);
    await forget();
    expect([said("task.proved", again), said("retention.forgot", again)]).toEqual([2, 2]);
  });

  it("refuses to try again a goal whose changes it forgot, which would go on without them", async () => {
    await later(0);
    driver.script({ dev: () => ({ result: "Changed the shop.", patch: "diff --git a/y b/y\n+y\n", stateCommits: { shop: "a".repeat(40) } }) });
    const taskId = (await member.command("task.create", { workspaceId, play: "one" })).taskId;
    await driver.step();
    await member.command("task.stop", { workspaceId, taskId });
    // While nothing is forgotten, it is taken up again; stopped once more, it is forgotten a week later.
    await member.command("task.retry", { workspaceId, taskId });
    await member.command("task.stop", { workspaceId, taskId });
    await later(8 * DAY);
    await forget();
    expect(said("retention.forgot", taskId)).toBe(1);
    await expect(member.command("task.retry", { workspaceId, taskId })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("changes to the projects were forgotten") as string });
    expect((await task(taskId)).state).toBe("stopped");
    // Handing a goal that is one agent's work to another would revive it the same way, so it is refused for the same reason.
    db().prepare("UPDATE tasks SET parent_id=NULL WHERE parent_id=?").run(taskId);
    db().prepare("UPDATE tasks SET agent='dev' WHERE id=?").run(taskId);
    await expect(member.command("task.edit", { workspaceId, taskId, changes: [{ op: "change", id: taskId, agent: "other" }] })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("changes to the projects were forgotten") as string });
    expect((await task(taskId)).handover).toBeNull();
  });

  it("keeps every file a proof is about, those its document leaves out too, also after the goal ends again", async () => {
    await later(0);
    const files = Object.fromEntries(Array.from({ length: 203 }, (_, at) => [`f${at}.txt`, `file ${at}`]));
    driver.script({ dev: () => ({ result: "Saved them all.", files }) });
    const taskId = await run();
    const outputs = () => links(taskId).filter((link) => link.kind === "output").length;
    expect([outputs(), new Set(links(taskId).filter((link) => link.kind === "proven").map((link) => link.digest)).size]).toEqual([203, 203]);
    // Brought back and ended again with the same record: what was proven before stays proven.
    db().prepare("UPDATE tasks SET state='failed' WHERE id=?").run(taskId);
    await member.command("task.retry", { workspaceId, taskId });
    expect(said("task.proved", taskId)).toBe(2);
    await later(8 * DAY);
    await forget();
    expect([outputs(), links(taskId).filter((link) => link.kind === "proven").every((link) => on(link.digest))]).toEqual([203, true]);
  });

  it("finds what is due along the finished tasks of one workspace and the events of one task", () => {
    for (const query of [TO_FORGET, TO_EXPIRE]) {
      const plan = (db().prepare(`EXPLAIN QUERY PLAN ${query}`).all({ workspace: workspaceId, before: clock.nowMs(), at: 0, id: "" }) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
      expect(plan).toContain("INDEX tasks_finished_roots (workspace_id=? AND (finished_at_ms,id)>(?,?)");
      expect(plan).toContain("events_subject");
      expect(plan).not.toMatch(/SCAN (e|p|k|events|tasks)\b/u);
    }
  });
});
