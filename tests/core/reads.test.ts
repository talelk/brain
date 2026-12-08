import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The harness first: it loads the Governor in the order the Governor loads itself.
import { createHarness, type Client, type Harness } from "./harness";
import { visibleWorkspaces } from "../../apps/governor/src/access";
import { tx } from "../../apps/governor/src/db";
import { prepareQuery } from "../../apps/governor/src/dispatch";
import { LISTED } from "../../apps/governor/src/tasks/record";
import { seed, seedLongGoal } from "../../scripts/bench/seed";
import { makeWorkspace, testClock } from "./work";

/**
 * What keeps a page's reads small and its answers true (docs/architecture.md sections 4 and 5): a long goal is listed up to a bound, large
 * results are shown from their start, and a page that holds an answer is told "unchanged" only while nothing it was read from changed.
 */
const clock = testClock();
let harness: Harness;
let workspaceId: string;
let otherId: string;
let member: Client;
let person: string;
const gov = () => harness.governor.gov;
const db = () => gov().db;

beforeAll(async () => {
  harness = await createHarness({ clock });
  workspaceId = (await makeWorkspace(harness, "Reads", { agents: { dev: {}, planner: {} } })).workspaceId;
  otherId = (await makeWorkspace(harness, "Elsewhere", { agents: { dev: {}, planner: {} } })).workspaceId;
  member = await harness.member(workspaceId, "kim@example.com", "member");
  person = (await member.query("me", {})).user!.id;
});
afterAll(() => harness.close());

describe("a long goal", () => {
  it("is listed up to a bound for each list, with the newest, what the page needs to read it as it stands, and a count of the rest", async () => {
    const goal = seedLongGoal(gov(), { workspaceId, person, agent: "dev" }, LISTED.attempts + 150);
    const runs = LISTED.attempts + 150;
    // An old call whose outcome is unknown stays listed, however many came after it.
    const oldest = db().prepare("SELECT c.id FROM tool_calls c JOIN tasks t ON t.id = c.task_id WHERE t.root_id=? ORDER BY c.rowid LIMIT 1").get(goal) as { id: string };
    db().prepare("UPDATE tool_calls SET effect='write', outcome='failed', output_json=json('{\"unknown\":true}') WHERE id=?").run(oldest.id);
    const full = await member.query("task.get", { workspaceId, taskId: goal });
    expect([full.attempts.length, full.checks.length, full.notes.length, full.artifacts.length]).toEqual([LISTED.attempts, LISTED.checks, LISTED.notes, LISTED.artifacts]);
    expect([full.toolCalls.length, full.toolCalls[0]?.id, full.toolCallCount, full.unknownCalls.map((call) => call.id)]).toEqual([LISTED.toolCalls + 1, oldest.id, runs * 3, [oldest.id]]);
    const step = full.subtasks[0]!.id;
    expect(full.omitted).toEqual({ attempts: 150, checks: 150, toolCalls: runs * 3 - LISTED.toolCalls - 1, callsBefore: expect.any(String), approvals: 0, notes: runs - LISTED.notes, artifacts: 150, activeMs: 150 * 50_000, runsOf: { [step]: { all: 150, work: 150 } } });
    // The newest of each list are the ones listed, and what the goal found and used counts every run.
    expect([full.notes.at(-1)?.text, full.artifacts.at(-1)?.name, full.progress?.evidence, full.usage.inputTokens]).toEqual([`Seeded note ${runs - 1}.`, `part-${runs - 1}.txt`, runs * 20, runs * 5000]);
    const summary = await member.query("task.get", { workspaceId, taskId: goal, view: "summary" });
    expect([summary.toolCalls, summary.toolCallCount, summary.unknownCalls.length, summary.omitted?.toolCalls]).toEqual([[], runs * 3, 1, 0]);
  }, 60_000);

  it("leaves nothing out of a short one", async () => {
    const goal = seedLongGoal(gov(), { workspaceId, person, agent: "dev" }, 3);
    const read = await member.query("task.get", { workspaceId, taskId: goal });
    expect([read.attempts.length, read.omitted]).toEqual([3, undefined]);
  });
});

/** One query over HTTP with the name of the answer a page holds, if it holds one. */
async function ask(client: Client, type: string, input: object, have?: string): Promise<{ status: number; name: string | null; output: unknown }> {
  const response = await client.fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json", ...(have ? { "if-none-match": have } : {}) }, body: JSON.stringify({ type, input }) });
  return { status: response.status, name: response.headers.get("etag"), output: response.status === 304 ? undefined : ((await response.json()) as { output: unknown }).output };
}

