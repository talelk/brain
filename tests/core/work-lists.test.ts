import { BRIEF_LEAVES_OUT } from "@brain/contracts";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listSql } from "../../apps/governor/src/tasks/handlers";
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
      const plan = harness.governor.gov.db.prepare(`EXPLAIN QUERY PLAN ${listSql({ state: null, roots: true, parent: false, oldest })}`).all({ workspace: mine, before: null, search: null, limit: 50 }) as Array<{ detail: string }>;
      expect(plan[0]?.detail).toContain("USING INDEX tasks_workspace_created (workspace_id=?)");
      expect(plan.some((row) => row.detail.includes("USE TEMP B-TREE"))).toBe(false);
    }
  });
});

describe("what a page is sent", () => {
  it("leaves the files' contents out of a workspace's brief view, and compresses an answer larger than a packet for a caller that takes it", async () => {
    const full = await member.query("workspace.get", { workspaceId: mine });
    const brief = await member.query("workspace.get", { workspaceId: mine, view: "brief" });
    expect(Object.keys(full.snapshot).filter((part) => !(part in brief.snapshot)).sort()).toEqual([...BRIEF_LEAVES_OUT].filter((part) => part in full.snapshot).sort());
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
