import { INBOX_KINDS, type Inbox, type InboxItem, type QueryRequest, type TaskSummary } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * The inbox (docs/model.md, "The inbox"): every decision that waits for a person, in one list that shows each person only what they can
 * decide, the most urgent first, and counted the same everywhere.
 */
const clock = testClock();
const HOUR = 3_600_000;
const play = (title: string, agent: string, extra = ""): string => `title = "${title}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n${extra}`;
const restart = 'description = "Restarts a container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n';
const failing = { outcome: "failed" as const, result: "", failure: { reason: "limit" as const, detail: "Out of turns", infrastructure: false } };

let harness: Harness;
let driver: Driver;
let member: Client;
let viewer: Client;
let workspaceId: string;
const goals: Record<string, string> = {};

const inbox = (client: Client, input: Omit<QueryRequest<"inbox">, "workspaceId"> = {}): Promise<Inbox> => client.query("inbox", { workspaceId, ...input });
const start = async (name: string): Promise<void> => { goals[name] = (await member.command("task.create", { workspaceId, play: name })).taskId; await driver.drain(); clock.advance(HOUR); };
/** Which goal an item is of, by the name of its Play, and its kind. */
const named = (item: InboxItem): string => `${item.kind}:${Object.entries(goals).find(([, id]) => id === item.task?.rootId)?.[0] ?? (item.kind === "approval" ? item.approval?.tool : "?")}`;
const total = async (client: Client): Promise<number> => (await client.query("overview", { workspaceId })).workspaces[0]!.needsYou;

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, {
    checker: () => pass(),
    dev: async (turn: Turn) => { await turn.tool("deploy.restart", { container: "web" }); return { outcome: "held" as const, result: "Waiting." }; },
    asker: async (turn: Turn) => { await turn.brain("task.ask", { question: "Which region?" }); return "Asked."; },
    writer: () => "A draft.",
    scholar: async (turn: Turn) => { await turn.brain("memory.propose", { name: "deploy-window", title: "Deploy window", text: "Weekdays." }); return "Proposed."; },
    breaker: () => failing,
    "workspace-healer": async (turn: Turn) => {
      const failed = /\(id (t_\w+)\)/u.exec(turn.offer.task.goal)?.[1] as string;
      await turn.brain("workspace.fix", { task: failed, files: [{ path: "agents/breaker/prompt.md", content: "Read in pieces.\n" }], message: "Read in pieces", why: "It ran out of turns." });
      return { outcome: "held" as const, result: "Proposed." };
    },
  });
  workspaceId = (await makeWorkspace(harness, "Decisions", {
    agents: { dev: { tools: ["deploy.restart"] }, asker: { tools: ["task.ask"] }, writer: {}, scholar: { tools: ["memory.propose"] }, breaker: {}, "workspace-healer": { tools: ["workspace.fix"] } },
    tools: { "deploy.restart": restart },
    plays: { restart: play("Restart", "dev"), ask: play("Ask", "asker"), signed: play("Signed", "writer", "approve = true\n"), learn: play("Learn", "scholar"), break: play("Break", "breaker") },
  })).workspaceId;
  member = await harness.member(workspaceId, "max@example.com", "member");
  viewer = await harness.member(workspaceId, "vera@example.com", "viewer");
  for (const name of ["ask", "signed", "restart", "learn", "break"]) await start(name);
});
afterAll(() => harness.close());

