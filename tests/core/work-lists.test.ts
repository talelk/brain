import { APART } from "@brain/contracts";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listSql } from "../../apps/governor/src/tasks/goals";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { makeWorkspace, pass } from "./work";

/** Work across workspaces (docs/model.md, "Where things are in the app"; docs/architecture.md section 4): `tasks.list` and a goal's chain. */
let harness: Harness;
let driver: Driver;
let member: Client;
let mine: string;
let hidden: string;
let open: string;

const plays = {
  checked: 'title = "Checked"\n[[step]]\nid = "write"\nagent = "writer"\ngoal = "Write."\nreview_by = "checker"\n',
  chain: 'title = "Chain"\n[[step]]\nid = "write"\nagent = "writer"\ngoal = "Write."\noutputs = { long = { type = "boolean", required = true } }\n[[step]]\nid = "trim"\nagent = "writer"\nafter = ["write"]\nwhen = "steps.write.result.long == true"\ngoal = "Trim."\n[[step]]\nid = "sign"\nagent = "writer"\nafter = ["trim"]\ngoal = "Sign."\napprove = true\n[[step]]\nid = "ship"\nagent = "writer"\nafter = ["sign"]\ngoal = "Ship."\n',
};

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId: mine } = await makeWorkspace(harness, "Mine", { agents: { writer: {} }, plays }));
  ({ workspaceId: hidden } = await makeWorkspace(harness, "Hidden", { agents: { writer: {} }, plays }));
  ({ workspaceId: open } = await makeWorkspace(harness, "Open", { brain: 'visibility = "public"\n', agents: { writer: {} }, plays }));
  member = await harness.member(mine, "max@example.com", "member");
  driver = await enrolRunner(harness, { writer: ({ offer }) => (offer.task.goal.includes("Write.") ? { output: { long: false } } : "Written."), checker: () => pass() });
});
afterAll(() => harness.close());

