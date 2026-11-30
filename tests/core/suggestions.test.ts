import type { Suggestion } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { makeWorkspace, pass, testClock } from "./work";

/** Suggestions (docs/model.md): repeated goals are worth a Play, a weekly habit a schedule, found with no model. */
const clock = testClock(Date.UTC(2026, 10, 2, 9, 0, 0));
let harness: Harness;
let driver: Driver;

const plays = { tidy: 'title = "Tidy the backlog"\n[[step]]\nid = "do"\nagent = "worker"\ngoal = "Tidy the backlog."\n', ask: 'title = "Answer"\n[inputs.who]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "worker"\ngoal = "Answer {{who}}."\n' };
const goal = (n: number): string => `Summarise the open customer tickets of week ${n} and list the urgent ones`;

async function done(client: Client, workspaceId: string, input: { goal: string } | { play: string; inputs?: Record<string, string> }): Promise<string> {
  const { taskId } = await client.command("task.create", { workspaceId, ...input });
  await driver.drain();
  return taskId;
}
const suggestions = async (client: Client, workspaceId?: string): Promise<readonly Suggestion[]> => (await client.query("overview", workspaceId ? { workspaceId } : {})).suggestions;

beforeAll(async () => {
  harness = await createHarness({ clock });
  driver = await enrolRunner(harness, {
    checker: () => pass(),
    planner: () => ({ output: { summary: "Two steps", tasks: [{ title: "Read the tickets", goal: "Read the open tickets.", agent: "worker", after: [] }, { title: "List the urgent", goal: "List the urgent ones.", agent: "worker", after: ["Read the tickets"] }] } }),
    worker: () => "Done.",
  });
});
afterAll(() => harness.close());

describe("suggestions", () => {
  it("offers a Play for a goal typed three times, with the steps of its latest run, to admins only", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Support", { agents: { worker: {}, planner: {} }, plays, brain: '[limits]\nconfirm_plans = "auto"\n' });
    const member = await harness.member(workspaceId, "may@example.com", "member");
    await done(member, workspaceId, { goal: goal(1) });
    await done(member, workspaceId, { goal: goal(2) });
    expect(await suggestions(harness.admin, workspaceId)).toEqual([]);
    clock.advance(11 * 60_000);
    const latest = await done(member, workspaceId, { goal: goal(3) });
    clock.advance(11 * 60_000);
    const [found, ...others] = await suggestions(harness.admin, workspaceId);
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      kind: "make-play", workspaceId, count: 3, lastTaskId: latest,
      steps: [{ id: "read-the-tickets", agent: "worker", goal: "Read the open tickets.", after: [] }, { id: "list-the-urgent", agent: "worker", goal: "List the urgent ones.", after: ["read-the-tickets"] }],
    });
    expect(await suggestions(member, workspaceId)).toEqual([]);
    // The same dismissal holds for more of the same.
    await done(member, workspaceId, { goal: goal(4) });
    clock.advance(11 * 60_000);
    expect((await suggestions(harness.admin, workspaceId))[0]).toMatchObject({ id: found?.id, count: 4 });
    // A Play that says it covers it: nothing more is suggested, at once.
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "plays/tickets.toml", content: `title = "Tickets"\ndescription = "${goal(5)}"\n[[step]]\nid = "do"\nagent = "worker"\ngoal = "Do."\n` }] });
    expect(await suggestions(harness.admin, workspaceId)).toEqual([]);
  });

  it("offers a schedule for a Play started by hand at the same weekday and hour in three weeks, with no required input and no trigger", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Weekly", { agents: { worker: {} }, plays, brain: 'timezone = "Europe/Paris"\n' });
    for (let week = 0; week < 2; week += 1) {
      await done(harness.admin, workspaceId, { play: "tidy" });
      await done(harness.admin, workspaceId, { play: "ask", inputs: { who: "Sam" } });
      clock.advance(7 * 86_400_000);
    }
    expect(await suggestions(harness.admin, workspaceId)).toEqual([]);
    await done(harness.admin, workspaceId, { play: "tidy" });
    await done(harness.admin, workspaceId, { play: "ask", inputs: { who: "Sam" } });
    clock.advance(11 * 60_000);
    const [found, ...others] = await suggestions(harness.admin, workspaceId);
    expect(others).toEqual([]);
    // In the workspace's own time zone, where the starts were at 10:00 or so on one weekday.
    expect(found).toMatchObject({ kind: "schedule", play: "tidy", count: 3, timezone: "Europe/Paris", cron: expect.stringMatching(/^0 \d{1,2} \* \* [0-6]$/u) });
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "plays/tidy.toml", content: `${plays.tidy.replace("[[step]]", '[trigger]\nschedule = "0 10 * * 1"\n[[step]]')}` }] });
    expect(await suggestions(harness.admin, workspaceId)).toEqual([]);
  });

  it("gives at most three, the most often first, across the workspaces an admin looks after", async () => {
    const made: string[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) made.push((await makeWorkspace(harness, name, { agents: { worker: {} }, plays })).workspaceId);
    for (let week = 0; week < 3; week += 1) {
      for (const workspaceId of made) await done(harness.admin, workspaceId, { play: "tidy" });
      clock.advance(7 * 86_400_000);
    }
    clock.advance(11 * 60_000);
    expect(await suggestions(harness.admin)).toHaveLength(3);
  });
});