describe("an answer a page holds", () => {
  it("is unchanged only while nothing it was read from was written", async () => {
    const list = { workspaceId, rootsOnly: true };
    const first = await ask(member, "tasks.list", list);
    expect([first.status, first.name]).toEqual([200, expect.stringMatching(/^"[0-9a-f]{32}"$/u)]);
    expect((await ask(member, "tasks.list", list, first.name!)).status).toBe(304);
    // A change elsewhere does not touch what this workspace's list is read from.
    await harness.admin.command("task.create", { workspaceId: otherId, goal: "Elsewhere." });
    expect((await ask(member, "tasks.list", list, first.name!)).status).toBe(304);
    // Another person's name for the same question is another name.
    expect((await ask(harness.admin, "tasks.list", list, first.name!)).status).toBe(200);
    const { taskId } = await member.command("task.create", { workspaceId, goal: "A new goal." });
    const after = await ask(member, "tasks.list", list, first.name!);
    expect([after.status, (after.output as { tasks: Array<{ id: string }> }).tasks[0]?.id]).toEqual([200, taskId]);
    // So is every other way a row changes, with no event of its own.
    expect((await ask(member, "tasks.list", list, after.name!)).status).toBe(304);
    tx(db(), () => db().prepare("UPDATE tasks SET title='Renamed' WHERE id=?").run(taskId));
    expect((await ask(member, "tasks.list", list, after.name!)).status).toBe(200);
  });

  it("is read anew after a change anywhere when it is read from every workspace, and once time alone may have changed it", async () => {
    for (const [type, input] of [["overview", {}], ["queue", {}], ["task.get", { workspaceId, taskId: seed(gov(), { workspaceId, person, agent: "dev", suspended: 1 }).suspended[0] }], ["health", { workspaceId }]] as const) {
      // The first read may settle what is asked for once a minute.
      await ask(harness.admin, type, input);
      const first = await ask(harness.admin, type, input);
      expect([type, (await ask(harness.admin, type, input, first.name!)).status]).toEqual([type, 304]);
      await harness.admin.command("task.create", { workspaceId: otherId, goal: `Elsewhere, ${randomUUID()}.` });
      expect([type, (await ask(harness.admin, type, input, first.name!)).status]).toEqual([type, 200]);
      const again = await ask(harness.admin, type, input);
      clock.advance(61_000);
      expect([type, (await ask(harness.admin, type, input, again.name!)).status]).toEqual([type, 200]);
    }
  });

  it("is named before it is read, so that what is written during the read is seen by the next one", async () => {
    const me = (await harness.admin.query("me", {})).user!;
    const query = prepareQuery(gov(), { user: me }, { type: "overview", input: {} });
    await harness.admin.command("task.create", { workspaceId, goal: "Written while the answer was read." });
    await query.read();
    expect((await ask(harness.admin, "overview", {}, `"${query.revision}"`)).status).toBe(200);
  });

  it("is not named for what is read from files, which change with no write", async () => {
    for (const [type, input] of [["workspace.files", { workspaceId }], ["file.read", { workspaceId, path: "brain.toml" }], ["audit.verify", {}]] as const) {
      expect([type, (await ask(harness.admin, type, input)).name]).toEqual([type, null]);
    }
  });
});

describe("who sees what", () => {
  it("is kept only until a member, a group, an administrator or a workspace's files change", async () => {
    const lee = await harness.member(otherId, "lee@example.com", "viewer");
    const id = (await lee.query("me", {})).user!.id;
    const seen = (): string[] => visibleWorkspaces(gov(), id).map((workspace) => workspace.id).filter((one) => one === workspaceId || one === otherId).sort();
    expect(seen()).toEqual([otherId]);
    const { groupId } = await harness.admin.command("group.set", { name: "Readers", memberIds: [id], grants: [{ workspaceId, role: "viewer" }] });
    expect(seen()).toEqual([otherId, workspaceId].sort());
    await harness.admin.command("group.delete", { groupId });
    expect(seen()).toEqual([otherId]);
    const { content } = await harness.admin.query("file.read", { workspaceId, path: "brain.toml" });
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: content.replace(/^name = .*$/mu, "$&\nvisibility = \"public\"") }] });
    expect(seen()).toEqual([otherId, workspaceId].sort());
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content }] });
    await harness.admin.command("member.remove", { workspaceId: otherId, userId: id });
    expect(seen()).toEqual([]);
    await harness.admin.command("user.set", { userId: id, instanceAdmin: true });
    expect(seen()).toEqual([otherId, workspaceId].sort());
  });
});
