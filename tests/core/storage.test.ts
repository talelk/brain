import { MEGABYTE, type JobOffer } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tx } from "../../apps/governor/src/db";
import { settle } from "../../apps/governor/src/tasks/orchestrator";
import { GOAL_BYTES } from "../../apps/governor/src/tasks/storage";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/** The storage of a goal (docs/model.md, "The limits of a goal"): an upload there is no room for is refused, and the goal waits until an admin gives it more. */
let harness: Harness;
let member: Client;
let driver: Driver;
let workspaceId: string;
const play = 'title = "Collect"\n[[step]]\nid = "one"\nagent = "dev"\ngoal = "Collect."\n[[step]]\nid = "two"\nagent = "dev"\nafter = ["one"]\ngoal = "Collect more."\n';
const file = (letter: string): string => letter.repeat(Math.round(0.6 * MEGABYTE));

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Storage", { agents: { dev: {} }, brain: "[limits]\ngoal_storage_mb = 1\n", plays: { collect: play } }));
  member = await harness.member(workspaceId, "sam@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

const task = (taskId: string) => getTask(harness.admin, workspaceId, taskId);
const named = async (taskId: string, id: string) => task(step(await task(taskId), id).id);
const claim = async (): Promise<JobOffer> => { const offer = await driver.claim(); expect(offer).not.toBeNull(); await driver.ack(offer!); return offer!; };
const refused = (turn: Turn, name: string, content: string, kind: "output" | "session" = "output") => turn.upload(name, content, kind).then(() => "kept", (error: Error) => error.message);

describe("a goal with no room left", () => {
  it("is refused the upload in words, waits at a checkpoint for storage, and goes on once an admin raises its limit", async () => {
    const taskId = (await member.command("task.create", { workspaceId, play: "collect" })).taskId;
    let said = "";
    driver.script({
      dev: async (turn) => {
        await turn.upload("a.bin", file("a"));
        // The same bytes again cost nothing.
        await turn.upload("a-copy.bin", file("a"));
        said = await refused(turn, "b.bin", file("b"));
        return { outcome: "failed", result: "", failure: { reason: "limit", cause: "budget", detail: said, infrastructure: false, limit: { name: "storage", value: 0, used: null } } };
      },
    });
    await driver.step();
    expect(said).toMatch(/409.*STORAGE_LIMIT.*no storage left for this file: its files take 0.6 MB of 1 MB \(goal_storage_mb in brain.toml\)/u);
    const waiting = await named(taskId, "one");
    expect(waiting).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget", limit: "storage", until: null, value: MEGABYTE, used: Math.round(0.6 * MEGABYTE) } });
    expect(waiting.attempts[0]?.failure?.limit).toEqual({ name: "storage", value: MEGABYTE, used: Math.round(0.6 * MEGABYTE) });
    expect((await task(taskId)).progress?.storage).toEqual({ bytes: Math.round(0.6 * MEGABYTE), limitBytes: MEGABYTE });
    expect(await driver.claim()).toBeNull();

    await expect(member.command("task.checkpoint", { workspaceId, taskId: waiting.id })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("add at least 1 MB") as string });
    await expect(member.command("task.checkpoint", { workspaceId, taskId: waiting.id, raise: { storageMb: 1 } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(harness.admin.command("task.checkpoint", { workspaceId, taskId: waiting.id, raise: { tokens: 1000 } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await harness.admin.command("task.checkpoint", { workspaceId, taskId: waiting.id, raise: { storageMb: 2 } });
    driver.script({ dev: () => ({ result: "Collected.", files: { "b.bin": file("b") } }) });
    await driver.drain();
    expect([(await task(taskId)).state, (await task(taskId)).progress?.storage.limitBytes]).toEqual(["done", 3 * MEGABYTE]);
  });

  it("lets an attempt end that only finds no room for its session, then waits, and goes on once the file allows it", async () => {
    const taskId = (await member.command("task.create", { workspaceId, play: "collect" })).taskId;
    let said = "";
    driver.script({
      dev: async (turn) => {
        await turn.upload("a.bin", file("c"));
        said = await refused(turn, "session.jsonl", file("s"), "session");
        return "Collected without a session.";
      },
    });
    const offer = await claim();
    await driver.finish(offer);
    expect(said).toContain("STORAGE_LIMIT");
    // The attempt's work is kept; nothing more of the goal starts, its check included.
    const held = await named(taskId, "one");
    expect([held.attempts.map((one) => [one.kind, one.state]), held.state, held.needs]).toEqual([[["work", "succeeded"], ["check", "queued"]], "needs_you", expect.objectContaining({ limit: "storage" }) as unknown]);
    expect(await driver.claim()).toBeNull();
    // An admin raises it in the file: the goal goes on by itself.
    const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: content.replace("goal_storage_mb = 1", "goal_storage_mb = 0") }] });
    tx(harness.governor.gov.db, () => settle(harness.governor.gov, workspaceId));
    driver.script({ dev: () => ({ result: "More.", files: { "d.bin": file("d") } }) });
    await driver.drain();
    expect([(await task(taskId)).state, (await task(taskId)).progress?.storage.limitBytes]).toEqual(["done", null]);
  });

  it("waits again when the room it was given has none for the next file, and never runs again by itself for that", async () => {
    const limit = async (mb: number): Promise<void> => {
      const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
      await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: content.replace(/goal_storage_mb = \d+/u, `goal_storage_mb = ${mb}`) }] });
      tx(harness.governor.gov.db, () => settle(harness.governor.gov, workspaceId));
    };
    await limit(1);
    const taskId = (await member.command("task.create", { workspaceId, play: "collect" })).taskId;
    let size = 0.5;
    driver.script({
      dev: async (turn) => {
        await turn.upload("a.bin", file("e"));
        // The large file is refused first, then a small one: room for the small one alone is not room to go on.
        const said = await refused(turn, "big.bin", "f".repeat(Math.round(size * MEGABYTE)));
        await refused(turn, "small.bin", "g".repeat(Math.round(0.45 * MEGABYTE)));
        return { outcome: "failed", result: "", failure: { reason: "limit", cause: "budget", detail: said, infrastructure: false, limit: { name: "storage", value: 0, used: null } } };
      },
    });
    await driver.step();
    expect((await named(taskId, "one")).needs).toMatchObject({ kind: "checkpoint", limit: "storage" });
    // More room in the file lets the goal go on; the next run keeps a file the new room has no place for.
    size = 1.6;
    await limit(2);
    await driver.step();
    const held = await named(taskId, "one");
    expect([held.needs, held.attempts.length]).toEqual([expect.objectContaining({ kind: "checkpoint", limit: "storage", value: 2 * MEGABYTE }) as unknown, 2]);
    expect(await driver.claim()).toBeNull();
    await member.command("task.stop", { workspaceId, taskId });
  });

  it("is counted along the tasks of one goal and their links", () => {
    const plan = (harness.governor.gov.db.prepare(`EXPLAIN QUERY PLAN ${GOAL_BYTES}`).all("t_x") as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    expect(plan).toContain("tasks_root");
    expect(plan).toContain("artifact_links_task");
    expect(plan).not.toMatch(/SCAN (a|l|t|artifacts|artifact_links|tasks)\b/u);
  });
});
