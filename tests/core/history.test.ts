import { readConcept, type BrainToolResponse } from "@brain/contracts";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/** Searching the history (docs/model.md): what earlier goals said and did is read word for word, by goal, attempt and event, of the workspace's own record only. */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
let harness: Harness;
let driver: Driver;

const play = 'title = "Report"\n[[step]]\nid = "write"\nagent = "dev"\ngoal = "Write the report."\n';
const answerOf = <T>(response: BrainToolResponse): T => (response as unknown as { output: T }).output;
const refusal = (response: BrainToolResponse): string => (response as unknown as { error?: string }).error ?? "";
interface Hit { ref: string; kind: string; goal: string; attempt?: string; event?: number; snippet: string; link: string }
interface Searched { hits: Hit[]; looked: { goals: number; older?: string }; withheld?: number }
interface Opened { goal: string; link: string; events: Array<{ seq: number; kind: string; hit?: true; text: string }> }

const workspace = (name: string, agents: Record<string, { tools?: string[] }> = { dev: {} }) => makeWorkspace(harness, name, { packs: ["base"], agents, plays: { report: play } });
/** A goal of the Play `report` whose agent says `said` while it works and ends with `result`. */
async function report(workspaceId: string, said: string, result = "Done."): Promise<string> {
  driver.script({ dev: async ({ event }) => {
    await event({ kind: "text", channel: "assistant", text: said });
    return result;
  } });
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
  await driver.drain();
  return taskId;
}
/** Runs the `answerer` on a question with `act` as its turn. */
async function asked(workspaceId: string, act: (turn: Turn) => Promise<string>): Promise<string> {
  const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "ask", inputs: { question: "What did earlier goals find?" } });
  driver.script({ answerer: act });
  await driver.drain();
  return taskId;
}

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS });
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterAll(() => harness.close());

