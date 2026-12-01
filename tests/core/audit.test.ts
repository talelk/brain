import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyLog } from "../../apps/governor/src/health/health";
import { checkpoint } from "../../apps/governor/src/trust/audit";
import { createHarness, type Harness } from "./harness";

let harness: Harness;
let workspaceId: string;
beforeEach(async () => {
  harness = await createHarness();
  ({ workspaceId } = await harness.createWorkspace());
  await harness.admin.command("secret.set", { workspaceId, name: "github", value: "a-secret-value" });
  await harness.admin.command("file.write", { workspaceId, files: [{ path: "memory/note.md", content: "---\ntype: Note\ntitle: Note\n---\n" }] });
});
afterEach(() => harness.close());

const events = () => harness.governor.gov.db.prepare("SELECT seq, type, workspace_id AS workspaceId, subject, actor_kind AS actorKind, actor_id AS actorId FROM events ORDER BY seq").all() as Array<{ seq: number; type: string; workspaceId: string | null; subject: string; actorKind: string; actorId: string }>;

describe("audit.verify", () => {
  it("every change is one event of the chain, with who made it", async () => {
    const me = (await harness.admin.query("me", {})).user;
    expect(events().map((event) => [event.type, event.actorKind])).toEqual([
      ["audit.keyRecorded", "system"], ["user.signed_in", "person"], ["setup.completed", "person"], ["workspace.created", "person"], ["secret.set", "person"], ["workspace.changed", "person"],
    ]);
    expect(events().slice(1).every((event) => event.actorId === me?.id)).toBe(true);
    expect(events().slice(3).every((event) => event.workspaceId === workspaceId)).toBe(true);
    // A refused change records nothing.
    await expect(harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: "nonsense" }] })).rejects.toMatchObject({ code: "INVALID_WORKSPACE" });
    expect(events()).toHaveLength(6);
  });

  it("passes on an untouched log, with its signed checkpoint", async () => {
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true, events: 6, checkpoints: 0, head: { seq: 6 } });
    checkpoint(harness.governor.gov);
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true, events: 6, checkpoints: 1 });
    await harness.restart();
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: true, events: 6, checkpoints: 1 });
  });

  it("goes on from where it got to: what is added since is judged, and a record changed behind it is found by a pass over the whole log", async () => {
    const gov = harness.governor.gov;
    const problem = async (): Promise<string | null> => (await harness.admin.query("health", { workspaceId })).audit.problem;
    expect([await problem(), (await verifyLog(gov, false)).ok]).toEqual([null, true]);
    await harness.admin.command("secret.set", { workspaceId, name: "second", value: "another-secret-value" });
    expect(await verifyLog(gov, false)).toMatchObject({ ok: true, events: 7, head: { seq: 7 } });
    // A record from before is not read again by a pass that goes on, and is found by the next pass over the whole log, which Health then says.
    gov.db.exec("UPDATE events SET actor_id = 'someone-else' WHERE seq = 3");
    expect((await verifyLog(gov, false)).ok).toBe(true);
    expect(await verifyLog(gov, true)).toMatchObject({ ok: false, break: { kind: "event-edited", seq: 3 } });
    expect(await problem()).toContain("event 3");
  });

  it.each<[string, string, string, number]>([
    ["an event added since", "UPDATE events SET actor_id = 'someone-else' WHERE seq = 7", "event-edited", 7],
    ["the last event it had read", "UPDATE events SET payload_json = '{}' WHERE seq = 6", "event-edited", 6],
    ["the end it had read, cut off", "DELETE FROM events WHERE seq >= 6", "tail-truncated", 6],
  ])("a pass that goes on finds a change of %s, and says so until the whole log is read again", async (_name, tamper, kind, seq) => {
    const gov = harness.governor.gov;
    expect((await verifyLog(gov, false)).ok).toBe(true);
    await harness.admin.command("secret.set", { workspaceId, name: "second", value: "another-secret-value" });
    gov.db.exec(tamper);
    for (let pass = 0; pass < 2; pass += 1) expect(await verifyLog(gov, false)).toMatchObject({ ok: false, break: { kind, seq } });
  });

  it.each<[string, string]>([["a number too large", '{"a":1e400}'], ["half a character", '{"a":"\\ud800"}']])("says a break, and goes on saying it, where a payload holds %s that no digest can be taken of", async (_name, payload) => {
    const gov = harness.governor.gov;
    const health = async () => (await harness.admin.query("health", { workspaceId })).audit.problem;
    expect([(await verifyLog(gov, true)).ok, await health()]).toEqual([true, null]);
    gov.db.prepare("UPDATE events SET payload_json = ? WHERE seq = 3").run(payload);
    expect(await harness.admin.query("audit.verify", {})).toMatchObject({ ok: false, break: { kind: "payload-edited", seq: 3 } });
    expect(await health()).toContain("event 3");
    await harness.restart();
    expect(await harness.admin.query("health", { workspaceId }).then((h) => h.audit.problem)).toContain("event 3");
  });

  it("keeps no verdict that all is well after a pass that could not be made, and keeps a break found before", async () => {
    const gov = harness.governor.gov;
    const problem = async () => (await harness.admin.query("health", { workspaceId })).audit.problem;
    expect([(await verifyLog(gov, true)).ok, await problem()]).toEqual([true, null]);
    const run = gov.reader.run;
    gov.reader.run = () => Promise.reject(new Error("the reading thread failed"));
    await expect(verifyLog(gov, true)).rejects.toThrow("the reading thread failed");
    expect(await problem()).toContain("could not be verified");
    gov.reader.run = run;
    expect([(await verifyLog(gov, true)).ok, await problem()]).toEqual([true, null]);
    gov.db.exec("UPDATE events SET actor_id = 'someone-else' WHERE seq = 3");
    await verifyLog(gov, true);
    gov.reader.run = () => Promise.reject(new Error("the reading thread failed"));
    await expect(verifyLog(gov, true)).rejects.toThrow();
    expect(await problem()).toContain("event 3");
    gov.reader.run = run;
  });

  it.each<[string, string, string, number]>([
    ["a row whose payload was edited", "UPDATE events SET payload_json = replace(payload_json, 'github', 'other') WHERE type = 'secret.set'", "payload-edited", 5],
    ["a row whose actor was edited", "UPDATE events SET actor_id = 'someone-else' WHERE seq = 3", "event-edited", 3],
    ["a removed row", "DELETE FROM events WHERE seq = 5", "sequence-gap", 6],
    ["rows removed from the end after a checkpoint", "DELETE FROM events WHERE seq = 6", "tail-truncated", 6],
  ])("fails after %s, naming where", async (_name, tamper, kind, seq) => {
    checkpoint(harness.governor.gov);
    harness.governor.gov.db.exec(tamper);
    const result = await harness.admin.query("audit.verify", {});
    expect(result).toMatchObject({ ok: false, break: { kind, seq } });
    expect(result.break?.detail).toBeTruthy();
  });
});
