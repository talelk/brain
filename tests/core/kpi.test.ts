import type { Insights, Kpi, KpiName } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { deliveriesSettled, deliverNotifications } from "../../apps/governor/src/integrations/outbox";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** The outcome measures as Insights, the lists and /metrics give them (docs/model.md, "Outcome measures"), read from a record made by real commands. */
const clock = testClock(Date.UTC(2026, 10, 16, 9, 0, 0));
const DAY = 86_400_000;
const one = (agent: string) => `title = "${agent}"\n[[step]]\nid = "work"\nagent = "${agent}"\ngoal = "Do the work."\n`;
const message = 'description = "Posts a message."\nruns = "brain"\neffect = "write"\n[inputs.text]\ntype = "string"\nrequired = true\n';

let harness: Harness;
let driver: Driver;
let workspaceId: string;
let unmade: string;
/** Teams and the webhook refuse every post until a test lets them take them; what they were sent is kept. */
let answer = 400;
const posted: string[] = [];

beforeAll(async () => {
  harness = await createHarness({ clock, fetch: (_input, init) => { posted.push(String(init?.body)); return Promise.resolve(new Response("answered", { status: answer })); } });
  ({ workspaceId } = await makeWorkspace(harness, "Measured", {
    brain: '[healing]\nmode = "off"\n[teams]\nwebhook = "secret:teams"\n[webhook]\nurl = "https://ci.example.test/brain"\nsecret = "secret:signing"\n',
    agents: { fast: {}, asker: { tools: ["task.ask"] }, sender: { tools: ["message.send"] } },
    tools: { "message.send": message },
    plays: { good: one("fast"), ask: one("asker"), send: `${one("sender")}[trigger]\nschedule = "0 3 * * *"\n`, lost: one("fast"), outcome: `title = "Outcome"\n[outcome]\nacceptance = ["The report exists."]\n[[step]]\nid = "work"\nagent = "fast"\ngoal = "Do the work."\n` },
  }));
  await harness.admin.command("secret.set", { workspaceId, name: "teams", value: "https://teams.example.test/hook" });
  await harness.admin.command("secret.set", { workspaceId, name: "signing", value: "shared-signing-secret" });
  let asked = false;
  let sent = false;
  driver = await enrolRunner(harness, {
    fast: () => { clock.advance(60_000); return { result: "Done.", usage: { inputTokens: 900, outputTokens: 100, microUsd: 2000 } }; },
    asker: async ({ brain }) => { if (asked) return "Blue."; asked = true; await brain("task.ask", { question: "Which colour?" }); return { yield: { reason: "question", changed: false }, result: "" }; },
    sender: async (turn) => {
      if (turn.offer.kind === "act") { await turn.post("brain-tool", { callId: turn.offer.act!.callId, tool: turn.offer.act!.tool, input: turn.offer.act!.input }); return "Sent."; }
      if (sent) return "I tried to tell them.";
      sent = true;
      await turn.brain("message.send", { text: "hello" });
      return { outcome: "held", result: "Waiting." };
    },
    checker: () => pass(),
  });
  const start = async (play: string): Promise<string> => (await harness.admin.command("task.create", { workspaceId, play, inputs: {} })).taskId;
  // Three goals of one Play that are done and checked.
  for (let i = 0; i < 3; i += 1) { await start("good"); await driver.drain(); }
  // One whose runner is lost once and then does it, and one that asks a person a question.
  await start("lost");
  const offer = await driver.claim();
  await driver.ack(offer!);
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(3600_000);
  await driver.drain();
  const asking = await start("ask");
  await driver.drain();
  // A person answers two minutes after the question was asked.
  clock.advance(120_000);
  await harness.admin.command("task.answer", { workspaceId, taskId: step(await getTask(harness.admin, workspaceId, asking), "work").id, answer: "Blue" });
  await driver.drain();
  // One a person stopped: it was not attempted to the end.
  await harness.admin.command("task.stop", { workspaceId, taskId: await start("good") });
  // One that is done although the call it was allowed to make was refused by the receiver.
  unmade = await start("send");
  await driver.drain();
  const [approval] = (await getTask(harness.admin, workspaceId, unmade)).approvals;
  await harness.admin.command("approval.decide", { workspaceId, approvalId: approval!.id, decision: "approve", subjectDigest: approval!.subjectDigest, reason: "" });
  await driver.drain();
  clock.advance(60_000);
});
afterAll(() => harness.close());

const figure = (kpis: readonly Kpi[], name: KpiName) => kpis.find((one) => one.name === name)!;