describe("searching the history", () => {
  it("finds a fact only an earlier run said, names where it was said, and opens it word for word", async () => {
    const { workspaceId, slug } = await workspace("Exports");
    const earlier = await report(workspaceId, "The invoice export stops at row 4096 because the legacy gateway truncates the page.");
    await report(workspaceId, "The backup finished.");
    const seen: { listed?: { goals: Array<{ id: string }> }; searched?: Searched; opened?: Opened; described?: { kinds: Array<{ kind: string; count?: number }>; sample: Record<string, { ref: string }> } } = {};
    const own = await asked(workspaceId, async ({ brain }) => {
      // The consolidated list holds only the goal's title, words and result: none of them says why.
      seen.listed = answerOf(await brain("goal.list", { query: "legacy gateway" }));
      seen.described = answerOf(await brain("history.describe", {}));
      seen.searched = answerOf<Searched>(await brain("history.search", { query: "Legacy GATEWAY truncates" }));
      const hit = seen.searched.hits[0]!;
      seen.opened = answerOf<Opened>(await brain("history.read", { ref: hit.ref, around: 2 }));
      return `Rows stop at 4096 because the gateway truncates the page ([the report](${seen.opened.link})).`;
    });
    expect(seen.listed?.goals).toEqual([]);
    expect(seen.searched?.hits).toHaveLength(1);
    expect(seen.searched?.hits[0]).toMatchObject({ kind: "said", goal: earlier, link: `/w/${slug}/tasks/${earlier}`, event: expect.any(Number), attempt: expect.stringMatching(/^a_/u) });
    expect(seen.searched?.hits[0]?.snippet).toContain("legacy gateway truncates");
    expect(seen.searched?.hits[0]?.ref).toBe(`event:${seen.searched?.hits[0]?.attempt}:${seen.searched?.hits[0]?.event}`);
    expect(seen.opened).toMatchObject({ goal: earlier, link: `/w/${slug}/tasks/${earlier}` });
    expect(seen.opened?.events.find((event) => event.hit)?.text).toBe("The invoice export stops at row 4096 because the legacy gateway truncates the page.");
    expect(seen.described?.kinds.find((one) => one.kind === "said")?.count).toBeGreaterThanOrEqual(2);
    expect(seen.described?.sample["said"]?.ref).toMatch(/^event:a_/u);
    // The answer carries the fact and the address of the goal it came from.
    const answer = (await getTask(harness.admin, workspaceId, own)).result ?? "";
    expect(answer).toContain("4096");
    expect(answer).toContain(`/w/${slug}/tasks/${earlier}`);
    // The asking goal's own run is never part of what it reads.
    expect(seen.searched?.hits.every((hit) => hit.goal !== own)).toBe(true);
  });

  it("never returns another workspace's history: its words, its refs and its goals are not there", async () => {
    const mine = await workspace("Mine");
    const other = await workspace("Elsewhere");
    await report(mine.workspaceId, "Our own note about carrots.");
    const foreign = await report(other.workspaceId, "The zebra protocol was chosen over carrots in the other workspace.");
    const foreignHit = await (async () => {
      let found: Searched | undefined;
      await asked(other.workspaceId, async ({ brain }) => {
        found = answerOf<Searched>(await brain("history.search", { query: "zebra protocol" }));
        return "ok";
      });
      return found!.hits[0]!;
    })();
    const seen: { search?: Searched; carrots?: Searched; read?: string; missing?: string; goal?: string; goalMissing?: string; kinds?: string } = {};
    await asked(mine.workspaceId, async ({ brain }) => {
      seen.search = answerOf<Searched>(await brain("history.search", { query: "zebra protocol" }));
      seen.carrots = answerOf<Searched>(await brain("history.search", { query: "carrots" }));
      seen.read = refusal(await brain("history.read", { ref: foreignHit.ref }));
      seen.missing = refusal(await brain("history.read", { ref: foreignHit.ref.replace(/:\d+$/u, ":999999") }));
      seen.goal = refusal(await brain("history.search", { query: "zebra", goal: foreign }));
      seen.goalMissing = refusal(await brain("history.search", { query: "zebra", goal: "t_doesnotexist" }));
      seen.kinds = refusal(await brain("history.read", { ref: `goal:${foreign}` }));
      return "ok";
    });
    expect(seen.search?.hits).toEqual([]);
    expect(seen.carrots?.hits.map((hit) => hit.snippet).join(" ")).not.toContain("zebra");
    expect(seen.carrots?.hits.length).toBeGreaterThan(0);
    // Another workspace's record is refused in the words of a record that does not exist.
    expect(seen.read).toContain("history has no record");
    expect(seen.read?.replace(foreignHit.ref, "REF")).toBe(seen.missing?.replace(foreignHit.ref.replace(/:\d+$/u, ":999999"), "REF"));
    expect(seen.goal?.replace(foreign, "ID")).toBe(seen.goalMissing?.replace("t_doesnotexist", "ID"));
    expect(seen.kinds).toContain("history has no record");
  });

  it("hides secrets before it matches or cuts, and leaves out a goal the answering models may not be sent", async () => {
    const model = (name: string, data: string): string => `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\n${data ? `data = "${data}"\n` : ""}`;
    const { workspaceId } = await makeWorkspace(harness, "Levels", { packs: ["base"], agents: { dev: {} }, plays: { report: play }, brain: `data = "confidential"\n${model("open", "")}${model("trusted", "confidential")}` });
    await harness.admin.command("secret.set", { workspaceId, name: "token", value: "hunter2-very-secret" });
    const confidential = await report(workspaceId, "Confidential vault figures.");
    // The workspace is lowered to what any model may receive: the goal made under the earlier files still holds more.
    const brain = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: brain.replace('data = "confidential"\n', "") }] });
    await report(workspaceId, "Logged in with hunter2-very-secret to the vault console.");
    await report(workspaceId, "Public vault notes.");
    // A secret that the cut of a long text would split is not shown by its start either.
    for (const at of [7_725, 7_985]) await report(workspaceId, `${"needle ".padEnd(at, "x")} hunter2-very-secret and more after it`);
    const seen: { secret?: Searched; vault?: Searched; refused?: string; split?: Searched; goalRefused?: string; goalMissing?: string } = {};
    await asked(workspaceId, async ({ brain: call }) => {
      seen.split = answerOf<Searched>(await call("history.search", { query: "needle" }));
      seen.secret = answerOf<Searched>(await call("history.search", { query: "hunter2-very-secret" }));
      seen.vault = answerOf<Searched>(await call("history.search", { query: "vault" }));
      seen.refused = refusal(await call("history.read", { ref: `goal:${confidential}` }));
      seen.goalRefused = refusal(await call("history.search", { query: "vault", goal: confidential }));
      seen.goalMissing = refusal(await call("history.search", { query: "vault", goal: "t_doesnotexist" }));
      return "ok";
    });
    expect(seen.split?.hits.length).toBe(2);
    expect(JSON.stringify(seen.split)).not.toContain("hunter");
    expect(seen.secret?.hits).toEqual([]);
    expect(JSON.stringify(seen.vault)).not.toContain("hunter2");
    expect(JSON.stringify(seen.vault)).toContain("[secret]");
    expect(JSON.stringify(seen.vault)).not.toContain("Confidential vault");
    expect(seen.vault?.withheld).toBeGreaterThanOrEqual(1);
    expect(seen.refused).toContain("history has no record");
    // A goal that may not be read is refused in the words of one that does not exist, and is not counted as withheld.
    expect(seen.goalRefused?.replace(confidential, "ID")).toBe(seen.goalMissing?.replace("t_doesnotexist", "ID"));
  });

  it("finds the words of a record and not the names of its fields, and loses no goal made in the same millisecond", async () => {
    const { workspaceId } = await workspace("Same time");
    await report(workspaceId, "The oldest goal found a hidden checksum mismatch.");
    // The clock stands still: sixty-one goals made in one millisecond, so the page boundary falls inside it.
    for (let i = 0; i < 61; i += 1) await report(workspaceId, `Plain goal ${i}.`);
    const seen: { first?: Searched; second?: Searched; field?: Searched } = {};
    await asked(workspaceId, async ({ brain }) => {
      // `channel` and `assistant` are names in every stored event, never words anyone said.
      seen.field = answerOf<Searched>(await brain("history.search", { query: "channel assistant" }));
      seen.first = answerOf<Searched>(await brain("history.search", { query: "checksum mismatch" }));
      seen.second = answerOf<Searched>(await brain("history.search", { query: "checksum mismatch", before: seen.first.looked.older! }));
      return "ok";
    });
    expect(seen.field?.hits).toEqual([]);
    expect(seen.first?.hits).toEqual([]);
    expect(seen.first?.looked.older).toBeDefined();
    expect(seen.second?.hits.map((hit) => hit.kind)).toContain("said");
  });

  it("reaches back by the date a result gives, and bounds what one call looks at and returns", async () => {
    const { workspaceId } = await workspace("Long");
    for (let i = 0; i < 62; i += 1) {
      clock.advance(60_000);
      await report(workspaceId, i === 0 ? "The oldest goal mentions the pelican migration." : `Routine goal number ${i}.`);
    }
    const seen: { first?: Searched; second?: Searched; limited?: Searched } = {};
    await asked(workspaceId, async ({ brain }) => {
      seen.first = answerOf<Searched>(await brain("history.search", { query: "pelican migration" }));
      seen.second = answerOf<Searched>(await brain("history.search", { query: "pelican migration", before: seen.first.looked.older! }));
      seen.limited = answerOf<Searched>(await brain("history.search", { query: "routine goal", limit: 3 }));
      return "ok";
    });
    expect(seen.first?.hits).toEqual([]);
    expect(seen.first?.looked.goals).toBe(60);
    expect(seen.first?.looked.older).toBeDefined();
    expect(seen.second?.hits.map((hit) => hit.kind)).toContain("said");
    expect(seen.limited?.hits).toHaveLength(3);
  });

  it("is read only, by agents that hold the tools, for a person who may still cause work", async () => {
    const { workspaceId } = await workspace("Roles");
    await report(workspaceId, "A remark about gateways.");
    const member = await harness.member(workspaceId, "max.history@example.com", "member");
    await member.command("task.create", { workspaceId, play: "ask", inputs: { question: "What about gateways?" } });
    await harness.admin.command("member.set", { workspaceId, email: "max.history@example.com", role: "viewer" });
    let said = "";
    driver.script({ answerer: async ({ brain }) => {
      said = refusal(await brain("history.search", { query: "gateways" }));
      return "Nothing could be read.";
    } });
    await driver.drain();
    expect(said).toContain("no longer");
  });
});

