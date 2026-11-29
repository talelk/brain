import { appendFileSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_SESSION_BYTES, sha256Digest, type AttemptEventBody, type Resume, type SavedOutputs } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import { GovernorError } from "../../apps/runner/src/governor-client";
import { SavePoints, type SavePointDeps } from "../../apps/runner/src/savepoint";
import { collectOutputs } from "../../apps/runner/src/working-copy";
import { bareRepository, tempDir } from "./git-repo";
import { runnerWorld } from "./world";

/**
 * Save points on the runner (docs/architecture.md section 8): the order that keeps the session behind the tree, what is read from the folders
 * the agent writes, when one is taken, and a run that goes on from one.
 */
type Saved = Extract<AttemptEventBody, { kind: "savepoint" }>;

function world(over: Partial<SavePointDeps> = {}) {
  const root = tempDir("save");
  const stateDir = join(root, "state");
  const outDir = join(root, "out");
  mkdirSync(join(stateDir, "pi", "sessions"), { recursive: true });
  mkdirSync(outDir);
  const events: AttemptEventBody[] = [];
  const uploads: Array<{ name: string; kind: string; text: string }> = [];
  const states = { app: "a".repeat(40) };
  const tree = { states: states as Record<string, string>, during: (): void => undefined };
  let now = 0;
  const save = new SavePoints({
    attemptId: "a1", fence: 1, stateDir, outDir, engine: "pi", engineVersion: "1.4.0", secrets: () => [], emit: (event) => void events.push(event), flush: () => Promise.resolve(), signal: new AbortController().signal, nowMs: () => now,
    client: { uploadArtifact: (_attempt, upload, bytes) => { uploads.push({ name: upload.name, kind: upload.kind, text: Buffer.from(bytes).toString("utf8") }); return Promise.resolve({ digest: sha256Digest(bytes), bytes: bytes.length }); } },
    copy: { baseCommits: { app: "0".repeat(40) }, diff: () => Promise.resolve(new Uint8Array()), trees: () => Promise.resolve(""), touched: () => [], push: () => { tree.during(); return Promise.resolve(tree.states); } },
    ...over,
  });
  const session = join(stateDir, "pi", "sessions", "s.jsonl");
  const points = (): Saved[] => events.filter((event): event is Saved => event.kind === "savepoint");
  const uploaded = (name: string): string | undefined => uploads.filter((upload) => upload.name === name).at(-1)?.text;
  return { root, stateDir, outDir, events, uploads, tree, save, session, points, uploaded, pass: (ms: number) => void (now += ms) };
}
const line = (value: object): string => `${JSON.stringify(value)}\n`;
const header = line({ type: "session", version: 3 });

