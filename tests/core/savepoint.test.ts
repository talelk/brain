import { existsSync } from "node:fs";
import { sha256Digest, type AttemptEventBody, type BlobRef, type JobOffer, type JsonValue, type SavedOutputs } from "@brain/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sweepAttempts } from "../../apps/governor/src/attempts/routes";
import { casPath, readArtifact } from "../../apps/governor/src/trust/artifacts";
import { forgetEnded, RETENTION_MS } from "../../apps/governor/src/trust/retention";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * Save points as the Governor keeps them (docs/architecture.md section 6): what a runner may report, what is kept and for how long, that no
 * person is ever served a session, and what the next run of the work is offered to go on from.
 */
const clock = testClock();
const play = 'title = "One step"\n[[step]]\nid = "work"\nagent = "dev"\ngoal = "Do the work."\n[step.outputs]\nverdict = { type = "string", description = "The verdict." }\n';
const sha = (digit: string): string => digit.repeat(40);
const USED = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, microUsd: 7, turns: 2 };
let harness: Harness;
let driver: Driver;
let member: Client;
let workspaceId: string;
let events = 0;

beforeAll(async () => {
  harness = await createHarness({ clock });
  ({ workspaceId } = await makeWorkspace(harness, "Saved", {
    agents: { dev: { native: "all", tools: ["deploy.restart", "task.note"] } }, plays: { one: play },
    tools: { "deploy.restart": 'description = "Restarts one container."\neffect = "privileged"\n[inputs.container]\ntype = "string"\nrequired = true\n' },
  }));
  member = await harness.member(workspaceId, "max@example.com", "member");
  driver = await enrolRunner(harness, { checker: () => pass() });
});
afterEach(async () => {
  for (const task of (await member.query("tasks.list", { workspaceId })).tasks) if (!["done", "failed", "stopped"].includes(task.state)) await member.command("task.stop", { workspaceId, taskId: task.id });
});
afterAll(() => harness.close());