describe("outcome measures from the record", () => {
  it("shows a done goal with a call that did not go through as such in every list, as its proof does", async () => {
    const task = await getTask(harness.admin, workspaceId, unmade);
    expect(task).toMatchObject({ state: "done", unmade: true });
    expect(task.proof?.summary).toMatchObject({ verified: true, calls: { failed: 1, unknown: 0 } });
    const listed = (await harness.admin.query("tasks.list", { workspaceId, state: "done" })).tasks;
    expect(listed.filter((one) => one.unmade).map((one) => one.id)).toEqual([unmade]);
    expect((await harness.admin.query("overview", { workspaceId })).goals.filter((one) => one.unmade).map((one) => one.taskId)).toEqual([unmade]);
  });

  it("says it was done in part wherever its end is told: Live, Teams and the webhook", async () => {
    const overview = await harness.admin.query("overview", { workspaceId });
    expect(overview.goalsDone.filter((one) => one.unmade).map((one) => one.id)).toEqual([unmade]);
    expect(overview.goalsDone.length).toBeGreaterThan(1);
    expect(overview.events.filter((one) => one.unmade).map((one) => [one.type, one.taskId])).toEqual([["task.done", unmade]]);
    // A schedule whose last start was that goal says so too.
    harness.governor.gov.db.prepare("UPDATE triggers SET last_task_id=?, last_run_at_ms=? WHERE workspace_id=? AND play='send'").run(unmade, clock.now, workspaceId);
    expect((await harness.admin.query("schedules.list", {})).schedules.map((one) => one.lastTask)).toEqual([{ id: unmade, state: "done", unmade: true }]);
    answer = 200;
    posted.length = 0;
    deliverNotifications(harness.governor.gov);
    await deliveriesSettled(harness.governor.gov);
    const cards = posted.filter((body) => body.includes("AdaptiveCard") && body.includes('is done'));
    expect(cards.filter((body) => body.includes("is done in part: a call with an effect did not go through, or may not have."))).toHaveLength(1);
    expect(cards.length).toBeGreaterThan(1);
    const ends = posted.filter((body) => body.includes('"brain.task.done"')).map((body) => JSON.parse(body) as { subject: string; data: { inPart?: true } });
    expect(ends.filter((one) => one.data.inPart).map((one) => one.subject)).toEqual([unmade]);
    expect(ends.length).toBeGreaterThan(1);
  });

  it("works the eleven measures out of the goals that ended in the window", async () => {
    const insights: Insights = await harness.admin.query("insights", { workspaceId, days: 7 });
    expect(insights.kpis).toHaveLength(11);
    // Six goals were attempted (the stopped one was not): the one whose call did not go through is not verified.
    expect(figure(insights.kpis, "verified-success").now).toEqual({ value: 5 / 6, part: 5, of: 6, sentBack: 0 });
    expect(figure(insights.kpis, "recovery").now).toEqual({ value: 1, part: 1, of: 1 });
    // The question was unplanned, the approval was asked by design.
    expect(figure(insights.kpis, "intervention").now).toEqual({ value: 1 / 5, part: 1, of: 5, planned: 1 });
    expect(figure(insights.kpis, "autonomous").now).toEqual({ value: 4 / 6, part: 4, of: 6 });
    // Four runs of 2,000 micro-USD and no other cost, over the five verified goals.
    expect(figure(insights.kpis, "cost-per-verified").now).toMatchObject({ value: 8000 / 5, of: 5 });
    // The question waited two minutes for its answer; the approval was decided the moment it was asked.
    expect(figure(insights.kpis, "attention").now).toEqual({ value: 5 / 2, part: 5, of: 2 });
    // `good` was started four times: one recurring kind of work, and nothing was capitalised from it.
    expect(figure(insights.kpis, "capitalization").now).toEqual({ value: 0, part: 0, of: 1 });
    expect(figure(insights.kpis, "learning").now).toEqual({ value: null, missing: "no-trials" });
    expect(figure(insights.kpis, "resource").now.value).toBeGreaterThan(0);
    expect(figure(insights.kpis, "evidence").now).toEqual({ value: null, missing: "no-criteria" });
    // The window before holds nothing: nothing is measured there, and nothing is zero.
    expect(insights.kpis.map((one) => one.before.value)).toEqual(Array.from({ length: 11 }, () => null));
  });

  it("counts criteria that were met, and moves a goal to the window before once the days pass", async () => {
    await harness.admin.command("task.create", { workspaceId, play: "outcome", inputs: {} });
    driver.script({ checker: () => ({ output: { pass: true, score: 1, findings: "Met.", criteria: [{ id: "c1", status: "met", evidence: "report" }] } }) });
    await driver.drain();
    clock.advance(1000);
    expect(figure((await harness.admin.query("insights", { workspaceId, days: 30 })).kpis, "evidence").now).toEqual({ value: 1, part: 1, of: 1 });
    clock.advance(8 * DAY);
    const later = await harness.admin.query("insights", { workspaceId, days: 7 });
    expect(figure(later.kpis, "verified-success").now).toEqual({ value: null, missing: "no-goals" });
    expect(figure(later.kpis, "verified-success").before).toMatchObject({ value: 6 / 7, of: 7 });
  });

  it("gives /metrics a sample for each measure that has a value and none for one that has not", async () => {
    process.env["BRAIN_METRICS_TOKEN"] = "scrape-token-123";
    try {
      const text = await (await harness.anonymous.fetch("/metrics", { headers: { authorization: "Bearer scrape-token-123" } })).text();
      const samples = [...text.matchAll(/^brain_kpi\{name="([a-z-]+)"\} (\S+)$/gmu)].map((match) => match[1]);
      expect(samples).toEqual(expect.arrayContaining(["verified-success", "attention", "evidence", "resource-per-cpu-hour", "resource-per-gb-hour"]));
      expect(samples).not.toContain("learning");
      expect(text).not.toMatch(/brain_kpi\{name="learning"\}/u);
    } finally { delete process.env["BRAIN_METRICS_TOKEN"]; }
  });
});
