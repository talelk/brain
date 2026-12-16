import type { JobOffer } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step } from "./work";

/**
 * What Brain took from the Open Factory Spec (docs/model.md, "Sampling", "An agent" and "Evaluation cases"): a step's `sample`, who may start an
 * agent, and the commits a case pins its replay to.
 */
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const play = (more: string, agent = "dev"): string => `title = "One"\n[[step]]\nid = "do"\nagent = "${agent}"\ngoal = "Do the work."\n${more}`;
const plays = {
  every: play('review_by = "critic"\n'),
  none: play('review_by = "critic"\nsample = 0\n'),
  half: play('review_by = "critic"\nsample = 50\n'),
  full: play('review_by = "critic"\nsample = 100\n'),
  lead: play("", "lead"),
};
let harness: Harness;
let driver: Driver;
let member: Client;
let admin: Client;
let workspaceId: string;
let checks = 0;

beforeAll(async () => {
  harness = await createHarness();
  ({ workspaceId } = await makeWorkspace(harness, "Open", {
    brain: '[[project]]\nname = "shop"\nrepo = "https://git.example/shop.git"\n',
    agents: { dev: {}, critic: {}, planner: {}, lead: { tools: ["task.create"] }, hand: { startedBy: ["lead"] }, picky: { startedBy: ["person", "play:lead"] } },
    plays,
  }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  admin = await harness.member(workspaceId, "amy@example.com", "admin");
  driver = await enrolRunner(harness, { dev: () => "Done.", hand: () => "Done.", picky: () => "Done.", critic: () => { checks += 1; return pass(); }, checker: () => pass() });
});
afterAll(() => harness.close());

const start = async (name: string): Promise<string> => step(await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: name })).taskId), "do").id;
const task = (taskId: string) => getTask(member, workspaceId, taskId);

describe("sampling of a step's judged results", () => {
  it("judges every result of a step with no sample, and of sample = 100", async () => {
    checks = 0;
    const ids = [await start("every"), await start("full")];
    await driver.drain();
    expect(checks).toBe(2);
    for (const id of ids) expect(await task(id)).toMatchObject({ state: "done", checks: [{ by: { id: "critic" }, pass: true }] });
    expect((await task(ids[0] as string)).sampledOut).toBeUndefined();
  });

  it("ends a result sampled out done with no check, says so on the task, in the record and in the proof, and never calls the reviewer", async () => {
    checks = 0;
    const id = await start("none");
    await driver.drain();
    const done = await task(id);
    expect(checks).toBe(0);
    expect(done).toMatchObject({ state: "done", checks: [], sampledOut: 0 });
    const sampled = harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='task.sampled'").all(`task:${id}`) as Array<{ payload: string }>;
    expect(sampled.map((row) => JSON.parse(row.payload))).toMatchObject([{ percent: 0, round: 1 }]);
    const goal = await task(done.rootId);
    expect(goal.proof?.summary).toMatchObject({ state: "done", verified: false });
    expect(goal.proof?.summary?.open).toEqual([{ kind: "unchecked", text: "do", sampled: 0 }]);
  });

  it("chooses by the task's id, so a share of the results is judged and the rest are not, and the two always add up", async () => {
    checks = 0;
    const ids: string[] = [];
    for (let at = 0; at < 24; at += 1) ids.push(await start("half"));
    await driver.drain();
    const out = (await Promise.all(ids.map(task))).filter((one) => one.sampledOut === 50).length;
    expect(out).toBeGreaterThan(0);
    expect(out).toBeLessThan(24);
    expect(checks + out).toBe(24);
  });

  it("is refused with approve at the file", async () => {
    const wrote = await admin.command("file.write", { workspaceId, files: [{ path: "plays/refused.toml", content: play("review_by = \"critic\"\nsample = 10\napprove = true\n") }] }).then(() => "written", (e: Error & { problems?: Array<{ message: string }> }) => `${e.message} ${(e.problems ?? []).map((problem) => problem.message).join(" ")}`);
    expect(wrote).toContain("sample is not for a step with approve, candidates or judge");
  });
});

