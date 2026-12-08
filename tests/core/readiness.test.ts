import type { Health, ReadinessItem } from "@brain/contracts";
import { activeManifest } from "../../apps/governor/src/workspace/store";
import git from "isomorphic-git";
import fs from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readiness } from "../../apps/governor/src/health/readiness";
import { enrolRunner } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { makeWorkspace, testClock } from "./work";

/** Readiness (docs/model.md): before any work starts, what would stop it and what will bite later, each with the place that puts it right. */
const clock = testClock();
let harness: Harness;
/** The model servers that answer. */
const answering = new Set<string>();
const fetch = (input: string | URL | Request): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  return [...answering].some((base) => url.startsWith(base)) ? Promise.resolve(new Response("{}", { status: 200 })) : Promise.reject(new Error("tests do not reach the network"));
};

const health = async (client: Client, workspaceId: string): Promise<Health> => client.query("health", { workspaceId });
const of = (answer: Health, level: ReadinessItem["level"]): string[] => answer.readiness.filter((item) => item.level === level).map((item) => item.id);
const find = (answer: Health, id: ReadinessItem["id"]): ReadinessItem[] => answer.readiness.filter((item) => item.id === id);
const model = (name: string, url: string, extra = ""): string => `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "${url}"\nmodel = "m"\n${extra}`;

beforeAll(async () => { harness = await createHarness({ clock, fetch }); });
afterAll(() => harness.close());

