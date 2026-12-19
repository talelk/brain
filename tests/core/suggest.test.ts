import type { JsonValue } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { digestWorkspaces } from "../../apps/governor/src/integrations/digest";
import { deliveriesSettled, deliverNotifications } from "../../apps/governor/src/integrations/outbox";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { makeWorkspace, pass, testClock } from "./work";

/**
 * Fewer interruptions (docs/model.md, "A tool" and "The daily digest"): a kind of call people approved again and again is offered as a standing
 * approval, never saved without a person's press; and once a day each person, and a workspace's Teams channel, is told what came of the day.
 */
const clock = testClock();
const posted: Array<{ url: string; body: string }> = [];
let harness: Harness;
let driver: Driver;
let seen = 0;

const tool = (effect: "write" | "privileged"): string => `description = "Writes a page."\neffect = "${effect}"\nneeds = ["bash"]\n[inputs.page]\ntype = "string"\nrequired = true\n[inputs.section]\ntype = "string"\n[inputs.version]\ntype = "integer"\n[inputs.data]\ntype = "array"\n`;
const play = 'title = "Write"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "write"\nagent = "writer"\ngoal = "{{what}}"\n';

async function workspace(name: string, brain = ""): Promise<{ workspaceId: string; member: Client }> {
  seen += 1;
  const { workspaceId } = await makeWorkspace(harness, name, { brain, agents: { writer: { tools: ["notes.write", "vault.write"] } }, tools: { "notes.write": tool("write"), "vault.write": tool("privileged") }, plays: { write: play } });
  return { workspaceId, member: await harness.member(workspaceId, `sug${seen}@example.com`, "member") };
}
/** One goal whose writer makes these calls, each decided as `decide` says by a person while it waits; the last one is left pending. */
async function calls(workspaceId: string, member: Client, made: ReadonlyArray<{ tool: string; input: JsonValue; decision?: "approve" | "reject" }>): Promise<string | undefined> {
  let last: string | undefined;
  driver.script({
    writer: async (turn) => {
      for (const call of made) {
        const asked = await turn.tool(call.tool, call.input);
        if (asked.state !== "pending") continue;
        if (!call.decision) { last = asked.approvalId; return { outcome: "held", result: "Waiting." }; }
        const approval = await member.query("approval.get", { workspaceId, approvalId: asked.approvalId ?? "" });
        await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: call.decision, subjectDigest: approval.subjectDigest, reason: "" });
        if (call.decision === "approve") await turn.ran(asked.callId, "succeeded", { written: true });
      }
      return "Written.";
    },
  });
  await member.command("task.create", { workspaceId, play: "write", inputs: { what: "Write the pages" } });
  await driver.drain();
  return last;
}
/** `n` goals, each making this one call once, decided as `decision` says (a task that makes the same call again is not asked again). */
async function times(workspaceId: string, member: Client, n: number, call: { tool: string; input: JsonValue; decision?: "approve" | "reject" }): Promise<string | undefined> {
  let last: string | undefined;
  for (let at = 0; at < n; at += 1) last = await calls(workspaceId, member, [{ decision: "approve", ...call }]);
  return last;
}
const brainToml = async (workspaceId: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;

beforeAll(async () => {
  harness = await createHarness({ clock, fetch: (input, init) => { posted.push({ url: String(input), body: String(init?.body) }); return Promise.resolve(Response.json({ ok: true })); } });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("a kind of call approved again and again", () => {
  it("is offered to an admin as a standing approval filled in, and nothing is saved until they save it", async () => {
    const { workspaceId, member } = await workspace("Offered");
    const file = await brainToml(workspaceId);
    await times(workspaceId, member, 5, { tool: "notes.write", input: { page: "handbook" } });
    const pendingId = await calls(workspaceId, member, [{ tool: "notes.write", input: { page: "handbook" } }]);
    const until = new Date(clock.now + 90 * 86_400_000).toISOString().slice(0, 10);
    const offer = { tool: "notes.write", targets: ["handbook"], per_day: 5, until, approved: 5 };
    expect((await harness.admin.query("approval.get", { workspaceId, approvalId: pendingId ?? "" })).suggested).toEqual(offer);
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).suggested).toEqual([offer]);
    // A member decides calls and cannot write brain.toml: nothing is offered to them.
    expect((await member.query("approval.get", { workspaceId, approvalId: pendingId ?? "" })).suggested).toBeUndefined();
    expect((await member.query("workspace.get", { workspaceId, view: "brief" })).suggested).toEqual([]);
    expect(await brainToml(workspaceId)).toBe(file);
    // Once saved, it covers such calls and is offered no more.
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${file}\n[approvals."notes.write"]\ntargets = ["handbook"]\nper_day = 5\nuntil = ${until}\n` }] });
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).suggested).toEqual([]);
  });

  it("is not offered after a rejection, for a privileged tool, for fewer than five, or for a secret's value", async () => {
    const { workspaceId, member } = await workspace("Not offered");
    await harness.admin.command("secret.set", { workspaceId, name: "token", value: "s3cr3t-page-name" });
    await times(workspaceId, member, 5, { tool: "notes.write", input: { page: "wiki" } });
    await calls(workspaceId, member, [{ tool: "notes.write", input: { page: "wiki" }, decision: "reject" }]);
    await times(workspaceId, member, 5, { tool: "vault.write", input: { page: "keys" } });
    await times(workspaceId, member, 4, { tool: "notes.write", input: { page: "faq" } });
    await times(workspaceId, member, 5, { tool: "notes.write", input: { page: "s3cr3t-page-name" } });
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).suggested).toEqual([]);
  });

  it("allows no call a person rejected, no combination nobody approved, and no number nobody saw", async () => {
    const { workspaceId, member } = await workspace("Exactly that kind");
    // A call rejected once whose targets are among those approved five times since: the offer would allow it, so there is none.
    await calls(workspaceId, member, [{ tool: "notes.write", input: { page: "handbook" }, decision: "reject" }]);
    await times(workspaceId, member, 5, { tool: "notes.write", input: { page: "handbook", section: "intro" } });
    expect((await harness.admin.query("workspace.get", { workspaceId, view: "brief" })).suggested).toEqual([]);

    const other = await workspace("Two kinds");
    // Two kinds of one tool: one is offered as it was approved, never both merged into targets that allow {a, b}.
    await times(other.workspaceId, other.member, 6, { tool: "notes.write", input: { page: "a" } });
    await times(other.workspaceId, other.member, 5, { tool: "notes.write", input: { page: "b" } });
    expect((await harness.admin.query("workspace.get", { workspaceId: other.workspaceId, view: "brief" })).suggested).toMatchObject([{ tool: "notes.write", targets: ["a"], approved: 6, per_day: 6 }]);

    const counted = await workspace("A number");
    // A standing approval checks only the strings: calls that held a number are never offered, the same number every time or not.
    await times(counted.workspaceId, counted.member, 5, { tool: "notes.write", input: { page: "ledger", version: 10 } });
    expect((await harness.admin.query("workspace.get", { workspaceId: counted.workspaceId, view: "brief" })).suggested).toEqual([]);

    const large = await workspace("Large");
    // A call of more than 64 KB is not read to see its kind: one of the same page that held 70 KB of numbers rules the tool out.
    await times(large.workspaceId, large.member, 5, { tool: "notes.write", input: { page: "handbook" } });
    await times(large.workspaceId, large.member, 1, { tool: "notes.write", input: { page: "handbook", data: Array.from({ length: 5_000 }, (_, at) => 123_456_789_012_345 + at) } });
    expect((await harness.admin.query("workspace.get", { workspaceId: large.workspaceId, view: "brief" })).suggested).toEqual([]);
  });
});

describe("the daily digest", () => {
  it("heads a person's Inbox with yesterday, is turned off in the profile, and goes to Teams once", async () => {
    const { workspaceId, member } = await workspace("Digest", '[teams]\nwebhook = "secret:teams"\n');
    await harness.admin.command("secret.set", { workspaceId, name: "teams", value: "https://teams.example/hook" });
    await calls(workspaceId, member, [{ tool: "notes.write", input: { page: "today", version: 1 } }]);
    // Nothing ended yesterday yet: no digest.
    expect((await member.query("inbox", {})).digest).toBeUndefined();
    await calls(workspaceId, member, []);
    clock.advance(86_400_000);
    const inbox = await member.query("inbox", { workspaceId });
    expect(inbox.digest).toMatchObject({ day: new Date(clock.now - 86_400_000).toISOString().slice(0, 10), finished: 1, failed: 0, learned: 0, waiting: inbox.total });
    expect(inbox.total).toBe(1);
    expect((await member.query("me", {})).digest).toBe(true);
    await member.command("profile.set", { digest: false });
    expect((await member.query("me", {})).digest).toBe(false);
    expect((await member.query("inbox", { workspaceId })).digest).toBeUndefined();
    await member.command("profile.set", { digest: true });
    expect((await member.query("inbox", { workspaceId })).digest).toMatchObject({ finished: 1 });

    const before = posted.length;
    digestWorkspaces(harness.governor.gov);
    digestWorkspaces(harness.governor.gov);
    for (let round = 0; round < 3; round += 1) { deliverNotifications(harness.governor.gov); await deliveriesSettled(harness.governor.gov); }
    const cards = posted.slice(before).filter((one) => one.body.includes("Yesterday"));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.body).toContain("1 goal finished, 0 failed");
    expect(cards[0]!.body).toContain("1 decision waits for a person");
  });

  it("is not sent to Teams where the workspace turned it off", async () => {
    const { workspaceId, member } = await workspace("No digest", '[teams]\nwebhook = "secret:teams"\ndigest = false\n');
    await harness.admin.command("secret.set", { workspaceId, name: "teams", value: "https://teams.example/quiet" });
    await calls(workspaceId, member, []);
    clock.advance(86_400_000);
    digestWorkspaces(harness.governor.gov);
    for (let round = 0; round < 3; round += 1) { deliverNotifications(harness.governor.gov); await deliveriesSettled(harness.governor.gov); }
    expect(posted.filter((one) => one.url.includes("quiet") && one.body.includes("Yesterday"))).toEqual([]);
  });
});
