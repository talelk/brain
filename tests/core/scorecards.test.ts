import type { JsonValue, PackInfo, PackScore } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { healsSql, workSql } from "../../apps/governor/src/reader/scores";
import { rememberOrigins, scoresNow } from "../../apps/governor/src/workspace/scores";
import { enrolRunner, type Driver, type Reply, type Script } from "./driver";
import { createHarness, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Scorecards of pack releases and rolling a release out step by step (docs/model.md, "Scorecards" and "A release is rolled out step by
 * step"): what each release's work came to is read from the record, and a release that did worse is not rolled out further without a reason.
 */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
let harness: Harness;
let driver: Driver;
let platformId: string;
const ids: Record<string, string> = {};

const play = 'title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "worker"\nreview_by = "checker"\ngoal = "{{what}}"\n';
const evalCase = '---\ntype: Evaluation\ntitle: A small job\n---\n\n```toml\ndescription = "A done job."\nkind = "success-cheap"\nagent = "worker"\ngoal = "A small job"\n[expect]\nacceptance = ["It is done"]\n```\n';
const broke: Reply = { outcome: "failed", result: "", failure: { reason: "limit", detail: "Out of turns", infrastructure: false } };
const quiet = '[healing]\nmode = "off"\n[learning]\nmode = "off"\n';

/** A goal's words say how it goes: `break` fails the work, `redo` is sent back once, anything else passes at once. */
const sentBack = new Set<string>();
const scripts: Script = {
  worker: ({ offer }) => (offer.task.goal.includes("break") ? broke : { result: "Done.", usage: { inputTokens: 1000, outputTokens: 200, microUsd: 3000, turns: 1 } }),
  checker: ({ offer }) => {
    const work = JSON.stringify(offer);
    if (!work.includes("Job b redo") || sentBack.has("b")) return pass();
    sentBack.add("b");
    return fail("Say more.");
  },
  "workspace-healer": () => "No configuration cause: the work ran out of turns.",
  // The test of each tool of a pack passes.
  "@verify": ({ offer }) => ({ result: "", output: { verification: (offer.verify ?? []).map((item) => ({ kind: item.kind, name: item.name, pass: true })) } }),
};

const run = async (name: string, ...goals: string[]): Promise<string[]> => {
  const made: string[] = [];
  for (const what of goals) made.push((await harness.admin.command("task.create", { workspaceId: ids[name]!, play: "job", inputs: { what } })).taskId);
  await driver.drain();
  return made;
};
const five = (name: string, broken: number, tag: string): Promise<string[]> => run(name, ...[1, 2, 3, 4, 5].map((n) => `Job ${tag} ${n}${n <= broken ? " break" : ""}`));
const release = async (): Promise<number> => (await harness.admin.command("pack.release", { workspaceId: platformId, name: "base" })).version;
const base = async (): Promise<PackInfo> => { clock.advance(60_000); return (await harness.admin.query("packs.list", {})).packs.find((pack) => pack.name === "base")!; };
const scores = async (): Promise<readonly PackScore[]> => (await base()).scores;
const pins = async (): Promise<Record<string, number>> => Object.fromEntries((await base()).usedBy.map((use) => [use.slug, use.pin]));
const roll = (input: { pack?: string; workspaces?: string[]; to?: number; override?: string }) => harness.admin.command("packs.updateAll", { workspaceId: platformId, ...input });
const brainToml = async (name: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId: ids[name]!, path: "brain.toml" })).content;
const updated = (name: string): Array<Record<string, JsonValue>> => (harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE type='packs.updated' AND workspace_id=? ORDER BY seq").all(ids[name]) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as Record<string, JsonValue>);

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS });
  driver = await enrolRunner(harness, scripts);
  for (const name of ["Alpha", "Beta", "Gamma"]) ids[name.toLowerCase()] = (await makeWorkspace(harness, name, { packs: ["base"], plays: { job: play }, brain: quiet, memory: name === "Alpha" ? { "eval-small": evalCase } : {} })).workspaceId;
  ({ workspaceId: platformId } = await makeWorkspace(harness, "Brain admin", { platform: "admin", packs: ["base", "platform"], brain: quiet }));
});
afterAll(() => harness.close());

