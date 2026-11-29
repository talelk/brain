import type { JobOffer, VerificationRow } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver, type Reply, type Turn } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, step } from "./work";

/** Verification (docs/model.md, "Verification"): what Brain proves of work by code, before and instead of a model. */
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;

const project = (name: string, verify: readonly string[]): string => `[[project]]\nname = "${name}"\nrepo = "https://git.example/${name}.git"\nverify = ${JSON.stringify(verify)}\n`;
const one = (id: string, more: string): string => `title = "${id}"\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "Do the work."\n${more}`;
const plays = {
  proven: one("proven", 'verify = [{ file = "report.md" }, { command = "pnpm test", project = "shop" }, { tool = "health.read", with = { name = "api" }, expect = "result.ok == true" }]\n'),
  reviewed: one("reviewed", 'review_by = "critic"\nverify = [{ command = "make check" }]\n'),
  files: one("files", 'verify = [{ file = "/out/report.md" }]\n'),
  plain: one("plain", ""),
  twice: one("twice", 'candidates = 2\njudge = "critic"\nverify = [{ command = "make check" }]\n'),
  signed: one("signed", 'approve = true\nverify = [{ command = "make check" }]\n'),
  bounded: `[budget]\ngoal_tokens = 20000\n${one("bounded", 'review_by = "critic"\nverify = [{ command = "make check" }]\n')}`.replace(/^(\[budget\]\ngoal_tokens = 20000\n)(title = "bounded"\n)/u, "$2$1"),
};

/** What a runner reports of the verifications it was offered: all pass, but those named. */
const ran = (turn: Turn, failing: readonly string[] = []): Reply => {
  const rows = (turn.offer.verify ?? []).map((item): VerificationRow => {
    const failed = failing.includes(item.name);
    return { kind: item.kind, name: item.name, pass: !failed, ...(item.kind === "command" ? { exit: failed ? 1 : 0 } : {}), tail: failed ? "1 test failed: total is wrong" : "ok" };
  });
  return { result: "verified", output: { verification: rows as never } };
};
const kept: Reply = { result: "Saved the report.", files: { "report.md": "# Report" } };
const kinds = (offers: readonly JobOffer[]): string[] => offers.map((offer) => (offer.verify ? "verify" : offer.kind));

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Proof", {
    brain: `${project("shop", ["pnpm lint"])}${project("site", ["pnpm build"])}`,
    agents: { dev: { native: "all" }, critic: {}, planner: {} },
    tools: { "health.read": 'description = "Reads the health of a service."\neffect = "read"\nneeds = ["curl"]\nsecrets = ["health"]\n[inputs.name]\ntype = "string"\nrequired = true\n' },
    plays,
  }));
  await harness.admin.command("secret.set", { workspaceId, name: "health", value: "secret-value" });
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness);
});
afterAll(() => harness.close());

const start = async (play: string): Promise<string> => (await member.command("task.create", { workspaceId, play })).taskId;
const task = (taskId: string) => getTask(member, workspaceId, taskId);
const stop = (taskId: string) => member.command("task.stop", { workspaceId, taskId }).catch(() => undefined);