describe("readiness", () => {
  it("says every blocker with where to put it right, and secret names to admins only", async () => {
    const empty = await makeWorkspace(harness, "Empty", { noModel: true, packs: [] });
    const bare = await health(harness.admin, empty.workspaceId);
    expect(of(bare, "blocker")).toEqual(["no-model", "no-runner", "no-agent", "no-agent"]);
    expect(find(bare, "no-model")[0]?.fix).toEqual({ screen: "general", anchor: "models" });
    expect(find(bare, "no-agent").map((item) => item.params["agent"])).toEqual(["planner", "checker"]);

    const { workspaceId } = await makeWorkspace(harness, "Blocked", {
      noModel: true, agents: { planner: {}, builder: { native: "all" }, operator: { tools: ["host.run"] } },
      tools: { "host.run": 'description = "Runs."\neffect = "privileged"\nhost_command = "restart"\n[inputs.name]\ntype = "string"\n' },
      brain: `${model("main", "https://keyed.example/v1", 'key = "secret:model-main"\n')}[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\ncredential = "secret:shop-token"\n`,
    });
    const member = await harness.member(workspaceId, "mo@example.com", "member");
    const keyless = await health(harness.admin, workspaceId);
    expect(find(keyless, "model-key")[0]).toMatchObject({ level: "blocker", params: { secrets: ["model-main"] }, fix: { screen: "people" } });
    expect(find(keyless, "credential")[0]).toMatchObject({ level: "blocker", params: { project: "shop", secret: "shop-token" }, fix: { screen: "people" } });
    const told = await health(member, workspaceId);
    expect(find(told, "credential")[0]?.params).toEqual({ project: "shop" });
    expect(find(told, "model-key")[0]?.params).toEqual({ count: 1 });
    expect(JSON.stringify(told.readiness)).not.toContain("shop-token");

    // A key set and a model that does not answer, a runner of another trust domain, then one that lacks what an agent needs.
    await harness.admin.command("secret.set", { workspaceId, name: "model-main", value: "k-123456" });
    await harness.admin.command("secret.set", { workspaceId, name: "shop-token", value: "t-123456" });
    clock.advance(120_000);
    const far = await enrolRunner(harness, {}, { name: "far", domains: ["prod"] });
    const silent = await health(harness.admin, workspaceId);
    expect(find(silent, "model-unreachable")[0]).toMatchObject({ level: "blocker", params: { name: "main", detail: "The model server did not answer" }, fix: { screen: "general", anchor: "models" } });
    expect(find(silent, "no-domain-runner")[0]).toMatchObject({ level: "blocker", params: { domain: "" }, fix: { screen: "health", anchor: "runners" } });
    expect(far.runnerId).toBeTruthy();
    const plain = await enrolRunner(harness, {}, { name: "plain", capabilities: ["bash"] });
    answering.add("https://keyed.example");
    clock.advance(120_000);
    await plain.heartbeat([]);
    const lacking = await health(harness.admin, workspaceId);
    expect(find(lacking, "agent-runner").map((item) => item.params)).toEqual([
      { agents: ["builder", "checker", "worker"], what: "capability", need: "native-tools" }, { agents: ["operator"], what: "capability", need: "host:restart" },
    ]);
    expect(of(lacking, "ok")).toEqual(["model", "runner"]);
  });

  it("says the warnings, and one model that does not answer beside one that does", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Warned", {
      noModel: true, agents: { planner: { tools: ["fetch.any"] }, checker: { tools: ["ticket.post"] } },
      tools: {
        "fetch.any": 'description = "Reads a page."\neffect = "read"\nnetwork = ["*"]\n[inputs.url]\ntype = "string"\n',
        "ticket.post": 'description = "Posts."\neffect = "write"\nsecrets = ["tickets-token"]\n[inputs.text]\ntype = "string"\n',
      },
      plays: {
        nightly: 'title = "Nightly"\n[trigger]\nschedule = "0 3 * * *"\npaused = true\n[[step]]\nid = "do"\nagent = "planner"\ngoal = "Do."\n',
        morning: 'title = "Morning"\n[trigger]\nschedule = "0 6 * * *"\n[[step]]\nid = "do"\nagent = "planner"\ngoal = "Do."\n',
        issue: 'title = "Issue"\n[trigger]\nwebhook = "github.issues.opened"\n[[step]]\nid = "do"\nagent = "planner"\ngoal = "Do."\nverify = [{ command = "pnpm test" }]\n',
      },
      brain: `${model("main", "https://keyed.example/v1")}${model("spare", "https://silent.example/v1", "input_usd_per_mtok = 1\noutput_usd_per_mtok = 1\n")}`
        + '[[project]]\nname = "shop"\nrepo = "https://example.com/shop.git"\nsetup = "pnpm install"\n[[project]]\nname = "open"\nrepo = "https://example.com/open.git"\nnetwork = ["*"]\naccess = "read"\n'
        + '[teams]\nwebhook = "secret:teams-webhook"\n[approvals."ticket.post"]\ntargets = ["x"]\nper_day = 1\nuntil = 2026-11-01\n[approvals."fetch.any"]\ntargets = ["x"]\nper_day = 1\nuntil = 2026-11-20\n',
    });
    answering.add("https://keyed.example");
    clock.advance(120_000);
    const runner = await enrolRunner(harness, {}, { name: "fixture only", engines: ["fixture"] });
    await runner.heartbeat([]);
    const first = await health(harness.admin, workspaceId);
    expect(find(first, "model-silent")).toMatchObject([{ level: "warning", params: { name: "spare" } }]);
    for (const id of ["secret", "webhook-secret", "setup-network", "open-network", "sandbox", "unpriced", "no-cap", "approval-expired", "approval-ending", "schedule-paused", "backup"] as const) expect(of(first, "warning")).toContain(id);
    expect(find(first, "secret").map((item) => item.params)).toEqual([{ use: "tool", tool: "ticket.post", secret: "tickets-token" }, { use: "teams", secret: "teams-webhook" }]);
    expect(find(first, "open-network").map((item) => item.params)).toEqual([{ project: "open" }, { tool: "fetch.any" }]);
    expect(find(first, "setup-network")[0]).toMatchObject({ params: { project: "shop" }, fix: { screen: "projects" } });
    expect(find(first, "webhook-secret")[0]?.params).toEqual({ plays: ["issue"] });
    // A backup and a git store are made on the host: their sentences say how, and nothing in the app is offered to press.
    const onHost = ["backup", "no-store"];
    for (const item of first.readiness) if (item.level !== "ok") expect(item.fix === null, item.id).toBe(onHost.includes(item.id));

    // A time that passed and started nothing is overdue; a paused queue, a failed push and a backup grown old are said.
    clock.advance(26 * 3_600_000);
    fs.writeFileSync(join(harness.dataDir, "backup.marker"), "x");
    fs.utimesSync(join(harness.dataDir, "backup.marker"), new Date(clock.now - 3 * 86_400_000), new Date(clock.now - 3 * 86_400_000));
    expect(of(await health(harness.admin, workspaceId), "warning")).toContain("schedule-overdue");
    expect(find(await health(harness.admin, workspaceId), "backup")[0]?.params).toEqual({ days: 3 });
    const brain = (await harness.admin.query("file.read", { workspaceId, path: "brain.toml" })).content;
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: `${brain}[limits]\npaused = true\ndaily_spend_usd = 5\n` }] });
    const paused = await health(harness.admin, workspaceId);
    expect(of(paused, "warning")).toContain("queue-paused");
    expect(of(paused, "warning")).not.toContain("no-cap");
    expect(of(paused, "warning")).not.toContain("schedule-overdue");
  });

  it("says a newer pack release and a failed push of the files", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Behind", { agents: { planner: {} } });
    const snapshot = activeManifest(harness.governor.gov, workspaceId);
    const items = readiness({
      manifest: snapshot, models: [], modelKeysUnset: new Map(), routes: () => [], level: "internal", cleared: new Set(), hasSecret: () => true, runners: [], admin: true, now: clock.now, triggers: [], backupAt: clock.now,
      auditProblem: "Event 3 does not chain to the one before", invalid: undefined, updates: 2, push: { ok: false, atMs: clock.now, commit: "abc", message: "the remote refused" }, unpriced: false, store: true, attachedBytes: 0,
    });
    expect(items.filter((item) => item.level === "warning")[0]?.id).toBe("record");
    expect(items.find((item) => item.id === "pack-update")).toMatchObject({ level: "warning", params: { count: 2 }, fix: { screen: "general" } });
    expect(items.find((item) => item.id === "push-failed")).toMatchObject({ level: "warning", params: { detail: "the remote refused" }, fix: { screen: "general", anchor: "connections" } });
  });

  it("an invalid folder kept on its earlier files is a blocker until a valid commit is taken", async () => {
    const { workspaceId, slug } = await makeWorkspace(harness, "Broken", { agents: { planner: {}, checker: {} } });
    const dir = join(harness.dataDir, "workspaces", slug);
    fs.writeFileSync(join(dir, "brain.toml"), 'name = "Broken"\nunknown_key = true\n');
    await git.add({ fs, dir, filepath: "brain.toml" });
    await git.commit({ fs, dir, message: "Tightened by hand", author: { name: "someone", email: "someone@example.com" } });
    expect(find(await health(harness.admin, workspaceId), "invalid-folder")).toEqual([]);
    await harness.restart();
    const stuck = await health(harness.admin, workspaceId);
    expect(find(stuck, "invalid-folder")).toMatchObject([{ level: "blocker", params: { count: 1, path: "brain.toml" }, fix: { screen: "files" } }]);
    expect(stuck.readiness[0]?.level).toBe("blocker");
    await harness.admin.command("file.write", { workspaceId, files: [{ path: "brain.toml", content: 'name = "Broken"\npacks = ["core"]\n' }] });
    expect(find(await health(harness.admin, workspaceId), "invalid-folder")).toEqual([]);
  });
});