describe("a scorecard", () => {
  it("counts each goal of a release once, says how it went and what it used, and says there is not enough under five goals", async () => {
    await run("alpha", "Job a", "Job b redo", "Job c break", "Job d");
    expect(await scores()).toMatchObject([{ release: 0, current: true, goals: 4, enough: false, verified: 3, firstPass: 2, failed: 1, heals: 0, interventions: 0 }]);
    // A fifth makes it enough. Its worker called a tool of its own twice and one of Brain's, which the medians count.
    driver.script({ worker: async ({ event }) => {
      for (const n of [1, 2]) await event({ kind: "native.call", callId: `n${n}`, name: "bash", input: { command: `ls ${n}` } });
      return { result: "Done.", usage: { inputTokens: 5000, outputTokens: 100, microUsd: 9000, turns: 1 } };
    } });
    const [native] = await run("alpha", "Job e");
    driver.script({ worker: scripts["worker"]! });
    // The engine's own calls are counted on the attempt when it ends, since the events that say them are forgotten later.
    expect(harness.governor.gov.db.prepare("SELECT json_extract(a.payload_json, '$.native') AS n FROM tasks t JOIN attempts a ON a.task_id = t.id WHERE t.root_id=? AND a.kind='work'").all(native)).toEqual([{ n: 2 }]);
    const [shipped] = await scores();
    // The cheapest three of the five goals set the medians: 1200 tokens and 0.003 dollars each, the checker's own use not counted.
    expect(shipped).toMatchObject({ release: 0, goals: 5, enough: true, verified: 4, firstPass: 3, failed: 1, microUsd: 3000, tokens: 1200, calls: 0 });
    // Kept for the minute of the clock, then read again.
    const now = (await harness.admin.query("packs.list", {})).packs.find((pack) => pack.name === "base")!.scores[0]!.goals;
    await run("alpha", "Job f");
    expect((await harness.admin.query("packs.list", {})).packs.find((pack) => pack.name === "base")!.scores[0]!.goals).toBe(now);
    expect((await scores())[0]!.goals).toBe(now + 1);
  });

  it("reads the same when the snapshots it remembers are fewer than the work names", async () => {
    const whole = await scores();
    rememberOrigins(1);
    try { expect(await scores()).toEqual(whole); } finally { rememberOrigins(4096); }
  });

  it("leaves out evaluations, and an agent the workspace made its own; a person's decision and a heal are counted", async () => {
    const before = (await scores())[0]!;
    // A replay of a case is no work.
    await harness.admin.command("task.create", { workspaceId: ids["alpha"]!, evaluate: { cases: ["eval-small"] } });
    await driver.drain();
    expect((await scores())[0]).toEqual(before);
    // A workspace that replaced the agent's prompt runs its own agent, not the pack's.
    await harness.admin.command("file.write", { workspaceId: ids["gamma"]!, files: [{ path: "agents/worker/prompt.md", content: "You are our own worker.\n" }] });
    await run("gamma", "Job own");
    expect((await scores())[0]).toEqual(before);
    await harness.admin.command("file.delete", { workspaceId: ids["gamma"]!, paths: ["agents/worker/prompt.md"] });

    // Sent back twice with the same words, the work waits for a person, whose word then checks it: checked, though not at the first try.
    driver.script({ checker: () => fail("Not good enough.") });
    const [held] = await run("alpha", "Job held");
    driver.script({ checker: scripts["checker"]! });
    const waiting = step(await getTask(harness.admin, ids["alpha"]!, held!), "do");
    expect(waiting.state).toBe("needs_you");
    // While it waits it counts, as not checked: a release whose work stops at its check must not look as if it did none.
    expect((await scores())[0]).toMatchObject({ goals: before.goals + 1, verified: before.verified, waiting: before.waiting + 1 });
    await harness.admin.command("task.check", { workspaceId: ids["alpha"]!, taskId: waiting.id, pass: true, findings: "Good enough for me." });
    await driver.drain();
    expect((await scores())[0]).toMatchObject({ goals: before.goals + 1, verified: before.verified + 1, firstPass: before.firstPass, interventions: before.interventions + 1 });

    // A failed task that is looked into counts as a heal of the release.
    const { content } = await harness.admin.query("file.read", { workspaceId: ids["alpha"]!, path: "brain.toml" });
    await harness.admin.command("file.write", { workspaceId: ids["alpha"]!, files: [{ path: "brain.toml", content: content.replace('[healing]\nmode = "off"', "[healing]\nper_day = 1") }] });
    await run("alpha", "Job heal break");
    expect((await scores())[0]).toMatchObject({ goals: before.goals + 2, failed: before.failed + 1, heals: 1 });
    await harness.admin.command("file.write", { workspaceId: ids["alpha"]!, files: [{ path: "brain.toml", content }] });
  });

  it("is read along indexes", () => {
    const { db } = harness.governor.gov;
    for (const [sql, index] of [[workSql(), "tasks_workspace_created"], [healsSql(), "tasks_created_by"]] as const) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("w", 0) as Array<{ detail: string }>).map((row) => row.detail);
      expect(plan.join("\n")).toContain(index);
      expect(plan.filter((line) => /^SCAN /u.test(line))).toEqual([]);
    }
  });
});