describe("memory that names its sources", () => {
  it("keeps the records an entry came from, only if they are this workspace's, and shows them to agents that search memory", async () => {
    const { workspaceId, slug } = await workspace("Sourced", { dev: { tools: ["memory.propose", "memory.search", "history.search"] } });
    const other = await workspace("Elsewhere again");
    const first = await report(workspaceId, "The nightly sync fails when the vault is locked.");
    const foreign = await report(other.workspaceId, "Another workspace's private finding.");
    const seen: { proposed?: unknown; foreign?: string; unknown?: string; hit: string; shapes: string[]; own?: unknown } = { hit: "", shapes: [] };
    driver.script({
      dev: async ({ brain, offer }) => {
        const search = answerOf<Searched>(await brain("history.search", { query: "vault locked" }));
        seen.hit = search.hits[0]?.ref ?? "";
        seen.foreign = refusal(await brain("memory.propose", { name: "sync-notes", title: "Sync notes", text: "x", sources: [`goal:${foreign}`] }));
        seen.unknown = refusal(await brain("memory.propose", { name: "sync-notes", title: "Sync notes", text: "x", sources: ["event:a_nothing:1"] }));
        // Only a ref as history.search gives it, of a record that exists: no extra text, no event number that is not there.
        const real = seen.hit.split(":");
        for (const ref of [`goal:${first}:../..`, `${seen.hit}x`, `event:${real[1]}:999999`, `check:${"9".repeat(20)}`]) seen.shapes.push(refusal(await brain("memory.propose", { name: "sync-notes", title: "Sync notes", text: "x", sources: [ref] })));
        // What the run verified itself may name the goal it is part of.
        seen.own = answerOf(await brain("memory.propose", { name: "own-note", title: "Own note", text: "Verified in this run.", sources: [`goal:${offer.task.id}`] }));
        seen.proposed = answerOf(await brain("memory.propose", { name: "sync-lock", title: "Sync and the vault", type: "Runbook", text: "Unlock the vault before the nightly sync.", sources: [seen.hit, first] }));
        return "Proposed.";
      },
    });
    await harness.admin.command("task.create", { workspaceId, play: "report" });
    await driver.drain();
    expect(seen.hit).toMatch(/^event:a_/u);
    expect(seen.foreign).toContain("not a record of this workspace's history");
    expect(seen.unknown).toContain("not a record of this workspace's history");
    expect(seen.shapes).toHaveLength(4);
    for (const said of seen.shapes) expect(said).toMatch(/not a ref of the history|not a record of this workspace's history/u);
    expect(seen.own).toMatchObject({ status: "proposed" });
    const { proposals } = await harness.admin.query("memory.list", { workspaceId });
    expect(proposals).toMatchObject([{ name: "sync-lock", type: "Runbook", body: "Unlock the vault before the nightly sync.", sources: [seen.hit, `goal:${first}`] }, { name: "own-note", sources: [expect.stringMatching(/^goal:t_/u)] }]);
    const proposalId = (seen.proposed as { id: string }).id;
    await harness.admin.command("memory.decide", { workspaceId, proposalId, decision: "accept" });
    const file = fs.readFileSync(join(harness.dataDir, "workspaces", slug, "memory/sync-lock.md"), "utf8");
    expect(readConcept(file)).toMatchObject({ body: "Unlock the vault before the nightly sync.", facts: { type: "Runbook", trust: "human-reviewed", sources: [seen.hit, `goal:${first}`] } });
    const found: unknown[] = [];
    driver.script({ dev: async ({ brain }) => {
      found.push(answerOf(await brain("memory.search", { query: "nightly sync" })));
      return "Looked.";
    } });
    await harness.admin.command("task.create", { workspaceId, play: "report" });
    await driver.drain();
    expect(found[0]).toMatchObject({ results: [{ name: "sync-lock", sources: [seen.hit, `goal:${first}`] }] });
  });
});
