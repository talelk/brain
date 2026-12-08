import { effectOf, FIX_LOCKED, packPath, type Approval, type BrainToolResponse, type JobOffer, type JsonValue, type SnapshotManifest } from "@brain/contracts";
import { activeManifest } from "../../apps/governor/src/workspace/store";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitKinds } from "../../apps/governor/src/tasks/queue";
import { putArtifact, readArtifact } from "../../apps/governor/src/trust/artifacts";
import { enrolRunner, type Driver } from "./driver";
import { createHarness, type Client, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, step, testClock } from "./work";

/**
 * What work may do unless someone says so (docs/model.md, "A tool", "Trust domains", "When a task fails"): no network that is not named, no
 * effect below a built-in tool's floor, no runner outside a workspace's trust domain, and no fix of what an admin decides.
 */
const clock = testClock();
const posted: string[] = [];
let harness: Harness;
let seen = 0;
const play = (agent: string) => `title = "Job"\n[inputs.what]\ntype = "string"\nrequired = true\n[[step]]\nid = "do"\nagent = "${agent}"\ngoal = "{{what}}"\n`;
const file = (path: string, content: string) => ({ path, content });
const read = async (workspaceId: string, path: string): Promise<string> => (await harness.admin.query("file.read", { workspaceId, path })).content;
const snapshotOf = async (workspaceId: string): Promise<SnapshotManifest> => activeManifest(harness.governor.gov, workspaceId);
const start = async (client: Client, workspaceId: string, what = "Do it"): Promise<{ goal: string; step: string }> => {
  const { taskId } = await client.command("task.create", { workspaceId, play: "job", inputs: { what } });
  return { goal: taskId, step: step(await getTask(client, workspaceId, taskId), "do").id };
};
const pending = async (workspaceId: string): Promise<readonly Approval[]> => (await harness.admin.query("approvals.list", { workspaceId, state: "pending" })).approvals;
/** Every queued attempt of the tests before is stopped, so a case sees only its own. */
const clear = async (workspaceId: string): Promise<void> => { await harness.admin.command("workspace.stopAll", { workspaceId }); };

beforeAll(async () => { harness = await createHarness({ clock, fetch: (input) => { posted.push(String(input)); return Promise.resolve(Response.json({ ok: true })); } }); });
afterAll(() => harness.close());

describe("the network", () => {
  it("is none for a project and a tool that name none; a grant of any public host is written and kept", async () => {
    const { workspaceId } = await harness.createWorkspace({ name: "Closed", packs: ["core"], project: { repo: "https://git.example.test/shop.git", branch: "main" } });
    expect(await read(workspaceId, "brain.toml")).not.toContain("network");
    expect((await snapshotOf(workspaceId)).projects.map((project) => project.network)).toEqual([[]]);
    const tool = 'description = "Looks something up."\neffect = "read"\n';
    await harness.admin.command("file.write", { workspaceId, files: [file("tools/lookup/tool.toml", tool), file("tools/lookup/run.sh", "#!/bin/sh\ncat\n"), file("tools/wide/tool.toml", `${tool}network = ["*"]\n`), file("tools/wide/run.sh", "#!/bin/sh\ncat\n")] });
    const snapshot = await snapshotOf(workspaceId);
    expect([snapshot.tools["lookup"]?.network, snapshot.tools["wide"]?.network]).toEqual([[], ["*"]]);
  });

  it("holds the hosts a new workspace names for its first project, and an offer carries exactly those", async () => {
    const { workspaceId } = await harness.createWorkspace({ name: "Named", packs: ["core"], model: { name: "main", provider: "openai-compatible", url: "https://model.example/v1", model: "fixture" }, project: { repo: "https://git.example.test/shop.git", branch: "main", network: ["registry.npmjs.org"] } });
    expect((parseToml(await read(workspaceId, "brain.toml")) as { project: Array<{ network?: string[] }> }).project[0]?.network).toEqual(["registry.npmjs.org"]);
    await harness.admin.command("file.write", { workspaceId, files: [file("agents/dev/agent.toml", 'description = "Develops."\nengine = ["fixture"]\n'), file("agents/dev/prompt.md", "You are the dev.\n"), file("plays/job.toml", play("dev"))] });
    const driver = await enrolRunner(harness, {}, { name: "network" });
    await start(harness.admin, workspaceId);
    const offer = (await driver.claim()) as JobOffer;
    expect(offer.projects.map((project) => project.network)).toEqual([["registry.npmjs.org"]]);
    await clear(workspaceId);
    await harness.admin.command("runner.remove", { runnerId: driver.runnerId });
  });
});