describe("what waits for a person", () => {
  it("a member decides what tasks need, never a change of the workspace's files nor a memory entry; an admin those too; a viewer nothing", async () => {
    const mine = await inbox(member);
    expect(mine.items.map((item) => item.kind).sort()).toEqual(["answer", "approval", "failed", "sign-off"]);
    expect(mine.items.map((item) => item.approval?.tool).filter(Boolean)).toEqual(["deploy.restart"]);
    expect(mine).toMatchObject({ total: 4, forOthers: 2, counts: { answer: 1, approval: 1, failed: 1, "sign-off": 1 } });
    const admin = await inbox(harness.admin);
    expect(admin).toMatchObject({ total: 6, forOthers: 0, counts: { approval: 2, memory: 1 } });
    const memory = admin.items.find((item) => item.kind === "memory")!;
    expect(memory).toMatchObject({ proposal: { title: "Deploy window", body: "Weekdays." }, task: { rootId: goals.learn }, workspace: { id: workspaceId, role: "admin" } });
    expect(await inbox(viewer)).toMatchObject({ items: [], total: 0, forOthers: 6 });
    // The navigation's count is the inbox's, and the list beside it holds the tasks of it.
    for (const client of [member, harness.admin, viewer]) {
      const answer = await inbox(client);
      expect(await total(client)).toBe(answer.total);
      expect((await client.query("overview", { workspaceId })).needsYou.map((task: TaskSummary) => task.id)).toEqual(answer.items.filter((item) => item.kind !== "memory").map((item) => item.task!.id));
    }
    await expect(harness.anonymous.query("inbox", {})).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const { token } = await harness.admin.command("token.create", { workspaceId, name: "ci", role: "member" });
    const asToken = await harness.anonymous.fetch("/v1/query", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ type: "inbox", input: { workspaceId } }) });
    expect(await asToken.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    const outsider = await harness.member((await makeWorkspace(harness, "Elsewhere")).workspaceId, "otto@example.com", "member");
    await expect(inbox(outsider)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await outsider.query("inbox", {})).total).toBe(0);
  });

  it("lists what ends within a day first, then by priority, then what has waited longest", async () => {
    const waited = (await inbox(member)).items.map(named);
    expect(waited).toEqual(["answer:ask", "sign-off:signed", "approval:restart", "failed:break"]);
    await member.command("task.steer", { workspaceId, taskId: goals.break!, priority: "high" });
    expect((await inbox(member)).items.map(named)).toEqual(["failed:break", "answer:ask", "sign-off:signed", "approval:restart"]);
    const asked = (await inbox(member, { kind: ["approval"] })).items[0]!;
    expect(asked.dueAt).toBe(asked.approval!.expiresAt);
    // A day before the approval expires it comes before everything.
    clock.advance(asked.dueAt! - clock.nowMs() - 23 * HOUR);
    expect((await inbox(member)).items.map(named)).toEqual(["approval:restart", "failed:break", "answer:ask", "sign-off:signed"]);
  });

  it("is read a page at a time and by kind, with the totals of all of it", async () => {
    const whole = (await inbox(harness.admin)).items.map((item) => item.key);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page: Inbox = await inbox(harness.admin, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page).toMatchObject({ total: whole.length });
      seen.push(...page.items.map((item) => item.key));
      cursor = page.next ?? undefined;
    } while (cursor);
    expect(seen).toEqual(whole);
    const filtered = await inbox(harness.admin, { kind: ["memory", "answer"] });
    expect(filtered.items.map((item) => item.kind).sort()).toEqual(["answer", "memory"]);
    expect(filtered).toMatchObject({ total: whole.length, next: null });
    await expect(inbox(harness.admin, { cursor: "nonsense" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("is searched by words, with the counts and the total of all of it, and grouped by workspace, goal or kind with the size of each group", async () => {
    const admin = await inbox(harness.admin);
    // Every word must be in the goal's or step's title, what is asked, the call or the entry; the total still says all that waits, the counts what the words leave.
    const found = await inbox(harness.admin, { search: "deploy.restart" });
    expect(found.items.map((item) => item.approval?.tool)).toEqual(["deploy.restart"]);
    expect(found).toMatchObject({ found: 1, total: admin.total, counts: { approval: 1 } });
    expect((await inbox(harness.admin, { search: "deploy window" })).items.map((item) => item.kind)).toEqual(["memory"]);
    expect((await inbox(harness.admin, { search: "nothing says this" })).items).toEqual([]);
    expect((await inbox(harness.admin, { search: "RESTART Decisions" })).found).toBe(1);

    // Grouped by kind, a kind's decisions stand together in the order of the kinds; by goal, a goal's; every group says its whole size.
    const byKind = await inbox(harness.admin, { group: "kind" });
    const kinds = byKind.items.map((item) => item.kind);
    expect(new Set(kinds).size).toBe(Object.keys(byKind.counts).length);
    expect(kinds.join()).toBe([...kinds].sort((a, b) => INBOX_KINDS.indexOf(a) - INBOX_KINDS.indexOf(b)).join());
    expect(byKind.groups).toEqual(byKind.counts);
    const byGoal = await inbox(harness.admin, { group: "goal" });
    const roots = byGoal.items.map((item) => item.task?.rootId ?? item.key);
    expect(roots.filter((root, at) => roots.indexOf(root) !== at && roots[at - 1] !== root)).toEqual([]);
    expect(Object.values(byGoal.groups ?? {}).reduce((sum, size) => sum + size, 0)).toBe(byGoal.total);
    expect(await inbox(harness.admin, { group: "workspace" })).toMatchObject({ groups: { [workspaceId]: admin.total } });

    // A grouped list is read by cursor, page after page, to the same list, and a cursor of another shape is refused.
    for (const group of ["kind", "goal", "workspace"] as const) {
      const whole = (await inbox(harness.admin, { group })).items.map((item) => item.key);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page: Inbox = await inbox(harness.admin, { group, limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((item) => item.key));
        cursor = page.next ?? undefined;
      } while (cursor);
      expect(seen).toEqual(whole);
    }
    await expect(inbox(harness.admin, { group: "kind", cursor: '["x",1]' })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("drops what was decided", async () => {
    const goal = await getTask(member, workspaceId, goals.ask!);
    await member.command("task.answer", { workspaceId, taskId: step(goal, "work").id, answer: "eu-west" });
    expect((await inbox(member)).items.map((item) => item.kind)).not.toContain("answer");
  });
});