describe("a rollout", () => {
  it("moves the workspaces chosen, and only them, to the release named", async () => {
    const tested = await harness.admin.command("task.create", { workspaceId: platformId, evaluate: { pack: "base" } });
    await driver.drain();
    expect(await release()).toBe(1);
    // A release's card names the test of exactly what it holds.
    expect((await scores()).find((score) => score.release === 1)?.evaluation).toMatchObject({ run: tested.taskId, failed: 0 });
    await expect(roll({ to: 1 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(roll({ pack: "base", to: 7 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(roll({ pack: "nothing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(roll({ pack: "base", workspaces: ["nowhere"] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(roll({ pack: "platform", workspaces: ["alpha"] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const done = await roll({ pack: "base", workspaces: ["alpha"], to: 1 });
    expect(done).toEqual({ updated: [{ slug: "alpha", name: "Alpha", packs: [{ pack: "base", from: 0, to: 1 }] }], failed: [], held: [] });
    expect(await pins()).toMatchObject({ alpha: 1, beta: 0, gamma: 0 });
    // A release nothing has run yet is listed, with nothing to say.
    expect((await scores()).map((score) => [score.release, score.goals > 0, score.enough])).toEqual([[1, false, false], [0, true, true]]);
  });

  it("is refused for a release checked ten points less often than the one before over five goals each, unless a person says why", async () => {
    await five("alpha", 0, "one");
    expect(await release()).toBe(2);
    // Chosen workspaces try it first: nothing speaks against it yet.
    await roll({ pack: "base", workspaces: ["beta"], to: 2 });
    await five("beta", 2, "two");
    expect((await scores()).slice(0, 2)).toMatchObject([{ release: 2, goals: 5, verified: 3, enough: true }, { release: 1, goals: 5, verified: 5, enough: true }]);

    const refusal = await roll({ pack: "base" }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "CONFLICT", problems: [{ path: "override" }], message: expect.stringContaining("base@2 did worse than base@1: 3 of 5 goals checked, against 5 of 5") });
    expect(await pins()).toMatchObject({ alpha: 1, beta: 2, gamma: 0 });
    await expect(roll({ pack: "base", workspaces: ["gamma"] })).rejects.toMatchObject({ code: "CONFLICT" });

    // Moving every pack holds this one back and moves the rest.
    const all = await roll({});
    expect(all.held).toEqual([{ pack: "base", release: 2, goals: 5, verified: 3, previous: 1, previousGoals: 5, previousVerified: 5 }]);
    expect(all.updated.flatMap((one) => one.packs.map((move) => move.pack))).not.toContain("base");
    expect(await pins()).toMatchObject({ alpha: 1, beta: 2, gamma: 0 });

    const done = await roll({ pack: "base", workspaces: ["gamma"], override: "The two failures were the network." });
    expect(done.updated).toEqual([{ slug: "gamma", name: "Gamma", packs: [{ pack: "base", from: 0, to: 2 }] }]);
    expect(updated("gamma").at(-1)).toMatchObject({ packs: ["base@2"], from: ["base"], override: "The two failures were the network." });
  });

  it("puts workspaces back, to an earlier release or to the shipped version, without asking why", async () => {
    const back = await roll({ pack: "base", workspaces: ["beta", "gamma"], to: 1 });
    expect(back.updated.map((one) => [one.slug, one.packs])).toEqual([["beta", [{ pack: "base", from: 2, to: 1 }]], ["gamma", [{ pack: "base", from: 2, to: 1 }]]]);
    expect(updated("beta").at(-1)).not.toHaveProperty("override");
    const shipped = await roll({ pack: "base", workspaces: ["gamma"], to: 0 });
    expect(shipped.updated).toEqual([{ slug: "gamma", name: "Gamma", packs: [{ pack: "base", from: 1, to: 0 }] }]);
    expect(await brainToml("gamma")).toContain('packs = ["base"]');
    expect(await pins()).toMatchObject({ alpha: 1, beta: 1, gamma: 0 });
    // Without a release named a rollout goes only forward: what is on the latest is left alone, and nothing else moves back.
    expect((await roll({ pack: "base", workspaces: ["beta"], override: "Try it again." })).updated).toEqual([{ slug: "beta", name: "Beta", packs: [{ pack: "base", from: 1, to: 2 }] }]);
    await roll({ pack: "base", workspaces: ["beta"], to: 1 });
  });

  it("holds a required pack back also where another pack's release would bring it along", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Factory", { packs: ["software-factory"], brain: quiet });
    ids["factory"] = workspaceId;
    await harness.admin.command("pack.release", { workspaceId: platformId, name: "software-factory" });
    // The release of software-factory names base@2, which did worse.
    const all = await roll({ workspaces: ["factory"] });
    expect(all.held.map((one) => `${one.pack}@${one.release}`)).toEqual(["base@2"]);
    const brain = await brainToml("factory");
    expect(brain).not.toContain("base@2");
    expect((await scoresNow(harness.governor.gov, ["base"])).get("base")![0]).toMatchObject({ release: 2, enough: true });
  });
});