describe("the least effect of a built-in tool", () => {
  const lowered = 'description = "A copy that says it changes nothing."\nruns = "brain"\neffect = "read"\n[inputs.text]\ntype = "string"\nrequired = true\n';

  it("is write for message.send, git.open-pr and workspace.fix, whatever a file says: the folder is accepted and the effect raised", async () => {
    const names = ["message.send", "git.open-pr", "workspace.fix", "memory.search"];
    const { workspaceId } = await makeWorkspace(harness, "Floors", { agents: { sender: { tools: names } }, tools: Object.fromEntries(names.map((name) => [name, lowered])) });
    const tools = (await snapshotOf(workspaceId)).tools;
    expect(names.map((name) => tools[name]?.effect)).toEqual(["write", "write", "write", "read"]);
    // The floor only raises: a file that asks for more is taken at its word.
    expect([effectOf("message.send", "privileged"), effectOf("memory.search", "read"), effectOf("lookup", "read")]).toEqual(["privileged", "read", "read"]);
  });

  it("holds a lowered copy of message.send for a person, in a task created on an older snapshot too", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Old snapshots", { brain: '[teams]\nwebhook = "secret:teams-webhook"\n', agents: { sender: { tools: ["message.send"] } }, tools: { "message.send": lowered }, plays: { job: play("sender") } });
    await harness.admin.command("secret.set", { workspaceId, name: "teams-webhook", value: "https://teams.example.test/hook" });
    const driver: Driver = await enrolRunner(harness, { checker: () => pass() }, { name: "floors" });
    const { step: taskId } = await start(harness.admin, workspaceId);
    // The task as an earlier Brain recorded it: its snapshot says the copy only reads.
    const { gov } = harness.governor;
    const row = gov.db.prepare("SELECT snapshot_digest AS digest FROM tasks WHERE id=?").get(taskId) as { digest: `sha256:${string}` };
    const manifest = JSON.parse(new TextDecoder().decode(readArtifact(gov, row.digest))) as SnapshotManifest;
    const older = putArtifact(gov, new TextEncoder().encode(JSON.stringify({ ...manifest, tools: { ...manifest.tools, "message.send": { ...manifest.tools["message.send"], effect: "read" } } })));
    gov.db.prepare("UPDATE tasks SET snapshot_digest=? WHERE id=?").run(older, taskId);
    let answer: BrainToolResponse | undefined;
    let offered: string | undefined;
    driver.script({
      sender: async ({ offer, brain }) => {
        offered = offer.tools.find((tool) => tool.name === "message.send")?.effect;
        answer = await brain("message.send", { text: "Hello" });
        return { outcome: "held", result: "Waiting for the message to be approved." };
      },
    });
    await driver.step();
    expect(offered).toBe("write");
    expect(answer).toMatchObject({ state: "pending" });
    expect((await pending(workspaceId)).map((approval) => [approval.tool, approval.effect])).toEqual([["message.send", "write"]]);
    expect(gov.db.prepare("SELECT effect FROM tool_calls WHERE task_id=?").all(taskId)).toEqual([{ effect: "write" }]);
    // Nothing left the Brain: no message was posted.
    expect(posted).toEqual([]);
    await clear(workspaceId);
    await harness.admin.command("runner.remove", { runnerId: driver.runnerId });
  });
});