describe("a step's verify", () => {
  it("runs on the work with no model: a failed command starts another round and no reviewer is asked", async () => {
    let round = 0;
    driver.script({ dev: () => kept, "@verify": (turn) => ran(turn, (round += 1) === 1 ? ["shop: pnpm test"] : []), checker: () => { throw new Error("no model checks a verified step"); } });
    const taskId = await start("proven");
    const offers = await driver.drain();
    expect(kinds(offers)).toEqual(["work", "verify", "work", "verify"]);
    const verify = offers[1] as JobOffer;
    expect(verify).toMatchObject({ kind: "check", agent: { name: "dev" } });
    expect(verify.verify).toEqual([
      { kind: "command", name: "shop: pnpm test", command: "pnpm test", project: "shop" },
      { kind: "tool", name: "health.read", tool: "health.read", input: { name: "api" }, expect: "result.ok == true" },
    ]);
    // The tool is offered to the check although the agent does not have it, and the work's files and state are there to look at.
    expect(verify.tools.map((tool) => tool.name)).toEqual(["health.read"]);
    expect(verify.context.review?.[0]?.files.map((file) => file.name)).toEqual(["report.md"]);
    expect(offers[2]?.task.findings.join()).toContain("the command `shop: pnpm test` failed with exit code 1");
    expect(offers[2]?.task.findings.join()).toContain("total is wrong");

    const done = await task(step(await task(taskId), "do").id);
    expect(done.state).toBe("done");
    // Brain's check, never the agent whose sandbox ran it.
    expect(done.checks.map((check) => [check.by.id, check.pass])).toEqual([["brain", false], ["brain", true]]);
    expect(done.checks[1]?.verification).toEqual([
      { kind: "file", name: "report.md", pass: true },
      { kind: "command", name: "shop: pnpm test", pass: true, exit: 0, tail: "ok" },
      { kind: "tool", name: "health.read", pass: true, tail: "ok" },
    ]);
    expect(done.attempts.map((attempt) => [attempt.kind, attempt.verify ?? false])).toEqual([["work", false], ["check", true], ["work", false], ["check", true]]);
    expect((await task(taskId)).state).toBe("done");
  });

  it("leases a verifying tool its secret, and gives a check that runs no model no model token", async () => {
    let asked: { secret?: unknown; token?: string; other?: string } = {};
    driver.script({ dev: () => kept, "@verify": async (turn) => {
      const code = async (run: () => Promise<unknown>): Promise<string> => run().then(() => "allowed", (error: { code?: string }) => error.code ?? "refused");
      asked = {
        secret: await turn.post("secret", { name: "health", use: { tool: "health.read" } }),
        token: await code(() => turn.post("model-token", {})),
        other: await code(() => turn.post("secret", { name: "health", use: { tool: "other.tool" } })),
      };
      return ran(turn);
    } });
    await start("proven");
    await driver.drain();
    expect(asked).toEqual({ secret: { value: "secret-value" }, token: "FORBIDDEN", other: "FORBIDDEN" });
  });

  it("takes a row the runner did not report as not passed", async () => {
    driver.script({ dev: () => kept, "@verify": () => ({ result: "", output: { verification: [] } }) });
    const taskId = await start("reviewed");
    await driver.step();
    await driver.step();
    const checks = (await task(taskId)).checks;
    expect(checks).toMatchObject([{ by: { id: "brain" }, pass: false, findings: expect.stringContaining("make check") as string }]);
    await stop(taskId);
  });

  it("gives the step's reviewer what was verified once it passes", async () => {
    driver.script({ dev: () => kept, "@verify": (turn) => ran(turn), critic: () => pass("Reads well.") });
    const taskId = await start("reviewed");
    const offers = await driver.drain();
    expect(kinds(offers)).toEqual(["work", "verify", "check"]);
    expect(offers[2]).toMatchObject({ agent: { name: "critic" }, context: { verification: [{ kind: "command", name: "make check", pass: true, tail: "ok" }] } });
    const done = await task(step(await task(taskId), "do").id);
    expect(done.checks.map((check) => check.by.id)).toEqual(["brain", "critic"]);
    expect(done.state).toBe("done");
  });

  it("fails a missing file without a runner, and passes a kept one with no checker", async () => {
    let tries = 0;
    driver.script({ dev: () => ((tries += 1) === 1 ? "Nothing to show." : kept), "@verify": () => { throw new Error("a file is looked up by the Governor"); } });
    const taskId = await start("files");
    expect(kinds(await driver.drain())).toEqual(["work", "work"]);
    const done = await task(step(await task(taskId), "do").id);
    expect(done.checks.map((check) => [check.by.id, check.pass, check.verification?.[0]?.name])).toEqual([["brain", false, "report.md"], ["brain", true, "report.md"]]);
    expect(done.state).toBe("done");
  });

  it("asks a person at once when the same command fails the same way twice", async () => {
    driver.script({ dev: () => kept, "@verify": (turn) => ran(turn, ["make check"]) });
    const taskId = await start("reviewed");
    expect(kinds(await driver.drain())).toEqual(["work", "verify", "work", "verify"]);
    const stuck = step(await task(taskId), "do");
    expect(stuck).toMatchObject({ state: "needs_you", needs: { kind: "check", repeated: true } });
    await member.command("task.check", { workspaceId, taskId: stuck.id, pass: true });
    // A person's pass over what code could not prove: done, never verified, on the step, the goal, its chain and its proof.
    const done = await task(taskId);
    expect([done.state, step(done, "do").waived, (await task(stuck.id)).waived]).toEqual(["done", true, true]);
    expect((await member.query("tasks.list", { workspaceId, rootsOnly: true })).tasks.find((one) => one.id === taskId)?.links).toEqual(["done"]);
    expect(done.proof?.summary).toMatchObject({ waived: true, verified: false, verifications: { passing: 0, total: 1 } });
  });

  it("says as much of work a person accepts when its verification never ran", async () => {
    driver.script({ dev: () => kept, "@verify": () => ({ outcome: "failed", result: "", failure: { reason: "engine", detail: "no sandbox", infrastructure: false } }) });
    const taskId = await start("reviewed");
    await driver.drain();
    const stuck = step(await task(taskId), "do");
    expect(stuck).toMatchObject({ state: "needs_you", needs: { kind: "check", findings: expect.stringContaining("did not run") as string } });
    await member.command("task.check", { workspaceId, taskId: stuck.id, pass: true });
    expect([(await task(taskId)).state, step(await task(taskId), "do").waived, (await task(taskId)).proof?.summary?.verified]).toEqual(["done", true, false]);
  });

  it("verifies the candidate the judge kept, and signs off only after it", async () => {
    driver.script({ dev: () => kept, critic: () => ({ output: { keep: 1, findings: "the first" } }), "@verify": (turn) => ran(turn) });
    const debated = await start("twice");
    expect(kinds(await driver.drain())).toEqual(["work", "work", "judge", "verify"]);
    expect((await task(debated)).state).toBe("done");
    const signed = await start("signed");
    await driver.drain();
    expect(step(await task(signed), "do")).toMatchObject({ state: "needs_you", needs: { kind: "sign-off" } });
    await stop(signed);
  });
});