describe("a save point", () => {
  it("never holds a session that is ahead of the tree: it reads it first, to its last complete line", async () => {
    const w = world();
    writeFileSync(w.session, `${header}${line({ n: 1 })}{"n": 2, "cut`);
    w.save.session("pi/sessions/s.jsonl", false);
    // The engine goes on while the tree is taken.
    w.tree.during = () => { appendFileSync(w.session, `"}\n${line({ n: 3 })}`); writeFileSync(join(w.outDir, "late.md"), "written during the snapshot"); };
    await w.save.take();
    expect(w.uploaded("session.jsonl")).toBe(`${header}${line({ n: 1 })}`);
    // What came after is in the tree and /out, which are taken afterwards.
    expect(JSON.parse(w.uploaded("outputs.json") ?? "") as SavedOutputs).toMatchObject({ files: [{ name: "late.md" }] });
    expect(w.uploads.map((upload) => [upload.name, upload.kind])).toEqual([["out/late.md", "session"], ["outputs.json", "session"], ["session.jsonl", "session"]]);
    expect(w.points()).toMatchObject([{ engine: "pi", engineVersion: "1.4.0", stateCommits: w.tree.states, baseCommits: { app: "0".repeat(40) } }]);
  });

  it("removes the model token and every leased secret from the session, also where JSON escapes them", async () => {
    const secrets = ["bmt_model-token", 'pass"word\nline'];
    const w = world({ secrets: () => secrets });
    writeFileSync(w.session, `${header}${line({ output: `token=${secrets[0]}`, nested: { [secrets[0] as string]: [secrets[1]] } })}not json ${secrets[0]}\n`);
    w.save.session("pi/sessions/s.jsonl", false);
    await w.save.take();
    const text = w.uploaded("session.jsonl") ?? "";
    expect(text).toContain("[redacted]");
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toContain("pass\\\"word");
  });

  it("reads nothing through a link or from outside the folders the agent writes", async () => {
    const w = world();
    const outside = join(w.root, "host-secret.jsonl");
    writeFileSync(outside, line({ type: "session", secret: "host" }));
    writeFileSync(join(w.stateDir, "pi", "models.json"), '{"apiKey": "bmt_x"}\n');
    const attacks: Array<[string, () => void]> = [
      ["pi/sessions/link.jsonl", () => symlinkSync(outside, join(w.stateDir, "pi/sessions/link.jsonl"))],
      ["linked/host-secret.jsonl", () => symlinkSync(w.root, join(w.stateDir, "linked"))],
      ["pi/sessions/hard.jsonl", () => linkSync(outside, join(w.stateDir, "pi/sessions/hard.jsonl"))],
      ["../host-secret.jsonl", () => undefined],
      [outside, () => undefined],
      ["pi/models.json", () => undefined],
    ];
    for (const [file, attack] of attacks) {
      attack();
      w.save.session(file, false);
      writeFileSync(join(w.outDir, "turn.txt"), file);
      await w.save.take();
    }
    expect(w.points().every((point) => point.session === undefined)).toBe(true);
    symlinkSync(outside, join(w.outDir, "leak.txt"));
    mkdirSync(join(w.root, "elsewhere"));
    writeFileSync(join(w.root, "elsewhere", "inner.txt"), "host");
    symlinkSync(join(w.root, "elsewhere"), join(w.outDir, "dir"));
    await w.save.take();
    expect(w.uploads.some((upload) => upload.text === "host" || upload.text.includes('"secret":"host"') || upload.text.includes("bmt_x"))).toBe(false);
    expect(w.uploads.map((upload) => upload.name).filter((name) => name.startsWith("out/"))).toEqual(Array<string>(attacks.length).fill("out/turn.txt"));
    expect(collectOutputs(w.outDir)).toMatchObject({ files: [{ name: "turn.txt" }], skipped: ["dir", "leak.txt"] });
    // An output folder that has itself become a link leads nowhere.
    const swapped = join(w.root, "swapped");
    symlinkSync(join(w.root, "elsewhere"), swapped);
    expect(collectOutputs(swapped).files).toEqual([]);
  });

  it("is skipped when nothing changed, and sends again only what changed", async () => {
    const w = world();
    w.tree.states = {};
    await w.save.take();
    expect(w.points()).toEqual([]);
    writeFileSync(join(w.outDir, "a.txt"), "a");
    writeFileSync(join(w.outDir, "b.txt"), "b");
    await w.save.take();
    await w.save.take();
    expect(w.points()).toHaveLength(1);
    writeFileSync(join(w.outDir, "b.txt"), "b changed");
    await w.save.take();
    expect(w.points()).toHaveLength(2);
    expect(w.uploads.map((upload) => upload.name)).toEqual(["out/a.txt", "out/b.txt", "outputs.json", "out/b.txt", "outputs.json"]);
  });

  it("is taken at a turn boundary at most once a minute, with no timer, and at once after a compaction", async () => {
    const w = world();
    writeFileSync(w.session, header);
    w.save.session("pi/sessions/s.jsonl", false);
    const used = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, microUsd: 0, turns: 1 };
    const turn = async (): Promise<number> => { appendFileSync(w.session, line({ turn: w.points().length })); w.save.turn(used); await w.save.settled(); return w.points().length; };
    expect(await turn()).toBe(1);
    w.pass(59_000);
    expect(await turn()).toBe(1);
    w.pass(1_000);
    expect(await turn()).toBe(2);
    expect(w.points().at(-1)?.usage).toEqual(used);
    appendFileSync(w.session, line({ type: "compaction" }));
    w.save.session("pi/sessions/s.jsonl", true);
    await w.save.settled();
    expect(w.points()).toHaveLength(3);
  });

  it("leaves the session out when the goal has no storage left for it, saying so once, and fails when the files of /out find none", async () => {
    let full: (name: string) => boolean = (name) => name === "session.jsonl";
    const refusal = new GovernorError("upload", 409, "STORAGE_LIMIT", "The goal has no storage left for this file");
    const uploads: string[] = [];
    const w = world({ client: { uploadArtifact: (_attempt, upload, bytes) => { uploads.push(upload.name); return full(upload.name) ? Promise.reject(refusal) : Promise.resolve({ digest: sha256Digest(bytes), bytes: bytes.length }); } } });
    writeFileSync(w.session, header);
    w.save.session("pi/sessions/s.jsonl", false);
    await w.save.take();
    writeFileSync(join(w.outDir, "a.txt"), "a");
    await w.save.take();
    expect(w.points().map((point) => [point.session, point.outputs !== undefined])).toEqual([[undefined, true], [undefined, true]]);
    // The session is not offered again, and the agent's record says why once.
    expect(uploads.filter((name) => name === "session.jsonl")).toHaveLength(1);
    expect(w.events.filter((event) => event.kind === "text" && event.text.includes("goes on from the record"))).toHaveLength(1);
    full = (name) => name.startsWith("out/");
    writeFileSync(join(w.outDir, "b.txt"), "b");
    await expect(w.save.take()).rejects.toBe(refusal);
    expect(w.points()).toHaveLength(2);
  });

  it("leaves out a session larger than 16 MiB, and says so once", async () => {
    const w = world();
    writeFileSync(w.session, `${header}${line({ text: "x".repeat(MAX_SESSION_BYTES) })}`);
    w.save.session("pi/sessions/s.jsonl", false);
    await w.save.take();
    writeFileSync(join(w.outDir, "a.txt"), "a");
    await w.save.take();
    expect(w.points().map((point) => point.session)).toEqual([undefined, undefined]);
    expect(w.events.filter((event) => event.kind === "status").map((event) => event.kind === "status" && event.detail)).toEqual([expect.stringContaining("larger than 16 MiB")]);
  });

  it("does not end the attempt when it cannot be taken at a turn, but fails the call it was taken for", async () => {
    const w = world({ copy: { baseCommits: {}, diff: () => Promise.resolve(new Uint8Array()), trees: () => Promise.resolve(""), touched: () => [], push: () => Promise.reject(new Error("the store is away")) } });
    await w.save.keep();
    expect(w.events).toMatchObject([{ kind: "text", channel: "diagnostic", text: expect.stringContaining("the store is away") as string }]);
    await expect(w.save.sync()).rejects.toThrow("the store is away");
  });
});