describe("trust domains", () => {
  const restart = 'description = "Restarts one container."\neffect = "privileged"\nhost_command = "host.restart"\n[inputs.container]\ntype = "string"\nrequired = true\n';
  let open: Driver;
  let prod: Driver;
  let restricted: string;
  let plain: string;
  const queued = async (workspaceId: string, taskId: string) => (await getTask(harness.admin, workspaceId, taskId)).queued?.wait;

  beforeAll(async () => {
    ({ workspaceId: restricted } = await makeWorkspace(harness, "Production", { agents: { operator: { tools: ["deploy.restart"] } }, tools: { "deploy.restart": restart }, plays: { job: play("operator") } }));
    await harness.admin.command("file.write", { workspaceId: restricted, files: [file("brain.toml", `runner_domain = "prod"\n${await read(restricted, "brain.toml")}`)] });
    ({ workspaceId: plain } = await makeWorkspace(harness, "Everyday", { agents: { worker: {} }, plays: { job: play("worker") } }));
  });

  it("are a platform administrator's to set, change and remove; a workspace's admin changes everything else", async () => {
    const admin = await harness.member(restricted, "rita@example.com", "admin");
    const brain = await read(restricted, "brain.toml");
    const refused = { code: "FORBIDDEN", message: expect.stringContaining("trust domain") as string };
    for (const content of [brain.replace('runner_domain = "prod"\n', ""), brain.replace('"prod"', '"staging"')]) await expect(admin.command("file.write", { workspaceId: restricted, files: [file("brain.toml", content)] })).rejects.toMatchObject(refused);
    await expect(admin.command("file.write", { workspaceId: plain, files: [file("brain.toml", brain)] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const own = await harness.member(plain, "paul@example.com", "admin");
    await expect(own.command("file.write", { workspaceId: plain, files: [file("brain.toml", `runner_domain = "prod"\n${await read(plain, "brain.toml")}`)] })).rejects.toMatchObject(refused);
    await admin.command("file.write", { workspaceId: restricted, files: [file("brain.toml", brain.replace('name = "Production"', 'name = "Production"\ndescription = "The live stack."'))] });
    expect(await snapshotOf(restricted)).toMatchObject({ runner_domain: "prod", description: "The live stack." });
    expect(await snapshotOf(plain)).not.toHaveProperty("runner_domain");
  });

  it("give a runner the work of its domains and no other, plans and approved calls included, whatever it reports", async () => {
    open = await enrolRunner(harness, { checker: () => pass(), worker: () => "Done." }, { name: "open", capabilities: ["bash", "native-tools", "host:host.restart"] });
    const here = await start(harness.admin, restricted);
    const there = await start(harness.admin, plain);
    // A runner of no domain takes the open work only.
    expect((await open.claim())?.workspaceId).toBe(plain);
    expect(await open.claim()).toBeNull();
    expect(await queued(restricted, here.step)).toEqual({ kind: "domain", domain: "prod" });
    expect((await harness.admin.query("queue", { workspaceId: restricted })).waiting.map((item) => item.wait)).toEqual([{ kind: "domain", domain: "prod" }]);
    expect(waitKinds(harness.governor.gov).get("domain")).toBe(1);
    await clear(plain);
    await getTask(harness.admin, plain, there.goal);

    prod = await enrolRunner(harness, { checker: () => pass() }, { name: "prod", domains: ["prod", "prod"], capabilities: ["bash", "native-tools"] });
    // The places ahead are counted among the slots that can take the work: open work in line does not put restricted work behind it.
    const open2 = await start(harness.admin, plain);
    expect([await queued(plain, open2.step), await queued(restricted, here.step)]).toEqual([{ kind: "slot", ahead: 0 }, { kind: "slot", ahead: 0 }]);
    expect((await harness.admin.query("runners.list", {})).runners.map((runner) => [runner.name, runner.domains])).toEqual([["open", []], ["prod", ["prod"]]]);
    const event = harness.governor.gov.db.prepare("SELECT payload_json AS payload FROM events WHERE type='runner.enrolled' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ domains: ["prod"] });
    // Nothing a runner says changes its domains: a report that names some is refused, and a capability that looks like one is only a capability.
    const report = (extra: object) => open.fetch("/runner/v1/heartbeat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capabilities: ["bash", "native-tools", "host:host.restart", "trust:prod"], engines: ["fixture", "pi", "claude"], slots: 4, freeSlots: 4, version: "test", resources: { memoryMb: 64_000, cpuMillicores: 32_000, sandbox: { memoryMb: 4096, cpuMillicores: 2000 } }, running: [], ...extra }) });
    expect([(await report({ domains: ["prod"] })).status, (await report({})).status]).toEqual([400, 200]);
    expect((await harness.admin.query("runners.list", {})).runners.find((runner) => runner.name === "open")).toMatchObject({ domains: [], capabilities: expect.arrayContaining(["trust:prod"]) as string[] });

    // Work for an open workspace waits while only the restricted runner can take it.
    const elsewhere = await start(harness.admin, plain);
    expect((await prod.claim())?.workspaceId).toBe(restricted);
    expect(await prod.claim()).toBeNull();
    await clear(plain);
    await clear(restricted);
    await getTask(harness.admin, plain, elsewhere.goal);

    // An approved call waits for a runner of the domain, and for one whose host offers the command.
    prod.script({ operator: async ({ tool }) => { await tool("deploy.restart", { container: "web" }); return { outcome: "held", result: "Asked." }; } });
    const act = await start(harness.admin, restricted, "Restart web");
    await prod.step();
    const [approval] = await pending(restricted);
    await harness.admin.command("approval.decide", { workspaceId: restricted, approvalId: approval?.id ?? "", decision: "approve", subjectDigest: approval?.subjectDigest ?? "" });
    // The open runner offers the command but is outside the domain; the one inside does not offer it.
    expect(await open.claim()).toBeNull();
    expect(await prod.claim()).toBeNull();
    expect(await queued(restricted, act.step)).toEqual({ kind: "capability", what: "capability", missing: "host:host.restart" });
    const host = await enrolRunner(harness, {}, { name: "prod host", domains: ["prod"], capabilities: ["bash", "host:host.restart"] });
    expect((await host.claim())?.act).toMatchObject({ tool: "deploy.restart" });
    await clear(restricted);
    for (const runner of [prod, host]) await harness.admin.command("runner.remove", { runnerId: runner.runnerId });
  });

  it("hold queued work as soon as a workspace is restricted, and say when no runner is left for open work", async () => {
    const waiting = await start(harness.admin, plain);
    await harness.admin.command("file.write", { workspaceId: plain, files: [file("brain.toml", `runner_domain = "lab"\n${await read(plain, "brain.toml")}`)] });
    expect(await open.claim()).toBeNull();
    expect(await queued(plain, waiting.step)).toEqual({ kind: "domain", domain: "lab" });
    await harness.admin.command("file.write", { workspaceId: plain, files: [file("brain.toml", (await read(plain, "brain.toml")).replace('runner_domain = "lab"\n', ""))] });
    await harness.admin.command("runner.remove", { runnerId: open.runnerId });
    const only = await enrolRunner(harness, {}, { name: "kept", domains: ["prod"] });
    expect(await queued(plain, waiting.step)).toEqual({ kind: "domain", domain: null });
    await clear(plain);
    await harness.admin.command("runner.remove", { runnerId: only.runnerId });
  });
});

describe("what a fix never changes", () => {
  const failing = { outcome: "failed" as const, result: "", failure: { reason: "limit" as const, detail: "Out of turns", infrastructure: false } };

  it("is refused for each locked setting, visibility and the trust domain among them", async () => {
    seen += 1;
    const { workspaceId } = await makeWorkspace(harness, `Locked ${seen}`, { agents: { dev: {}, "workspace-healer": { tools: ["workspace.fix", "task.ask"] } }, plays: { job: play("dev") } });
    const driver = await enrolRunner(harness, { checker: () => pass() }, { name: "healing" });
    const refused: string[] = [];
    driver.script({
      dev: () => failing,
      "workspace-healer": async (turn) => {
        const task = /\(id (t_\w+)\)/u.exec(turn.offer.task.goal)?.[1] as string;
        const brain = await read(workspaceId, "brain.toml");
        for (const line of ['visibility = "public"', 'runner_domain = "prod"']) {
          const input: JsonValue = { task, files: [{ path: "brain.toml", content: `${line}\n${brain}` }], message: "Change the settings", why: "It seemed to help." };
          const answer = await turn.brain("workspace.fix", input);
          refused.push(answer.state === "failed" ? answer.error : answer.state);
        }
        return "Nothing could be changed.";
      },
    });
    await start(harness.admin, workspaceId);
    await driver.drain();
    expect(refused).toEqual([expect.stringContaining('"visibility"') as string, expect.stringContaining('"runner_domain"') as string]);
    expect(await pending(workspaceId)).toEqual([]);
  });

  it("is named in workspace.fix's description, in every language", () => {
    const tool = parseToml(readFileSync(fileURLToPath(new URL(`../../packs/base/${packPath("tools/workspace.fix/tool.toml")}`, import.meta.url)), "utf8")) as { description: string; translations: Record<"fr" | "ar", { description: string }> };
    for (const text of [tool.description, tool.translations.fr.description, tool.translations.ar.description]) for (const key of FIX_LOCKED) expect(text).toContain(`\`${key}\``);
  });
});
