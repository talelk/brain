import type { JobOffer, Task } from "@brain/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/** What an attempt is given, as the Governor builds its offer from the record (docs/model.md, "What an agent is given"). */
/** The evening of 31 December in UTC, and already 1 January in Tokyo. */
const clock = testClock(Date.UTC(2026, 11, 31, 20));
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
const long = (word: string, chars: number): string => `${word} `.repeat(Math.ceil(chars / (word.length + 1))).slice(0, chars);
const two = 'title = "Collect and write"\n[[step]]\nid = "collect"\nagent = "reader"\ngoal = "Collect the release changes."\n[[step]]\nid = "write"\nagent = "reader"\nafter = ["collect"]\ngoal = "Write the release notes."\n';

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Given", {
    brain: 'timezone = "Asia/Tokyo"\n',
    agents: { reader: { tools: ["task.note", "memory.search"], native: "read" }, blind: { tools: ["task.note"] } },
    plays: { two, one: 'title = "One"\n[[step]]\nid = "work"\nagent = "blind"\ngoal = "Do the release work."\n' },
    memory: {
      releases: "---\ntype: Note\ntitle: How a release is announced\n---\n\nEvery release lists its changes by area, newest first.\n",
      lunch: "---\ntype: Note\ntitle: Where to eat\n---\n\nThe canteen opens at noon.\n",
    },
  }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass(), reader: () => "Done.", blind: () => "Done." });
});
afterAll(() => harness.close());

const blob = async (digest: string): Promise<string> => {
  const response = await driver.fetch(`/runner/v1/blobs/${digest}`);
  expect(response.status).toBe(200);
  return response.text();
};