describe("an attempt and its save points", () => {
  const restart = 'cat > /dev/null\necho \'{"restarted": true}\'\n';
  const project = (repo: string) => ({ name: "app", repo, branch: "main", access: "write" as const, network: [] });

  it("saves before and after a call with an effect, and once more when the session fails", async () => {
    const { gov, runner } = await runnerWorld();
    const origin = bareRepository({ "a.txt": "a\n" });
    let before: Saved[] = [];
    gov.onToolCall = (request) => { before = gov.eventsOf(offer.attemptId, "savepoint"); return { callId: request.callId, state: "approved" }; };
    const offer = gov.offer({
      agent: { native: "all" }, projects: [project(origin.repo)], tools: [gov.tool("deploy.restart", { effect: "privileged", script: `#!/bin/bash\n${restart}` })],
      task: { goal: "FIXTURE write app/b.txt b\nFIXTURE tool deploy.restart {}\nFIXTURE out made-by-the-end.md x\nFIXTURE fail the model went away" },
    });
    await runner.runOnce();
    // Before the call was asked for, what the agent had written was already saved and pushed.
    expect(before.at(-1)?.stateCommits["app"]).toMatch(/^[0-9a-f]{40}$/u);
    expect(before.at(-1)?.session).toBeDefined();
    expect(gov.completions.get(offer.attemptId)!.outcome).toBe("failed");
    // The last one is taken after the failure: it holds the file written after the call.
    const last = gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    expect(JSON.parse(new TextDecoder().decode(gov.blobs.get(last.outputs!.digest))) as SavedOutputs).toMatchObject({ files: [{ name: "made-by-the-end.md" }] });
    expect(gov.eventsOf(offer.attemptId).indexOf(last)).toBeGreaterThan(gov.eventsOf(offer.attemptId).findIndex((event) => event.kind === "tool.result"));
  });

  it("takes none for a check", async () => {
    const { gov, runner } = await runnerWorld();
    const offer = gov.offer({ kind: "check", task: { goal: "FIXTURE out note.md x" } });
    await runner.runOnce();
    expect(gov.eventsOf(offer.attemptId, "savepoint")).toEqual([]);
    expect(gov.artifacts.filter((artifact) => artifact.kind === "session")).toEqual([]);
  });

  /** One run that fails after writing, and the offer of the run that goes on from its last save point. */
  async function lostRun(goal: string) {
    const first = await runnerWorld();
    const origin = bareRepository({ "a.txt": "a\n" });
    const offered = { agent: { native: "all" as const }, projects: [project(origin.repo)] };
    const offer = first.gov.offer({ ...offered, task: { goal: `${goal}\nFIXTURE fail lost` } });
    await first.runner.runOnce();
    const point = first.gov.eventsOf(offer.attemptId, "savepoint").at(-1)!;
    const resume: Resume = {
      from: offer.attemptId, seq: 1, at: Date.UTC(2026, 10, 29), engine: point.engine, usage: point.usage, handoff: "the record of the lost run", calls: [],
      ...(point.session ? { session: point.session } : {}), ...(point.outputs ? { outputs: point.outputs } : {}),
    };
    // The next run is another runner with an empty state folder.
    const second = await runnerWorld();
    for (const [digest, bytes] of first.gov.blobs) second.gov.blobs.set(digest, bytes);
    const again = (over: Partial<Resume> = {}, task = goal) => second.gov.offer({ ...offered, resume: { ...resume, ...over }, inheritedStates: [{ attemptId: offer.attemptId, commits: point.stateCommits }], store: offer.store!, task: { goal: task } });
    const status = (attemptId: string): string[] => second.gov.eventsOf(attemptId, "status").map((event) => event.detail).filter((detail) => detail.startsWith("going on") || detail.startsWith("not put back"));
    return { first, second, offer, point, resume, again, status };
  }

  it("goes on with the saved files, /out and session, and runs no command the session holds as done", async () => {
    const goal = "FIXTURE write app/b.txt from the first run\nFIXTURE out note.md kept\nFIXTURE read app/b.txt\nFIXTURE reply saw: %last%";
    const w = await lostRun(goal);
    const offer = w.again();
    await w.second.runner.runOnce();
    expect(w.status(offer.attemptId)).toEqual(["going on from the save point of 2026-11-29T00:00:00.000Z (1 changed files, 1 saved files): the fixture session is reopened"]);
    expect(w.second.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", result: "saw: from the first run" });
    expect(w.second.gov.eventsOf(offer.attemptId, "native.call")).toEqual([]);
    expect(w.second.gov.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => [artifact.name, Buffer.from(artifact.bytes).toString()])).toEqual([["note.md", "kept"]]);
    expect(w.second.gov.completions.get(offer.attemptId)!.stateCommits["app"]).toMatch(/^[0-9a-f]{40}$/u);
  });

  it("goes on from the record, and says why, for another release, a damaged session or saved files that are gone", async () => {
    const w = await lostRun("FIXTURE write app/b.txt b\nFIXTURE out note.md kept");
    const task = "FIXTURE read app/b.txt\nFIXTURE reply saw %last%";
    const unreadable = new TextEncoder().encode("not a session\n");
    w.second.gov.blobs.set(sha256Digest(unreadable), unreadable);
    const list = JSON.parse(new TextDecoder().decode(w.second.gov.blobs.get(w.point.outputs!.digest))) as SavedOutputs;
    w.second.gov.blobs.delete(list.files[0]!.digest);
    const worse = w.again({ session: { digest: sha256Digest(unreadable), bytes: unreadable.length } }, task);
    await w.second.runner.runOnce();
    expect(w.status(worse.attemptId)).toEqual([expect.stringContaining("the saved session is damaged"), "not put back, because the stored bytes are gone or damaged: note.md"]);
    expect(w.second.gov.completions.get(worse.attemptId)!.outcome).toBe("succeeded");

    const damaged = w.again({ session: { digest: sha256Digest(new TextEncoder().encode("gone")), bytes: 4 } }, task);
    await w.second.runner.runOnce();
    expect(w.status(damaged.attemptId)[0]).toContain("the saved session is damaged");

    const newer = w.again({ engineVersion: "2.0.0" }, task);
    await w.second.runner.runOnce();
    expect(w.status(newer.attemptId)[0]).toContain("with a new session built from the record: fixture changed from version 2.0.0 to unknown");
    expect(w.second.gov.completions.get(newer.attemptId)).toMatchObject({ outcome: "succeeded", result: "saw b" });
  });

  it("fails the setup in plain words when the saved state is not in the store", async () => {
    const w = await lostRun("FIXTURE write app/b.txt b");
    const offer = w.second.gov.offer({ ...w.again(), attemptId: "elsewhere", projects: w.offer.projects, inheritedStates: [{ attemptId: w.offer.attemptId, commits: { app: "f".repeat(40) } }], store: w.offer.store! });
    w.second.gov.queue.shift();
    await w.second.runner.runOnce();
    expect(w.second.gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "failed", failure: { reason: "setup", infrastructure: false, detail: expect.stringContaining("the git store no longer holds the state of the saved work of this task") as string } });
  });

  it("keeps the session of the attempt, not of the correction of its answer", async () => {
    const { gov, runner } = await runnerWorld({ savepointEveryMs: 0 });
    const offer = gov.offer({ task: { goal: "FIXTURE reply not json", outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }, prompt: 'FIXTURE @correction json {"ok": true}' });
    await runner.runOnce();
    expect(gov.completions.get(offer.attemptId)).toMatchObject({ outcome: "succeeded", output: { ok: true } });
    expect(new Set(gov.artifacts.filter((artifact) => artifact.name === "session.jsonl").map((artifact) => artifact.digest)).size).toBe(1);
  });
});