describe("tasks.list", () => {
  it("without a workspace lists the newest goals of every workspace the person sees, and of no other", async () => {
    const first = (await harness.admin.command("task.create", { workspaceId: mine, play: "checked", title: "First" })).taskId;
    const secret = (await harness.admin.command("task.create", { workspaceId: hidden, play: "checked", title: "Secret" })).taskId;
    const second = (await harness.admin.command("task.create", { workspaceId: open, play: "checked", title: "Second" })).taskId;
    const third = (await member.command("task.create", { workspaceId: mine, play: "checked", title: "Third" })).taskId;

    const seen = (await member.query("tasks.list", { rootsOnly: true })).tasks;
    expect(seen.map((task) => task.id)).toEqual([third, second, first]);
    expect((await member.query("tasks.list", { rootsOnly: true, limit: 2 })).tasks.map((task) => task.id)).toEqual([third, second]);
    expect((await member.query("tasks.list", { rootsOnly: true, search: "seco" })).tasks.map((task) => task.id)).toEqual([second]);
    expect((await member.query("tasks.list", { rootsOnly: true, search: "Secret" })).tasks).toEqual([]);
    // The instance admin sees every workspace.
    expect((await harness.admin.query("tasks.list", { rootsOnly: true })).tasks.map((task) => task.id)).toContain(secret);

    await expect(member.query("tasks.list", { workspaceId: hidden })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await member.query("tasks.list", { workspaceId: open, rootsOnly: true })).tasks.map((task) => task.id)).toEqual([second]);
    await expect(harness.anonymous.query("tasks.list", {})).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(harness.anonymous.query("tasks.list", { workspaceId: open })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("holds a token to its own workspace, with or without naming it", async () => {
    const made = await harness.admin.command("token.create", { workspaceId: mine, name: "pipeline", role: "viewer" });
    const ask = async (input: object): Promise<{ output?: { tasks: Array<{ workspaceId: string }> }; error?: { code: string } }> =>
      (await harness.anonymous.fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.token}` }, body: JSON.stringify({ type: "tasks.list", input }) })).json() as never;
    const all = await ask({ rootsOnly: true });
    expect(new Set(all.output?.tasks.map((task) => task.workspaceId))).toEqual(new Set([mine]));
    expect((await ask({ workspaceId: open })).error?.code).toBe("NOT_FOUND");
  });

  it("gives each goal its chain, green only where a check passed: a skipped step is done, not verified", async () => {
    await driver.drain();
    const checked = (await member.query("tasks.list", { workspaceId: mine, rootsOnly: true, search: "Third" })).tasks[0];
    expect(checked).toMatchObject({ state: "done", links: ["verified"] });
    const { taskId } = await member.command("task.create", { workspaceId: mine, play: "chain" });
    await driver.drain();
    const chain = (await member.query("tasks.list", { workspaceId: mine, rootsOnly: true, limit: 1 })).tasks[0];
    expect(chain).toMatchObject({ id: taskId, links: ["verified", "done", "needs_you", "waiting"] });
    // Home's lists carry the same chains, and a sub-task has none.
    expect((await member.query("tasks.list", { workspaceId: mine, rootsOnly: true })).tasks.find((task) => task.title === "Third")?.links).toEqual(["verified"]);
    expect((await member.query("tasks.list", { workspaceId: mine, parentId: taskId })).tasks.every((task) => task.links === undefined)).toBe(true);
  });

  it("answers the oldest when asked, from the oldest end of every workspace rather than the newest rows turned over", async () => {
    const newest = (await member.query("tasks.list", { rootsOnly: true, limit: 200 })).tasks.map((task) => task.id);
    expect(newest.length).toBeGreaterThan(2);
    expect((await member.query("tasks.list", { rootsOnly: true, order: "oldest", limit: 2 })).tasks.map((task) => task.id)).toEqual([...newest].reverse().slice(0, 2));
  });

  it("reads either end of a workspace along its index", () => {
    for (const oldest of [false, true]) {
      const plan = harness.governor.gov.db.prepare(`EXPLAIN QUERY PLAN ${listSql({ state: null, roots: true, parent: false, oldest })}`).all({ workspace: mine, search: null, limit: 50 }) as Array<{ detail: string }>;
      expect(plan[0]?.detail).toContain("USING INDEX tasks_workspace_created (workspace_id=?)");
      expect(plan.some((row) => row.detail.includes("USE TEMP B-TREE"))).toBe(false);
    }
  });
});

describe("goals read a page at a time", () => {
  let paged: string;
  const admin = (): Client => harness.admin;
  /** Every page of a question, from the first to the one that says there is no next. */
  const walk = async (input: Record<string, unknown>, limit = 2): Promise<Array<{ id: string; state: string; play: string | null; waitingForYou: number }>> => {
    const found: Array<{ id: string; state: string; play: string | null; waitingForYou: number }> = [];
    for (let cursor: string | undefined, round = 0; round < 50; round += 1) {
      const page = await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit, ...input, ...(cursor ? { cursor } : {}) } as never);
      found.push(...page.tasks);
      if (page.next === null) return found;
      cursor = page.next;
    }
    throw new Error("a list that does not end");
  };
  const shown = (task: { state: string; waitingForYou: number }): string => (task.state === "needs_you" || task.waitingForYou > 0 ? "needs_you" : task.state);

  beforeAll(async () => {
    ({ workspaceId: paged } = await makeWorkspace(harness, "Paged", { agents: { writer: {}, planner: {} }, plays }));
    for (const title of ["One", "Two", "Three"]) await admin().command("task.create", { workspaceId: paged, play: "checked", title });
    await admin().command("task.create", { workspaceId: paged, play: "chain", title: "Signed" });
    await admin().command("task.create", { workspaceId: paged, play: "chain", title: "Signed again" });
    await driver.drain();
    await admin().command("task.create", { workspaceId: paged, goal: "Say hello in words.", title: "Typed" });
    for (const title of ["Stopped one", "Stopped two"]) await admin().command("task.stop", { workspaceId: paged, taskId: (await admin().command("task.create", { workspaceId: paged, play: "checked", title })).taskId });
    await admin().command("task.create", { workspaceId: paged, play: "checked", title: "Not yet" });
  });

  it("walks every goal once by the cursor, newest first or oldest first, whatever the size of a page", async () => {
    const all = (await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit: 200 })).tasks.map((task) => task.id);
    expect(all).toHaveLength(9);
    for (const limit of [1, 2, 4, 9, 10]) expect((await walk({}, limit)).map((task) => task.id)).toEqual(all);
    expect((await walk({ order: "oldest" })).map((task) => task.id)).toEqual([...all].reverse());
    const last = await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit: 9 });
    expect(last.next).toBeNull();
    expect((await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit: 8 })).next).toEqual(expect.stringMatching(/^\d+\.\d+\.$/u));
    await expect(admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, cursor: "later" } as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("counts each state exactly as its list does, and says how many goals the filters leave", async () => {
    const page = await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit: 1, counts: ["state"] });
    const counts = page.counts?.state ?? {};
    expect(counts).toMatchObject({ needs_you: 2, stopped: 2, running: 2 });
    expect(page.total).toBe(9);
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(9);
    for (const state of ["waiting", "ready", "running", "needs_you", "done", "failed", "stopped"] as const) {
      expect((await walk({ state })).length, state).toBe(counts[state] ?? 0);
      expect((await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, state, limit: 1, counts: ["state"] })).total, state).toBe(counts[state] ?? 0);
    }
    // A word narrows every count; a Play narrows the states and not the Plays.
    const narrow = await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, search: "Signed", limit: 1, counts: ["state", "play"] });
    expect([narrow.total, narrow.counts?.state, narrow.counts?.play]).toEqual([2, { needs_you: 2 }, { chain: 2 }]);
    const play = await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, play: "checked", limit: 1, counts: ["state", "play"] });
    expect(play.total).toBe(6);
    expect(play.counts?.play).toMatchObject({ checked: 6, chain: 2, "": 1 });
    // Goals of no Play are the empty name; a goal is counted for its first step's agent, and one with no step for none.
    expect((await walk({ play: "" })).map((task) => task.play)).toEqual([null]);
    const agents = (await admin().query("tasks.list", { workspaceId: paged, rootsOnly: true, limit: 1, counts: ["agent"] })).counts?.agent ?? {};
    expect(agents["writer"]).toBe((await walk({ agent: "writer" })).length);
    expect((agents["writer"] ?? 0) + (agents[""] ?? 0)).toBe(9);
  });

  it("lists by group in the order a person is served, across pages, and counts each group", async () => {
    const byState = await walk({ group: "state" });
    const order = ["needs_you", "failed", "running", "ready", "waiting", "stopped", "done"];
    const ranks = byState.map((task) => order.indexOf(shown(task)));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(byState.map((task) => task.id)).size).toBe(9);
    expect(byState.slice(0, 2).map(shown)).toEqual(["needs_you", "needs_you"]);
    const byPlay = await walk({ group: "play" });
    expect(byPlay.map((task) => task.play ?? "")).toEqual(["chain", "chain", "checked", "checked", "checked", "checked", "checked", "checked", ""]);
    expect(new Set(byPlay.map((task) => task.id)).size).toBe(9);
    const byAgent = await walk({ group: "agent" }, 3);
    expect(byAgent).toHaveLength(9);
    // A group narrowed by its own filter is one group; oldest first reads each group from its oldest.
    expect((await walk({ group: "state", state: "stopped" })).map((task) => task.state)).toEqual(["stopped", "stopped"]);
    const oldest = await walk({ group: "play", order: "oldest" });
    expect(oldest.map((task) => task.play ?? "")).toEqual(byPlay.map((task) => task.play ?? ""));
    expect(oldest.slice(0, 2).map((task) => task.id)).toEqual(byPlay.slice(0, 2).map((task) => task.id).reverse());
    await expect(admin().query("tasks.list", { workspaceId: paged, group: "state" } as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("what a page is sent", () => {
  it("never sends the memory entries, documents and definitions of a workspace, gives each tool of a brief view only as far as a tool brief, and compresses an answer larger than a packet for a caller that takes it", async () => {
    const full = await member.query("workspace.get", { workspaceId: mine });
    const brief = await member.query("workspace.get", { workspaceId: mine, view: "brief" });
    for (const part of APART) expect(full.snapshot).not.toHaveProperty(part);
    expect(Object.keys(brief.snapshot).sort()).toEqual(Object.keys(full.snapshot).sort());
    expect(Object.keys(brief.snapshot.tools)).toEqual(Object.keys(full.snapshot.tools));
    for (const tool of Object.values(brief.snapshot.tools)) expect(Object.keys(tool).every((key) => ["effect", "runs", "source"].includes(key))).toBe(true);
    expect(JSON.stringify(brief).length).toBeLessThan(JSON.stringify(full).length);
    expect([brief.snapshot.agents, brief.snapshot.plays, brief.snapshot.models, brief.commit]).toEqual([full.snapshot.agents, full.snapshot.plays, full.snapshot.models, full.commit]);

    const asked = (accept: string, input: object) => member.fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json", "accept-encoding": accept }, body: JSON.stringify({ type: "workspace.get", input }) });
    for (const [accept, encoding, read] of [["br, gzip", "br", brotliDecompressSync], ["gzip", "gzip", gunzipSync]] as const) {
      const response = await asked(accept, { workspaceId: mine });
      expect(response.headers.get("content-encoding")).toBe(encoding);
      expect((JSON.parse(read(Buffer.from(await response.arrayBuffer())).toString("utf8")) as { output: unknown }).output).toEqual(full);
    }
    expect((await asked("identity", { workspaceId: mine })).headers.get("content-encoding")).toBeNull();
    // An answer that fits a packet goes as it is.
    expect((await member.fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json", "accept-encoding": "br" }, body: JSON.stringify({ type: "setup.status", input: {} }) })).headers.get("content-encoding")).toBeNull();
  });
});
