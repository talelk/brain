import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seed, seedSteps } from "../../scripts/bench/seed";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace } from "./work";

/** The lists of people, secrets, tokens and approvals are read a page at a time by a cursor (docs/architecture.md, "Long lists"). */
let harness: Harness;
let workspaceId: string;
let person: string;

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Crowd", { agents: { dev: {} }, brain: '[[project]]\nname = "app"\nrepo = "https://example.test/app.git"\ncredential = "secret:needed"\n' }));
  person = (await harness.admin.query("me", {})).user?.id ?? "";
}, 60_000);
afterAll(() => harness.close());

/** Reads a whole list by pages of `size`, as a screen that goes on does. */
async function walk<T extends { next: string | null }, R>(read: (cursor: string | undefined) => Promise<T>, rows: (page: T) => readonly R[]): Promise<{ all: R[]; pages: number }> {
  const all: R[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do { const page = await read(cursor); all.push(...rows(page)); cursor = page.next ?? undefined; pages += 1; } while (cursor);
  return { all, pages };
}

describe("members.list", () => {
  it("pages the people by name, finds them by a name or an address, counts them, and brings the groups with the first page only", async () => {
    for (let i = 0; i < 23; i += 1) await harness.member(workspaceId, `person-${String(i).padStart(2, "0")}@example.com`, "member");
    const everyone = (await harness.admin.query("members.list", { workspaceId, limit: 200 }));
    expect(everyone.members).toHaveLength(24);
    expect(everyone.total).toBe(24);
    expect(everyone.next).toBeNull();
    const names = everyone.members.map((member) => member.name);
    expect(names).toEqual([...names].sort());

    const walked = await walk((cursor) => harness.admin.query("members.list", { workspaceId, limit: 5, ...(cursor ? { cursor } : {}) }), (page) => page.members);
    expect(walked.pages).toBe(5);
    expect(walked.all).toEqual(everyone.members);
    const second = await harness.admin.query("members.list", { workspaceId, limit: 5, cursor: (await harness.admin.query("members.list", { workspaceId, limit: 5 })).next ?? "" });
    expect(second.groups).toEqual([]);

    const found = await harness.admin.query("members.list", { workspaceId, search: "PERSON-1", limit: 3 });
    expect(found.total).toBe(10);
    expect(found.members).toHaveLength(3);
    expect(found.next).not.toBeNull();
    expect((await harness.admin.query("members.list", { workspaceId, search: "100%" })).total).toBe(0);
    await expect(harness.admin.query("members.list", { workspaceId, cursor: "not-one" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("names a group's people by how many they are, and the first six", async () => {
    const ids = (await harness.admin.query("members.list", { workspaceId, limit: 200 })).members.map((member) => member.userId);
    await harness.admin.command("group.set", { name: "Everyone", memberIds: ids.slice(0, 9), grants: [{ workspaceId, role: "viewer" }] });
    const [group] = (await harness.admin.query("members.list", { workspaceId })).groups;
    expect(group).toMatchObject({ name: "Everyone", people: 9 });
    expect(group?.members).toHaveLength(6);
    // The Users screen's list of groups is as brief, and the people of one group are read by the group, a page at a time.
    const listed = await harness.admin.query("users.list", { group: group?.groupId ?? "", pageSize: 4, page: 2 });
    expect(listed).toMatchObject({ total: 9 });
    expect(listed.users).toHaveLength(1);
    expect((await harness.admin.query("users.list", {})).groups.find((one) => one.id === group?.groupId)).toMatchObject({ people: 9 });
  });
});

describe("secrets.list", () => {
  it("pages the names, finds them, answers the names it is asked about, and says what the files lack with the first page only", async () => {
    for (let i = 0; i < 12; i += 1) await harness.admin.command("secret.set", { workspaceId, name: `key-${String(i).padStart(2, "0")}`, value: "v" });
    await harness.admin.command("secret.set", { workspaceId, name: "github", value: "v" });
    const walked = await walk((cursor) => harness.admin.query("secrets.list", { workspaceId, limit: 5, ...(cursor ? { cursor } : {}) }), (page) => page.secrets.map((secret) => secret.name));
    expect(walked.all).toEqual(["github", ...Array.from({ length: 12 }, (_, i) => `key-${String(i).padStart(2, "0")}`)]);
    expect(walked.pages).toBe(3);
    const first = await harness.admin.query("secrets.list", { workspaceId, limit: 5 });
    expect(first.total).toBe(13);
    expect(first.missing).toEqual(["needed"]);
    expect((await harness.admin.query("secrets.list", { workspaceId, limit: 5, cursor: first.next ?? "" })).missing).toEqual([]);
    expect((await harness.admin.query("secrets.list", { workspaceId, search: "KEY-1" })).secrets.map((secret) => secret.name)).toEqual(["key-10", "key-11"]);
    expect((await harness.admin.query("secrets.list", { workspaceId, names: ["github", "nothing", "key-03"] })).secrets.map((secret) => secret.name)).toEqual(["github", "key-03"]);
  });
});

describe("tokens.list", () => {
  it("pages the tokens newest first, counts the live and the ended, and narrows by standing", async () => {
    const made: string[] = [];
    for (let i = 0; i < 11; i += 1) made.push((await harness.admin.command("token.create", { workspaceId, name: `token-${i}`, role: "viewer" })).tokenId);
    for (const id of made.slice(0, 4)) await harness.admin.command("token.revoke", { workspaceId, tokenId: id });
    const all = await harness.admin.query("tokens.list", { workspaceId });
    expect(all).toMatchObject({ total: 11, counts: { live: 7, ended: 4 }, next: null });
    const walked = await walk((cursor) => harness.admin.query("tokens.list", { workspaceId, limit: 4, ...(cursor ? { cursor } : {}) }), (page) => page.tokens.map((token) => token.id));
    expect(walked.all).toEqual(all.tokens.map((token) => token.id));
    expect(new Set(walked.all).size).toBe(11);
    const ended = await harness.admin.query("tokens.list", { workspaceId, standing: "ended", limit: 3 });
    expect(ended.total).toBe(4);
    expect(ended.tokens.every((token) => token.revokedAt !== null)).toBe(true);
    expect(ended.next).not.toBeNull();
    expect((await harness.admin.query("tokens.list", { workspaceId, standing: "live" })).tokens).toHaveLength(7);
  });
});

describe("approvals.list", () => {
  it("pages the approvals newest first across states, and counts those of the state asked", async () => {
    seed(harness.governor.gov, { workspaceId, person, agent: "dev", approvals: 14 });
    const all = await harness.admin.query("approvals.list", { workspaceId, limit: 200 });
    expect(all).toMatchObject({ total: 14, next: null });
    const walked = await walk((cursor) => harness.admin.query("approvals.list", { workspaceId, limit: 4, ...(cursor ? { cursor } : {}) }), (page) => page.approvals.map((approval) => approval.id));
    expect(walked.all).toEqual(all.approvals.map((approval) => approval.id));
    expect(walked.pages).toBe(4);
    const pending = await harness.admin.query("approvals.list", { workspaceId, state: "pending", limit: 5 });
    expect(pending.total).toBe(14);
    expect((await harness.admin.query("approvals.list", { workspaceId, state: "rejected" })).total).toBe(0);
  });
});

describe("task.calls", () => {
  it("reads the calls the record leaves out, oldest first, from the call it names as the oldest it lists, a page at a time", async () => {
    const goal = seedSteps(harness.governor.gov, { workspaceId, person, agent: "dev" }, 1, 530);
    const record = await harness.admin.query("task.get", { workspaceId, taskId: goal });
    expect(record.toolCalls).toHaveLength(500);
    expect(record.omitted).toMatchObject({ toolCalls: 30 });
    const first = record.omitted?.callsBefore ?? "";
    expect(first).toBe(record.toolCalls[0]?.id);
    const walked = await walk((cursor) => harness.admin.query("task.calls", { workspaceId, taskId: goal, before: cursor ?? first, limit: 12 }), (page) => page.calls.map((call) => call.id).reverse());
    expect(walked.all).toHaveLength(30);
    expect(walked.pages).toBe(3);
    expect(new Set([...walked.all, ...record.toolCalls.map((call) => call.id)]).size).toBe(530);
    await expect(harness.admin.query("task.calls", { workspaceId, taskId: goal, before: "nothing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await harness.admin.query("task.get", { workspaceId, taskId: goal, view: "summary" })).omitted?.callsBefore).toBeUndefined();
  });
});
