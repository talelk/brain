import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliveriesSettled, deliverNotifications } from "../../apps/governor/src/integrations/outbox";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace, pass, testClock } from "./work";

/** Systems that follow work (docs/model.md): the workspace's webhook is sent signed CloudEvents from the audit log, and nothing is lost while it cannot take them. */
const clock = testClock();
let harness: Harness;
let driver: Driver;
let workspaceId: string;
const sent: Array<{ headers: Record<string, string>; body: string }> = [];
let answer = 200;
const cards: string[] = [];
/** While set, the receiver takes a delivery and never answers until it is let go. */
let held: Array<(response: Response) => void> | undefined;
const events = () => sent.map((delivery) => JSON.parse(delivery.body) as { id: string; type: string; subject: string; source: string; specversion: string; time: string; data: Record<string, unknown> });
const failures = () => (harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE type='webhook.failed' ORDER BY seq").all() as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
const health = async () => (await harness.admin.query("health", { workspaceId })).deliveries;
const WEBHOOK = '[webhook]\nurl = "https://ci.example.test/brain"\nsecret = "secret:brain-webhook"\n';
const plays = { one: 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n', signed: 'title = "Signed"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\napprove = true\n' };

beforeAll(async () => {
  harness = await createHarness({
    clock,
    fetch: (input, init) => {
      if (String(input).startsWith("https://teams.example.test/")) cards.push(String(init?.body));
      if (!String(input).startsWith("https://ci.example.test/")) return Promise.resolve(Response.json({}));
      sent.push({ headers: init?.headers as Record<string, string>, body: String(init?.body) });
      const waiting = held;
      return waiting ? new Promise<Response>((resolve) => waiting.push(resolve)) : Promise.resolve(new Response("", { status: answer }));
    },
  });
  ({ workspaceId } = await makeWorkspace(harness, "Followed", { brain: WEBHOOK, agents: { dev: {} }, plays }));
  await harness.admin.command("secret.set", { workspaceId, name: "brain-webhook", value: "shared-signing-secret" });
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done." });
});
afterAll(() => harness.close());

/** One look at the audit log, and every delivery it started carried out. */
const deliver = async (): Promise<void> => { deliverNotifications(harness.governor.gov); await deliveriesSettled(harness.governor.gov); };
const run = async (play: string, workspace = workspaceId): Promise<string> => {
  const { taskId } = await harness.admin.command("task.create", { workspaceId: workspace, play });
  await driver.drain();
  return taskId;
};

describe("a workspace's webhook", () => {
  it("is sent each task that needs a person and each goal that ends, signed, as a CloudEvent, once, with the workspace's address in its link", async () => {
    const taskId = await run("signed");
    await deliver();
    await deliver();
    const waiting = (await harness.admin.query("task.get", { workspaceId, taskId })).subtasks[0]?.id ?? "";
    expect(events()).toEqual([expect.objectContaining({
      specversion: "1.0", type: "brain.task.needs_you", source: "http://localhost:3100/w/followed",
      data: expect.objectContaining({ workspaceId, title: "work", goal: false, need: "sign-off", url: `http://localhost:3100/w/followed/tasks/${waiting}` }) as Record<string, unknown>,
    })]);
    const [first] = sent;
    expect(first?.headers["content-type"]).toBe("application/cloudevents+json");
    expect(first?.headers["x-brain-signature-256"]).toBe(`sha256=${createHmac("sha256", "shared-signing-secret").update(first?.body ?? "").digest("hex")}`);
    expect(first?.body).not.toContain("shared-signing-secret");

    await harness.admin.command("task.check", { workspaceId, taskId: waiting, pass: true });
    await deliver();
    expect(events().slice(1)).toEqual([expect.objectContaining({ type: "brain.task.done", subject: taskId })]);
    // The id is the event's number in the audit log.
    const numbers = harness.governor.gov.db.prepare("SELECT seq FROM events WHERE type IN ('task.needs_you','task.done') AND subject IN (?,?) ORDER BY seq").all(`task:${waiting}`, `task:${taskId}`) as Array<{ seq: number }>;
    expect(events().map((event) => Number(event.id))).toEqual([numbers[0]?.seq, numbers.at(-1)?.seq]);
    expect(await health()).toEqual([{ channel: "webhook", waiting: 0, lastError: null, failingSince: null, nextTryAt: null }]);
    expect(failures()).toEqual([]);
  });

  it("keeps what its receiver cannot take, waits longer each time, shows it on Health, and sends all of it in order once the receiver is back", async () => {
    const before = sent.length;
    answer = 500;
    const first = await run("one");
    const second = await run("one");
    await deliver();
    await deliver();
    // One try of the first event; the second is not tried before it.
    expect(sent.length - before).toBe(1);
    expect(await health()).toEqual([{ channel: "webhook", waiting: 2, lastError: "it answered 500", failingSince: clock.now, nextTryAt: clock.now + 5_000 }]);
    clock.advance(5_000);
    await deliver();
    expect(sent.length - before).toBe(2);
    expect((await health())[0]?.nextTryAt).toBe(clock.now + 20_000);
    answer = 200;
    await deliver();
    expect(sent.length - before).toBe(2);
    clock.advance(20_000);
    await deliver();
    expect(events().slice(before + 2).map((event) => event.subject)).toEqual([first, second]);
    expect(await health()).toMatchObject([{ waiting: 0, lastError: null }]);
    expect(failures()).toEqual([]);
  });

  it("gives an event up after a day of failing, says so in the audit log, and goes on to the next", async () => {
    answer = 503;
    const first = await run("one");
    const second = await run("one");
    await deliver();
    clock.advance(23 * 3600_000);
    await deliver();
    expect(failures()).toEqual([]);
    clock.advance(3600_000);
    await deliver();
    expect(failures()).toEqual([expect.objectContaining({ channel: "webhook", type: "task.done", taskId: first, message: "it answered 503" })]);
    // The next one was tried at once, and waits in its turn.
    expect(events().at(-1)?.subject).toBe(second);
    expect(await health()).toMatchObject([{ waiting: 1, lastError: "it answered 503" }]);
    answer = 200;
    clock.advance(5_000);
    await deliver();
    expect(await health()).toMatchObject([{ waiting: 0, lastError: null }]);
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true });
  });

  it("is tried at once when brain.toml changes, and a webhook that is named anew is sent no history", async () => {
    answer = 500;
    const waited = await run("one");
    await deliver();
    const brain = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    const write = (content: string) => harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content }] });
    answer = 200;
    const before = sent.length;
    await write(brain.replace("/brain\"", "/brain-2\""));
    await deliver();
    expect(events().slice(before).map((event) => event.subject)).toEqual([waited]);

    await write(brain.replace(WEBHOOK, ""));
    await run("one");
    await deliver();
    expect(await health()).toEqual([]);
    await write(brain);
    const after = await run("one");
    await deliver();
    expect(events().slice(before + 1).map((event) => event.subject)).toEqual([after]);
  });

  it("tries what waits at once when a secret is set", async () => {
    await harness.admin.command("secret.delete", { workspaceId, name: "brain-webhook" });
    const waited = await run("one");
    await deliver();
    expect(await health()).toMatchObject([{ waiting: 1, lastError: "the secret brain-webhook is not set" }]);
    const before = sent.length;
    await harness.admin.command("secret.set", { workspaceId, name: "brain-webhook", value: "shared-signing-secret" });
    await deliver();
    expect(events().slice(before).map((event) => event.subject)).toEqual([waited]);
  });

  it("holds nobody else up when its receiver does not answer", async () => {
    const other = await makeWorkspace(harness, "Chatty", { brain: '[teams]\nwebhook = "secret:teams"\n', agents: { dev: {} }, plays });
    await harness.admin.command("secret.set", { workspaceId: other.workspaceId, name: "teams", value: "https://teams.example.test/hook" });
    held = [];
    await run("one");
    const theirs = await run("one", other.workspaceId);
    deliverNotifications(harness.governor.gov);
    // The card of the other workspace is posted while the first one's receiver is still silent.
    await expect.poll(() => cards).toEqual([expect.stringContaining(`http://localhost:3100/w/chatty/tasks/${theirs}`) as string]);
    const waiting = held;
    held = undefined;
    for (const letGo of waiting) letGo(new Response(""));
    await deliveriesSettled(harness.governor.gov);
  });
});