describe("a project's verify", () => {
  it("runs after work that changed that project, planned work too, and only then, and leaves the check to a reviewer", async () => {
    driver.script({
      planner: () => ({ output: { summary: "two", tasks: [{ title: "Change", goal: "Change the shop.", agent: "dev", after: [] }, { title: "Describe", goal: "Describe it.", agent: "dev", after: ["Change"] }] } }),
      // The second task starts from the first one's change and pushes it on, having changed nothing itself.
      dev: (turn) => (turn.offer.task.title === "Change" ? { result: "Changed.", patch: "diff", stateCommits: { shop: "a".repeat(40) } } : { result: "Described.", patch: "diff", stateCommits: { shop: "b".repeat(40) }, changed: [] }),
      "@verify": (turn) => ran(turn), checker: () => pass(),
    });
    const { taskId } = await member.command("task.create", { workspaceId, goal: "Improve the shop" });
    await driver.drain();
    await member.command("task.confirm", { workspaceId, taskId });
    const offers = await driver.drain();
    // The agent's own tree answers a project's command: what passes it is still judged, by a reviewer who is told so.
    expect(offers.map((offer) => [offer.verify ? "verify" : offer.kind, offer.task.title])).toEqual([["work", "Change"], ["verify", "Change"], ["check", "Change"], ["work", "Describe"], ["check", "Describe"]]);
    expect(offers[1]?.verify).toEqual([{ kind: "command", name: "shop: pnpm lint", command: "pnpm lint", project: "shop" }]);
    expect(offers[2]).toMatchObject({ agent: { name: "checker" }, context: { verification: [{ kind: "command", name: "shop: pnpm lint", pass: true }] } });
    const done = await task(taskId);
    expect([done.state, done.checks.filter((check) => check.taskId === done.subtasks.find((sub) => sub.title === "Change")?.id).map((check) => check.by.id)]).toEqual(["done", ["brain", "checker"]]);
  });

  it("still runs when a later attempt of the same task changed nothing more, and not for a change that was undone", async () => {
    let tries = 0;
    driver.script({ dev: () => ((tries += 1) === 1 ? { result: "Half.", patch: "diff", stateCommits: { site: "c".repeat(40) } } : { result: "Done.", patch: "diff", stateCommits: { site: "d".repeat(40) }, changed: [] }), "@verify": (turn) => ran(turn, tries === 1 ? ["site: pnpm build"] : []), checker: () => pass() });
    const taskId = await start("plain");
    const offers = await driver.drain();
    expect(kinds(offers)).toEqual(["work", "verify", "work", "verify", "check"]);
    expect((await task(taskId)).state).toBe("done");

    driver.script({ dev: () => ({ result: "Undone.", stateCommits: {}, changed: ["site"] }), checker: () => pass() });
    await start("plain");
    expect(kinds(await driver.drain())).toEqual(["work", "check"]);
  });

  it("needs a runner that can run commands", async () => {
    const bare = await enrolRunner(harness, {}, { capabilities: ["curl"], name: "no sandbox" });
    driver.script({ dev: () => kept, "@verify": (turn) => ran(turn), critic: () => pass() });
    const taskId = await start("reviewed");
    await driver.step();
    expect(await bare.claim()).toBeNull();
    await driver.drain();
    expect((await task(taskId)).state).toBe("done");
  });

  it("runs when the goal's limit is used up: it calls no model, and the review that does waits", async () => {
    driver.script({ dev: () => ({ ...kept, usage: { inputTokens: 20_000 } }), "@verify": (turn) => ran(turn), critic: () => pass() });
    const taskId = await start("bounded");
    expect(kinds(await driver.drain())).toEqual(["work", "verify"]);
    expect(step(await task(taskId), "do")).toMatchObject({ state: "needs_you", needs: { kind: "checkpoint", reason: "budget" } });
    await stop(taskId);
  });
});