describe("who may start an agent", () => {
  it("refuses at the file a Play step that names an agent which does not take it, in words", async () => {
    const wrote = await admin.command("file.write", { workspaceId, files: [{ path: "plays/wrong.toml", content: play("", "hand") }] }).then(() => "written", (e: Error & { problems?: Array<{ message: string }> }) => `${e.message} ${(e.problems ?? []).map((problem) => problem.message).join(" ")}`);
    expect(wrote).toContain("hand takes work only from lead, not from play:wrong");
    const unknown = await admin.command("file.write", { workspaceId, files: [{ path: "agents/odd/agent.toml", content: 'description = "Odd."\nstarted_by = ["play:nowhere"]\n' }, { path: "agents/odd/prompt.md", content: "Odd.\n" }] }).then(() => "written", (e: Error & { problems?: Array<{ message: string }> }) => (e.problems ?? []).map((problem) => problem.message).join(" "));
    expect(unknown).toContain('started_by names "play:nowhere"');
  });

  it("refuses a sub-task of an agent that is not a starter, in words, and takes one that is", async () => {
    const answers: string[] = [];
    driver.script({
      lead: async (turn) => {
        for (const agent of ["hand", "picky", "dev"]) {
          const answer = await turn.brain("task.create", { title: agent, goal: "Work.", agent });
          answers.push(answer.state === "failed" ? answer.error : answer.state);
        }
        return "Done.";
      },
    });
    const id = await start("lead");
    await driver.step();
    expect(answers).toEqual(["done", expect.stringContaining("picky takes work only from person, play:lead, not from lead"), "done"]);
    driver.script({ lead: () => "Done.", hand: () => "Done.", dev: () => "Done.", picky: () => "Done.", critic: () => pass(), checker: () => pass() });
    await driver.drain();
    expect((await task(id)).state).toBe("done");
  });

  it("refuses a person who adds a task or hands one over to an agent that does not take a person", async () => {
    const { taskId } = await member.command("task.create", { workspaceId, play: "every" });
    const goal = await task(taskId);
    const refused = await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "add", title: "More", goal: "More.", agent: "hand" }] }).then(() => "added", (e: Error) => e.message);
    expect(refused).toBe("hand takes work only from lead, not from person");
    const handed = await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "change", id: step(goal, "do").id, agent: "hand" }] }).then(() => "changed", (e: Error) => e.message);
    expect(handed).toBe("hand takes work only from lead, not from person");
    expect(await member.command("task.edit", { workspaceId, taskId, changes: [{ op: "add", title: "More", goal: "More.", agent: "picky" }] })).toBeDefined();
    await member.command("task.stop", { workspaceId, taskId }).catch(() => undefined);
    while (await driver.step()) { /* what stopping left */ }
  });
});

describe("a case pinned to commits", () => {
  const caseFile = (toml: string): string => `---\ntype: Evaluation\ntitle: Pinned\n---\n\n\`\`\`toml\n${toml}\n\`\`\`\n`;
  const body = (more: string): string => `description = "Pinned."\nkind = "success-cheap"\nagent = "dev"\ngoal = "Do the work."\n${more}\n[expect]\nacceptance = []\n`;

  it("refuses a case that names a project the workspace lacks or a commit that is not a full one", async () => {
    const wrote = (more: string) => admin.command("file.write", { workspaceId, files: [{ path: "memory/eval-pinned.md", content: caseFile(body(more)) }] }).then(() => "written", (e: Error & { problems?: Array<{ message: string }> }) => (e.problems ?? []).map((problem) => problem.message).join(" "));
    expect(await wrote(`commits = { site = "${SHA}" }`)).toContain('commits names the project "site"');
    expect(await wrote('commits = { shop = "main" }')).toContain("a full commit id");
    expect(await wrote(`commits = { shop = "${SHA}" }`)).toBe("written");
  });

  it("is replayed on the commit it names, whatever the branch holds, and a task's draft names the commits it worked on", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    driver.script({ dev: (turn: { offer: JobOffer }) => { seen.push(Object.fromEntries(turn.offer.projects.map((project) => [project.name, project.baseCommit]))); return "Done."; }, checker: () => pass(), critic: () => pass() });
    await admin.command("task.create", { workspaceId, evaluate: { cases: ["eval-pinned"] } });
    await driver.drain();
    expect(seen).toEqual([{ shop: SHA }]);

    // A task that worked on a commit leaves it in the draft of its case.
    driver.script({ dev: () => ({ result: "Done.", baseCommits: { shop: OTHER } }), critic: () => pass(), checker: () => pass() });
    const id = await start("every");
    await driver.drain();
    const draft = await admin.query("file.read", { workspaceId, path: `work/${id}/evaluation.md` });
    expect(draft.content).toContain(`commits = { shop = "${OTHER}" }`);
  });
});
