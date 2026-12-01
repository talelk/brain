import type { JobOffer, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { explores, runsOf } from "../../apps/governor/src/tasks/stats";
import { enrolRunner, modelTokenOf, type Driver, type Reply } from "./driver";
import { createHarness, type Harness } from "./harness";
import { fail, getTask, makeWorkspace, pass, step, testClock } from "./work";

/** Choosing a model by results (docs/model.md): the cheapest that has proved itself does the work, and the record says why. */
const clock = testClock();
const upstream: string[] = [];
let answer: (url: string) => Response = () => Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
let harness: Harness;
let driver: Driver;
/** What the checker says of the next checks, first first; a pass when nothing is left. */
const verdicts: Reply[] = [];

const model = (name: string, price: number | undefined, data = ""): string =>
  `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\n${price === undefined ? "" : `input_usd_per_mtok = ${price}\noutput_usd_per_mtok = ${price}\n`}${data}`;
const brain = `${model("small", 0.1)}${model("main", 2)}`;
const agent = (more: string): string => `description = "Writes."\nengine = ["fixture"]\n${more}\n[limits]\nspend_usd = 0\n`;
const routed = agent('[routing]\nmodels = ["small", "main"]\nmin_samples = 3\nmin_acceptance = 0.6');
const play = 'title = "Report"\n[[step]]\nid = "write"\nagent = "dev"\nreview_by = "checker"\ngoal = "Write the report."\n';

let workspaceId: string;
const write = async (path: string, content: string): Promise<void> => void (await harness.admin.command("file.write", { workspaceId, files: [{ path, content }] }));
/** A goal whose step is not one of the tenth that tries another model, which its id says. */
const start = async (): Promise<string> => {
  for (;;) {
    const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
    if (!explores(step(await getTask(harness.admin, workspaceId, taskId), "write").id)) return taskId;
    await harness.admin.command("task.stop", { workspaceId, taskId });
  }
};
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
/** The work of the step, as the record holds it. */
const work = async (goalId: string): Promise<Task> => getTask(harness.admin, workspaceId, step(await getTask(harness.admin, workspaceId, goalId), "write").id);
/** Finishes an attempt having cost `microUsd`, as an engine with no gateway reports it. */
const done = async (offer: JobOffer, microUsd: number): Promise<void> => { expect((await driver.complete(offer, { result: "Written.", usage: { inputTokens: 100, outputTokens: 50, microUsd } })).ok).toBe(true); };
const results = async (n: number, microUsd: number): Promise<void> => {
  for (let at = 0; at < n; at += 1) {
    await start();
    await done(await claim(), microUsd);
    await driver.drain();
  }
  // What was read of the agent's results is read again after ten minutes.
  clock.advance(11 * 60_000);
};

beforeAll(async () => {
  harness = await createHarness({ clock, fetch: (input) => { const url = String(input); upstream.push(url); return Promise.resolve(answer(url)); } });
  driver = await enrolRunner(harness, { checker: () => verdicts.shift() ?? pass(), dev: () => "Written.", planner: () => ({ output: { summary: "p", tasks: [] } }) });
  ({ workspaceId } = await makeWorkspace(harness, "Reports", { agents: { dev: {}, checker: {}, planner: {} }, plays: { report: play }, brain }));
  await write("agents/dev/agent.toml", agent('model = "small"'));
});
afterAll(() => harness.close());

describe("an agent's route", () => {
  it("is refused in a file that names a model beside it, or one the workspace lacks", async () => {
    await expect(write("agents/dev/agent.toml", agent('model = "main"\n[routing]\nmodels = ["small", "main"]'))).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    await expect(write("agents/dev/agent.toml", agent('[routing]\nmodels = ["small", "ghost"]'))).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    await expect(write("agents/dev/agent.toml", agent('[routing]\nmodels = ["small"]'))).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
  });

  it("gives the trusted model until the cheaper one has proved itself, then the cheaper one, and says why", async () => {
    await write("agents/dev/agent.toml", routed);
    const first = await start();
    const unproven = await claim();
    expect(unproven.model.routes.map((route) => route.route)).toEqual(["main"]);
    await done(unproven, 90_000);
    await driver.drain();
    expect((await work(first)).attempts.find((attempt) => attempt.kind === "work")?.route).toMatchObject({ model: "main", why: "unproven", trusted: "main" });
    // The check goes to the trusted model: only work is routed.
    expect((await work(first)).attempts.find((attempt) => attempt.kind === "check")?.route).toBeUndefined();

    // The cheaper model earns three accepted results.
    await write("agents/dev/agent.toml", agent('model = "small"'));
    await results(3, 20_000);
    await write("agents/dev/agent.toml", routed);
    const goal = await start();
    const proven = await claim();
    expect(proven.model.routes.map((route) => route.route)).toEqual(["small"]);
    const attempt = (await work(goal)).attempts.at(-1)!;
    expect(attempt.model).toBe("small");
    expect(attempt.route).toEqual({ model: "small", why: "proven", trusted: "main", samples: 3, accepted: 3, acceptance: 1, medianMicroUsd: 20_000, similar: true });

    // The gateway tries the chosen model first, then the trusted one.
    upstream.length = 0;
    answer = (url) => (url.startsWith("https://small.") ? Response.json({ error: { message: "quota" } }, { status: 429 }) : Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    await harness.anonymous.fetch("/model/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${await modelTokenOf(driver, proven)}` }, body: JSON.stringify({ messages: [] }) }).then((response) => response.text());
    expect(upstream).toEqual(["https://small.example/v1/chat/completions", "https://main.example/v1/chat/completions"]);

    // A check that sends it back: the next round goes to the trusted model.
    verdicts.push(fail("The figures are missing."));
    await done(proven, 20_000);
    expect((await driver.step())?.kind).toBe("check");
    const second = await claim();
    expect([second.task.round, second.model.routes.map((route) => route.route)]).toEqual([2, ["main"]]);
    expect((await work(goal)).attempts.at(-1)?.route).toMatchObject({ model: "main", why: "escalated" });
    await done(second, 90_000);
    await driver.drain();
  });

  it("does not go to the trusted model for a round a change of plan started: nothing was sent back", async () => {
    clock.advance(11 * 60_000);
    const goal = await start();
    const first = await claim();
    await harness.admin.command("task.steer", { workspaceId, taskId: goal, instruction: "Use the new figures." });
    const replan = await claim();
    expect(replan.kind).toBe("plan");
    await driver.complete(replan, { result: JSON.stringify({ summary: "again", keep: [], drop: [], add: [], redo: [{ id: replan.context.replan!.tasks[0]!.id, why: "Use the new figures." }] }) });
    const need = (await getTask(harness.admin, workspaceId, goal)).needs;
    await harness.admin.command("task.confirm", { workspaceId, taskId: goal, ...(need?.kind === "confirm-plan" && need.proposal ? { proposal: need.proposal } : {}) });
    await driver.complete(first, { outcome: "held", yield: { reason: "steer" } });
    const again = await claim();
    expect(again.task.round).toBe(2);
    expect((await work(goal)).attempts.at(-1)?.route?.why).not.toBe("escalated");
    await harness.admin.command("task.stop", { workspaceId, taskId: goal });
    while (await driver.step()) { /* what stopping left */ }
  });

  it("keeps a run that goes on on its model, goes to the trusted one after a failure of its own, and counts no replay and no lost run", async () => {
    clock.advance(11 * 60_000);
    const goal = await start();
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["small"]);
    // A run the infrastructure lost is tried again on the same model.
    await driver.complete(offer, { outcome: "failed", result: "", failure: { reason: "runner", detail: "lost", infrastructure: true } });
    clock.advance(60_000);
    const again = await claim();
    expect(again.model.routes.map((route) => route.route)).toEqual(["small"]);
    await driver.complete(again, { outcome: "failed", result: "", failure: { reason: "engine", cause: "bad-answer", detail: "no answer in the shape asked for", infrastructure: false } });
    clock.advance(60_000);
    const retried = await claim();
    expect(retried.model.routes.map((route) => route.route)).toEqual(["main"]);
    await done(retried, 90_000);
    await driver.drain();
    // The cheaper model's run failed and the trusted one's result is what the check passed: each model is judged on its own result.
    const task = await work(goal);
    const runs = () => runsOf(harness.governor.gov.db, workspaceId, "dev", clock.now);
    const before = runs();
    harness.governor.gov.db.prepare("UPDATE tasks SET created_by='eval:x:case' WHERE id=?").run(task.id);
    // What a replay did counts nowhere: its two runs are gone.
    const gone = before.map((run) => JSON.stringify(run));
    for (const run of runs()) gone.splice(gone.indexOf(JSON.stringify(run)), 1);
    expect(gone.map((run) => JSON.parse(run) as unknown)).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: "small", first: true, accepted: false, done: false, verified: false, failures: 1, microUsd: 0 }),
      expect.objectContaining({ model: "main", first: false, accepted: true, done: true, verified: true, failures: 0, microUsd: 90_000 }),
    ]));
    expect(gone).toHaveLength(2);
  });

  it("lets data clearance filter the candidates before any result counts", async () => {
    clock.advance(11 * 60_000);
    await write("brain.toml", `name = "Reports"\npacks = ["core"]\ndata = "confidential"\n${model("small", 0.1)}${model("main", 2, 'data = "confidential"\n')}`);
    await start();
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["main"]);
    await done(offer, 90_000);
    await driver.drain();
    await write("brain.toml", `name = "Reports"\npacks = ["core"]\n${brain}`);
  });

  it("is told to the planner and shown in Insights", async () => {
    clock.advance(11 * 60_000);
    await harness.admin.command("task.create", { workspaceId, goal: "Write about the quarter." });
    const plan = await claim();
    expect(plan.kind).toBe("plan");
    expect(plan.context.catalog.agents.find((one) => one.name === "dev")?.description).toMatch(/\(accepted first time \d+ of \d+, median \$0\.\d\d\)$/u);
    await driver.complete(plan, { output: { summary: "Nothing.", tasks: [{ title: "a", goal: "A.", agent: "dev", after: [] }] } });
    await harness.admin.command("workspace.stopAll", { workspaceId });
    const { routes } = await harness.admin.query("insights", { workspaceId, days: 7 });
    const small = routes.find((row) => row.agent === "dev" && row.model === "small")!;
    expect(small).toMatchObject({ engine: "fixture", routing: "candidate", chosen: true, workspaceSlug: "reports" });
    expect(small.acceptance).toBeGreaterThan(0.6);
    expect(routes.find((row) => row.agent === "dev" && row.model === "main")).toMatchObject({ routing: "trusted" });
    expect(routes.find((row) => row.agent === "dev" && row.model === "main")?.chosen).toBeUndefined();
  });

  it("never takes a cheaper model for proven on results another model made good", async () => {
    clock.advance(11 * 60_000);
    const failures = runsOf(harness.governor.gov.db, workspaceId, "dev", clock.now).filter((run) => run.model === "small" && run.accepted === false).length;
    for (let made = 0; made < 6;) {
      const { taskId } = await harness.admin.command("task.create", { workspaceId, play: "report" });
      if (!explores(step(await getTask(harness.admin, workspaceId, taskId), "write").id)) { await harness.admin.command("task.stop", { workspaceId, taskId }); continue; }
      // The tenth that tries a model tries the least tried one, here the cheaper: it fails, and the trusted one does the work.
      const first = await claim();
      if (first.model.routes[0]!.route !== "small") { await done(first, 90_000); await driver.drain(); clock.advance(11 * 60_000); continue; }
      await driver.complete(first, { outcome: "failed", result: "", failure: { reason: "engine", cause: "bad-answer", detail: "garbage", infrastructure: false } });
      clock.advance(60_000);
      await done(await claim(), 90_000);
      await driver.drain();
      clock.advance(11 * 60_000);
      made += 1;
    }
    const small = runsOf(harness.governor.gov.db, workspaceId, "dev", clock.now).filter((run) => run.model === "small");
    expect(small.filter((run) => run.accepted === false)).toHaveLength(failures + 6);
    await start();
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["main"]);
    await done(offer, 90_000);
    await driver.drain();
  });
});