describe("what a workspace's files may say", () => {
  const write = (path: string, content: string) => harness.admin.command("file.write", { workspaceId, files: [{ path, content }] }).then(() => "saved", (error: { problems?: Array<{ message: string }> }) => (error.problems ?? []).map((problem) => problem.message).join("; "));

  it("refuses a verify that could change something, run what Brain does not know, or fill a value into a command", async () => {
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "tools/notify.send/tool.toml", content: 'description = "Sends."\neffect = "write"\n' }, { path: "tools/notify.send/run.sh", content: "#!/bin/sh\ncat\n" }] });
    const play = (verify: string) => write("plays/bad.toml", one("bad", `verify = [${verify}]\n`));
    expect(await play('{ command = "make", project = "nope" }')).toContain('the project "nope"');
    expect(await play('{ command = "echo {{issue}}" }')).toContain("nothing is filled into it");
    expect(await play('{ tool = "missing.tool" }')).toContain("does not exist");
    expect(await play('{ tool = "notify.send" }')).toContain("only a read tool");
    expect(await play('{ tool = "health.read" }')).toContain('needs the input "name"');
    expect(await play('{ tool = "health.read", with = { name = "a", other = 1 } }')).toContain('takes no input "other"');
    expect(await play('{ tool = "health.read", with = { name = "a" }, expect = "ok" }')).toContain("expect must be one comparison");
    expect(await play('{ file = "a.md", command = "make" }')).toContain("one of file, command or tool");
    expect(await play('{ file = "{{missing}}.md" }')).toContain("is not an input");
    expect(await write("plays/bad.toml", `${one("bad", "").replace('title = "bad"\n', 'title = "bad"\n[outcome]\nacceptance = ["{{nope}} is fixed"]\n')}`)).toContain("outcome: {{nope}} is not an input");
    expect(await write("plays/bad.toml", `title = "bad"\n[outcome]\nacceptance = ${JSON.stringify(Array.from({ length: 13 }, (_, at) => `c${at}`))}\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "x"\n`)).toContain("acceptance");
  });
});