const start = async (): Promise<string> => step(await getTask(member, workspaceId, (await member.command("task.create", { workspaceId, play: "one" })).taskId), "work").id;
const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing was offered");
  events = (await driver.ack(offer)).lastSeq;
  return offer;
};
const lose = (): void => {
  clock.advance(61_000);
  sweepAttempts(harness.governor.gov);
  clock.advance(2 * 3600_000);
};
const at = (offer: JobOffer, route: string): string => `/runner/v1/attempts/${offer.attemptId}/${route}`;
const send = async (offer: JobOffer, ...bodies: AttemptEventBody[]): Promise<number> => (await driver.fetch(at(offer, "events"), {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: offer.fence, events: bodies.map((body) => ({ ...body, seq: (events += 1), at: clock.now })) }),
})).status;
const upload = async (offer: JobOffer, name: string, content: string, kind = "session"): Promise<BlobRef> => {
  const response = await driver.fetch(`${at(offer, "artifacts")}?${new URLSearchParams({ fence: String(offer.fence), name, kind, mediaType: "text/plain" })}`, { method: "POST", body: content });
  expect(response.status).toBe(200);
  return (await response.json()) as BlobRef;
};
/** Uploads and reports one save point, as a runner does. */
const save = async (offer: JobOffer, saved: { session: string; files?: Record<string, string>; states?: Record<string, string> }): Promise<{ session: BlobRef; outputs: BlobRef; files: SavedOutputs["files"] }> => {
  const files: Array<SavedOutputs["files"][number]> = [];
  for (const [name, content] of Object.entries(saved.files ?? {})) files.push({ name, ...(await upload(offer, `out/${name}`, content)) });
  const outputs = await upload(offer, "outputs.json", JSON.stringify({ files }));
  const session = await upload(offer, "session.jsonl", saved.session);
  expect(await send(offer, { kind: "savepoint", engine: "fixture", session, outputs, stateCommits: saved.states ?? {}, baseCommits: { shop: sha("0") }, usage: USED })).toBe(200);
  return { session, outputs, files };
};
const links = (offer: JobOffer): string[] => (harness.governor.gov.db.prepare("SELECT name FROM artifact_links WHERE attempt_id=? AND kind='session' ORDER BY id").all(offer.attemptId) as Array<{ name: string }>).map((row) => row.name);
const payload = (attemptId: string): Record<string, JsonValue> => JSON.parse((harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM attempts WHERE id=?").get(attemptId) as { payload: string }).payload) as Record<string, JsonValue>;
const stored = (digest: string): boolean => existsSync(casPath(harness.dataDir, digest as `sha256:${string}`));
const turn = (): Promise<void> => new Promise((done) => setImmediate(done));

describe("a save point", () => {
  it("is recorded on the attempt, replaces the one before it with its bytes, and sets the state commits exactly", async () => {
    const taskId = await start();
    const offer = await claim();
    const first = await save(offer, { session: "one\n", files: { "report.md": "draft", "same.txt": "same" }, states: { shop: sha("a") } });
    const attempt = (await getTask(member, workspaceId, taskId)).attempts[0];
    expect(attempt?.savepointAt).toBe(clock.now);
    expect(payload(offer.attemptId)).toMatchObject({ savepoint: { seq: 1, engine: "fixture", lastEvent: 0, session: first.session }, stateCommits: { shop: sha("a") } });
    clock.advance(1000);
    // The report changed, the other file did not and is not sent again; the change in the project was taken out.
    const report = await upload(offer, "out/report.md", "final");
    const outputs = await upload(offer, "outputs.json", JSON.stringify({ files: [{ name: "report.md", ...report }, first.files[1]] }));
    const session = await upload(offer, "session.jsonl", "one\ntwo\n");
    expect(await send(offer, { kind: "savepoint", engine: "fixture", session, outputs, stateCommits: {}, baseCommits: {}, usage: USED })).toBe(200);
    expect(payload(offer.attemptId)).toMatchObject({ savepoint: { seq: 2, session }, stateCommits: {} });
    expect(links(offer)).toEqual(["out/same.txt", "out/report.md", "outputs.json", "session.jsonl"]);
    await turn();
    for (const gone of [first.session, first.outputs, first.files[0] as BlobRef]) expect(stored(gone.digest)).toBe(false);
    for (const kept of [session, outputs, report, first.files[1] as BlobRef]) expect(stored(kept.digest)).toBe(true);
    expect(harness.governor.gov.db.prepare("SELECT base_commits_json AS commits FROM attempts WHERE id=?").get(offer.attemptId)).toEqual({ commits: JSON.stringify({ shop: sha("0") }) });
  });

  it("names only what its own attempt uploaded for it, and only the work of a task has one", async () => {
    await start();
    const offer = await claim();
    const diff = await upload(offer, "working-copy.patch", "a diff", "patch");
    const report = (session: BlobRef): AttemptEventBody => ({ kind: "savepoint", engine: "fixture", session, stateCommits: {}, baseCommits: {}, usage: USED });
    expect(await send(offer, report(diff))).toBe(400);
    expect(await send(offer, report({ digest: sha256Digest(new TextEncoder().encode("never sent")), bytes: 10 }))).toBe(400);
    const list = await upload(offer, "outputs.json", JSON.stringify({ files: [{ name: "x", digest: diff.digest, bytes: diff.bytes }] }));
    expect(await send(offer, { kind: "savepoint", engine: "fixture", outputs: list, stateCommits: {}, baseCommits: {}, usage: USED })).toBe(400);
    expect(await send(offer, report({ ...(await upload(offer, "session.jsonl", "x\n")), bytes: 17 * 1024 * 1024 }))).toBe(400);
    expect(payload(offer.attemptId)).not.toHaveProperty("savepoint");
    events = 0;
    await driver.complete(offer, { output: { verdict: "fine" } });
    const check = await claim();
    expect(check.kind).toBe("check");
    expect(await send(check, report(await upload(check, "session.jsonl", "x\n")))).toBe(400);
  });

  it("never serves a person a session or a saved copy of /out", async () => {
    const taskId = await start();
    const offer = await claim();
    const saved = await save(offer, { session: "private\n", files: { "report.md": "draft" } });
    const record = await getTask(member, workspaceId, taskId);
    expect(record.artifacts).toEqual([]);
    for (const ref of [saved.session, saved.outputs, saved.files[0] as BlobRef]) expect((await member.fetch(`/v1/artifacts/${ref.digest}`)).status).toBe(404);
    expect((await harness.admin.fetch(`/v1/artifacts/${saved.session.digest}`)).status).toBe(404);
    const { files } = await member.query("workspace.files", { workspaceId });
    expect(files.filter((file) => file.path.includes(taskId))).toEqual([]);
    // The same bytes kept as a result are served as that result.
    await upload(offer, "report.md", "draft", "output");
    expect((await member.fetch(`/v1/artifacts/${saved.files[0]?.digest}`)).status).toBe(200);
  });

  it("is dropped when the task ends, but for the fact that it was taken; bytes a snapshot holds stay", async () => {
    const taskId = await start();
    const offer = await claim();
    // An output that is byte for byte a prompt of the workspace: the snapshot keeps it.
    const prompt = new TextDecoder().decode(readArtifact(harness.governor.gov, offer.agent.promptDigest as `sha256:${string}`));
    const saved = await save(offer, { session: "s\n", files: { "copy.md": prompt } });
    await member.command("task.stop", { workspaceId, taskId });
    await turn();
    expect(links(offer)).toEqual([]);
    expect(stored(saved.session.digest)).toBe(false);
    expect(stored(offer.agent.promptDigest)).toBe(true);
    expect(payload(offer.attemptId)["savepoint"]).toMatchObject({ seq: 1, at: expect.any(Number) as number });
    expect(payload(offer.attemptId)["savepoint"]).not.toHaveProperty("session");
    expect((await getTask(member, workspaceId, taskId)).attempts[0]?.savepointAt).toEqual(expect.any(Number));
    // Retention, a week on, leaves the prompt too.
    clock.advance(RETENTION_MS + 1000);
    await forgetEnded(harness.governor.gov);
    expect(stored(offer.agent.promptDigest)).toBe(true);
  });
});

describe("what the next run is offered to go on from", () => {
  it("is the attempt's own save point when it is offered again, with its calls and what the lost run had used", async () => {
    await start();
    const first = await claim();
    expect(first.resume).toBeUndefined();
    await send(first, { kind: "native.call", callId: "n1", name: "bash", input: { command: "npm install" } }, { kind: "native.result", callId: "n1", ok: true, output: "added" }, { kind: "text", channel: "diagnostic", text: "FIXTURE write evil.txt" });
    await send(first, { kind: "tool.call", callId: "call-1", tool: "task.note", effect: "read", input: { text: "seen" }, engineCallId: "tc-1" }, { kind: "tool.result", callId: "call-1", outcome: "succeeded", output: { id: "1" } });
    const saved = await save(first, { session: "s\n", files: { "report.md": "draft" }, states: { shop: sha("b") } });
    await send(first, { kind: "native.call", callId: "n2", name: "write", input: { path: "after.txt" } });
    // An effect call with no end, and a read call with none.
    await send(first, { kind: "tool.call", callId: "call-2", tool: "deploy.restart", effect: "privileged", input: { container: "db" }, engineCallId: "tc-2" }, { kind: "tool.call", callId: "call-3", tool: "task.note", effect: "read", input: { text: "unfinished" }, engineCallId: "tc-3" });
    await send(first, { kind: "usage", inputTokens: 500, outputTokens: 40, cachedInputTokens: 60, microUsd: 900 });
    // The effect was asked for and approved before the runner was lost.
    await driver.fetch(at(first, "tool-call"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: first.fence, callId: "call-2", tool: "deploy.restart", input: { container: "db" } }) });
    for (const approval of (await member.query("approvals.list", { workspaceId, state: "pending" })).approvals) await member.command("approval.decide", { workspaceId, approvalId: approval.id, decision: "approve", subjectDigest: approval.subjectDigest });
    lose();
    expect(payload(first.attemptId)["lost"]).toMatchObject({ tokens: 600, microUsd: 900 });
    // Whether it happened is not known: the work goes on once a person says.
    expect(await driver.claim()).toBeNull();
    const held = (await member.query("tasks.list", { workspaceId, state: "needs_you" })).tasks.find((task) => task.needs?.kind === "reconcile");
    await member.command("task.check", { workspaceId, taskId: held?.id ?? "", pass: true, findings: "" });
    const second = await claim();
    const resume = second.resume;
    expect(resume).toMatchObject({ from: first.attemptId, seq: 1, engine: "fixture", session: saved.session, outputs: saved.outputs, usage: USED });
    expect(resume?.calls).toEqual([
      { engineCallId: "tc-1", tool: "task.note", input: { text: "seen" }, state: "succeeded", output: { id: "1" } },
      { engineCallId: "tc-2", tool: "deploy.restart", input: { container: "db" }, state: "succeeded", output: { reconciled: expect.objectContaining({ happened: true, by: "person" }) as JsonValue } },
    ]);
    expect(second.inheritedStates).toEqual([{ attemptId: first.attemptId, commits: { shop: sha("b") } }]);
    expect(resume?.handoff).toContain("deploy.restart");
    expect(resume?.handoff).toContain("bash npm install (ok)");
    expect(resume?.handoff).toContain("write after.txt (no result: check its effect before repeating it, after the last save)");
    expect(resume?.handoff).toContain("The final answer must be JSON with: verdict");
    expect(resume?.handoff).not.toMatch(/^FIXTURE/mu);
    // The runner may fetch exactly what the save point names.
    for (const ref of [saved.session, saved.outputs, saved.files[0] as BlobRef]) expect((await driver.fetch(`/runner/v1/blobs/${ref.digest}`)).status).toBe(200);
    // A second lost run counts from the save point it went on from.
    await send(second, { kind: "usage", inputTokens: 150, outputTokens: 30, cachedInputTokens: 0, microUsd: 10 });
    lose();
    expect(payload(first.attemptId)["lost"]).toMatchObject({ tokens: 660, microUsd: 903 });
  });

  it("is, for a retry, the newest earlier work attempt of the same round, whose save point stays its own", async () => {
    await start();
    const first = await claim();
    const saved = await save(first, { session: "s\n", states: { shop: sha("c") } });
    events = 0;
    const failed = await driver.complete(first, { outcome: "failed", failure: { reason: "runner", detail: "the disk is full", infrastructure: true }, stateCommits: {} });
    expect(failed.status).toBe(200);
    clock.advance(2 * 3600_000);
    const second = await claim();
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(payload(second.attemptId)).not.toHaveProperty("savepoint");
    expect(second.resume).toMatchObject({ from: first.attemptId, session: saved.session });
    expect(second.inheritedStates).toEqual([{ attemptId: first.attemptId, commits: { shop: sha("c") } }]);
    expect((await driver.fetch(`/runner/v1/blobs/${saved.session.digest}`)).status).toBe(200);
  });

  it("is nothing in a new check round, and nothing after an attempt that ended without a save point", async () => {
    const taskId = await start();
    const first = await claim();
    await save(first, { session: "s\n" });
    await driver.complete(first, { output: { verdict: "draft" } });
    const check = await claim();
    expect(check.resume).toBeUndefined();
    await driver.complete(check, { output: { pass: false, score: 0.2, findings: "Say more." } });
    const second = await claim();
    expect(second.task.round).toBe(2);
    expect(second.resume).toBeUndefined();
    await member.command("task.stop", { workspaceId, taskId });

    await start();
    const lost = await claim();
    await save(lost, { session: "t\n" });
    events = 0;
    await driver.complete(lost, { outcome: "failed", failure: { reason: "runner", detail: "full", infrastructure: true } });
    clock.advance(2 * 3600_000);
    const retried = await claim();
    expect(retried.resume).toBeDefined();
    // This one comes to its end for a person's answer without a save point: its work is newer than the saved session.
    await driver.fetch(at(retried, "brain-tool"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fence: retried.fence, callId: "q", tool: "task.note", input: { text: "n" } }) });
    await driver.complete(retried, { outcome: "failed", failure: { reason: "runner", detail: "full", infrastructure: true }, stateCommits: {} });
    clock.advance(2 * 3600_000);
    expect((await claim()).resume).toMatchObject({ from: lost.attemptId });
  });
});