describe("the context of an attempt", () => {
  let writing: JobOffer;
  let goal: string;

  it("holds the best matches of the workspace's memory, no catalog it has no use for, and what was cut as stored texts the runner may fetch", async () => {
    driver.script({ reader: async ({ offer, brain }) => {
      if (offer.task.title !== "collect") return "Written.";
      for (let i = 0; i < 40; i += 1) await brain("task.note", { text: long(`finding${i}`, 300) });
      return long("change", 90_000);
    } });
    goal = (await member.command("task.create", { workspaceId, play: "two" })).taskId;
    await driver.step();
    await driver.step();
    writing = (await driver.claim()) as JobOffer;
    await driver.ack(writing);
    expect(writing.task.title).toBe("write");
    // The day it is where the workspace is, not where Brain runs.
    expect(writing.task.today).toBe("Friday, 1 January 2027");
    expect(writing.context.memory?.map((entry) => entry.name)).toEqual(["releases"]);
    expect(writing.context.catalog).toEqual({ agents: [], tools: [], plays: [] });
    expect(writing.context.results[0]).toMatchObject({ cut: { chars: 90_000 } });
    expect(writing.context.results[0]?.result).toHaveLength(48_000);
    expect(writing.context.notes).toHaveLength(20);
    expect(writing.context.olderNotes).toEqual({ count: 20, file: "notes.md" });
    const files = writing.context.referenced ?? [];
    expect(files.map((file) => file.name)).toEqual([`results/${writing.context.results[0]?.taskId}.md`, "notes.md"]);
    expect((await blob(files[0]?.digest as string)).length).toBeGreaterThan(90_000);
    expect(await blob(files[1]?.digest as string)).toContain("finding0 ");
    // The task text stays bounded whatever the record grows to: 48,000 characters of results, 20 notes, three matches of memory.
    expect(JSON.stringify(writing.context).length).toBeLessThan(60_000);
  });

  it("holds what the person who started the goal says about themselves, for that person's goals only and until they take it back", async () => {
    driver.script({ blind: () => "Done." });
    /** What the agent of a new goal of this person is told of who asked. */
    const told = async (person: Client): Promise<JobOffer["context"]["person"]> => {
      await person.command("task.create", { workspaceId, play: "one" });
      const [work, check] = await driver.drain();
      expect([work?.kind, check?.kind]).toEqual(["work", "check"]);
      expect(check?.context.person).toEqual(work?.context.person);
      return work?.context.person;
    };
    const about = "I sell to banks. Write to me in French, one page at most.";
    await member.command("profile.set", { about: `  ${about}\n` });
    expect((await member.query("me", {})).about).toBe(about);
    const { user } = await member.query("me", {});
    expect(await told(member)).toEqual({ name: user?.name, about });
    expect(await told(harness.admin)).toBeUndefined();
    // The chain says that it changed, never what it says.
    const said = harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE type='user.profile_set' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(said.payload)).toMatchObject({ about: true });
    expect(said.payload).not.toContain("French");
    await member.command("profile.set", { about: "" });
    expect(await member.query("me", {})).not.toHaveProperty("about");
    expect(await told(member)).toBeUndefined();
  });

  it("is on record for the page of the task, and the copies are no files of it and go when the task ends", async () => {
    const id = step(await getTask(member, workspaceId, goal), "write").id;
    const of = async (view: "summary" | "full"): Promise<Task> => member.query("task.get", { workspaceId, taskId: id, view });
    const given = (await of("full")).attempts.at(-1)?.context;
    expect(given?.omitted.map((one) => [one.part, one.why, one.count])).toEqual([["results", "shared", 1], ["notes", "older", 20], ["agents", "not-needed", 3], ["tools", "not-needed", 3], ["plays", "not-needed", 2]].map(([part, why]) => [part, why, expect.any(Number) as number]));
    expect(given?.parts.map((one) => one.part)).toEqual(["goal", "results", "memory", "notes"]);
    expect(given?.chars).toBeGreaterThan(48_000);
    expect((await of("summary")).attempts.at(-1)).not.toHaveProperty("context");
    expect((await of("full")).artifacts.filter((file) => file.attemptId === writing.attemptId)).toEqual([]);
    const links = (): number => (harness.governor.gov.db.prepare("SELECT COUNT(*) AS n FROM artifact_links WHERE kind='context' AND attempt_id=?").get(writing.attemptId) as { n: number }).n;
    expect(links()).toBe(2);
    // Brain's own copies take nothing of the storage the goal may use: the 90,000 characters cut above are not in it.
    expect((await member.query("task.get", { workspaceId, taskId: goal })).progress?.storage.bytes).toBeLessThan(90_000);
    // What only the runner knows is added to the record.
    await driver.fetch(`/runner/v1/attempts/${writing.attemptId}/events`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: writing.fence, events: [
      { seq: 1, at: 1, kind: "status", phase: "setup", detail: "the definition files could not be given", omitted: { part: "workspace", why: "unreadable", count: 1, chars: 0 } },
      { seq: 2, at: 2, kind: "status", phase: "engine", detail: "12 tools presented of 30", tools: { presented: 12, of: 30 } },
    ] }) });
    const after = (await of("full")).attempts.at(-1)?.context;
    expect(after?.omitted.at(-1)).toEqual({ part: "workspace", why: "unreadable", count: 1, chars: 0 });
    expect(after?.tools).toEqual({ presented: 12, of: 30 });
    await driver.complete(writing, "Written.");
    await driver.drain();
    expect(links()).toBe(0);
  });

  it("gives a new round the long answer it is to correct, cut, and whole as a file", async () => {
    let rounds = 0;
    const answer = `${long("draft", 60_000)} The end.`;
    driver.script({ reader: ({ offer }) => (offer.task.title === "write" && offer.task.round === 1 ? answer : "Collected."), checker: ({ offer }) => (offer.context.review?.[0]?.result.startsWith("draft") && rounds++ === 0 ? { output: { pass: false, score: 0.2, findings: "Name the date." } } : pass()) });
    await member.command("task.create", { workspaceId, play: "two" });
    for (let i = 0; i < 4; i += 1) await driver.step();
    const again = (await driver.claim()) as JobOffer;
    expect([again.task.title, again.task.round]).toEqual(["write", 2]);
    expect(again.context.previous).toEqual({ result: answer.slice(0, 48_000), cut: { chars: answer.length, file: "previous.md" } });
    expect(await blob(again.context.referenced?.find((file) => file.name === "previous.md")?.digest as string)).toBe(answer);
    await driver.ack(again);
    await driver.finish(again);
    await driver.drain();
  });

  it("gives an agent that reads no files the count of what is left out, and stores nothing for it", async () => {
    let rounds = 0;
    driver.script({
      blind: async ({ offer, brain }) => { if (offer.task.round === 1) for (let i = 0; i < 25; i += 1) await brain("task.note", { text: `note ${i}` }); return "Done the first time."; },
      checker: () => (rounds++ === 0 ? { output: { pass: false, score: 0.2, findings: "Say more." } } : pass()),
    });
    await member.command("task.create", { workspaceId, play: "one" });
    await driver.step();
    await driver.step();
    const again = (await driver.claim()) as JobOffer;
    expect([again.agent.name, again.task.round, again.task.findings]).toEqual(["blind", 2, [expect.stringContaining("Say more.") as string]]);
    // It corrects what it answered, so it is given it.
    expect(again.context.previous).toEqual({ result: "Done the first time." });
    expect(again.context.olderNotes).toEqual({ count: 5 });
    expect(again.context.referenced).toBeUndefined();
    await driver.ack(again);
    await driver.finish(again);
    await driver.drain();
  });
});
