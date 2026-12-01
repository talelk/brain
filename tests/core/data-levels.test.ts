import type { BrainToolResponse, JobOffer, JsonValue } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, modelTokenOf, type Driver, type Turn } from "./driver";
import { createHarness, type Harness } from "./harness";
import { getTask, makeWorkspace, pass, testClock } from "./work";

/**
 * What a model may receive (docs/model.md): no attempt, no fallback of the gateway and no read of another workspace sends a model more
 * than the level it is cleared for.
 */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
/** What the model servers were asked, by address, and what each answers. */
const upstream: string[] = [];
let answer: (url: string) => Response = () => Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
let harness: Harness;
let driver: Driver;

interface ModelSpec { readonly name: string; readonly data?: string; readonly provider?: "openai-compatible" | "anthropic" }
const model = ({ name, data, provider = "openai-compatible" }: ModelSpec): string =>
  `[[model]]\nname = "${name}"\nprovider = "${provider}"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\n${data ? `data = "${data}"\n` : ""}`;
const job = (agent: string): string => `title = "Job"\n[[step]]\nid = "do"\nagent = "${agent}"\ngoal = "Do the work."\n`;

const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};
const start = async (workspaceId: string, play = "job"): Promise<string> => (await harness.admin.command("task.create", { workspaceId, play })).taskId;
const gateway = async (token: string, path = "chat/completions"): Promise<{ status: number; message: string }> => {
  const response = await harness.anonymous.fetch(`/model/v1/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [] }) });
  const body = (await response.json()) as { error?: { message?: string } };
  return { status: response.status, message: body.error?.message ?? "" };
};
const waits = async (workspaceId: string) => (await harness.admin.query("queue", { workspaceId })).waiting.map((item) => item.wait);
const health = (workspaceId: string) => harness.admin.query("health", { workspaceId });
const answerOf = <T = JsonValue>(response: BrainToolResponse): T => (response as unknown as { output: T }).output;
const write = async (workspaceId: string, path: string, content: string): Promise<void> => void (await harness.admin.command("file.write", { workspaceId, files: [{ path, content }] }));

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS, fetch: (input) => { const url = String(input); upstream.push(url); return Promise.resolve(answer(url)); } });
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done.", scribe: () => "Written." });
});
afterAll(() => harness.close());

describe("an attempt and the gateway", () => {
  const brain = `data = "confidential"\n${model({ name: "open" })}${model({ name: "trusted", data: "confidential" })}${model({ name: "vault", data: "restricted" })}${model({ name: "claude", provider: "anthropic" })}`;
  const files = { packs: ["base"], agents: { dev: {} }, plays: { job: job("dev") }, brain };

  it("offers only cleared models, falls back only to cleared ones and refuses an API with none, naming the level", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Ledger", files);
    // The agent names a model that may not be sent confidential data: the first cleared one stands in, of an API its engines speak.
    await write(workspaceId, "agents/dev/agent.toml", 'description = "Dev."\nengine = ["fixture"]\nmodel = "open"\n');
    const taskId = await start(workspaceId);
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["trusted"]);
    const token = await modelTokenOf(driver, offer);
    upstream.length = 0;
    // The cleared model refuses for quota: only the other cleared one is tried, never the open one.
    answer = (url) => (url.startsWith("https://trusted.") ? Response.json({ error: { message: "quota" } }, { status: 429 }) : Response.json({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    expect((await gateway(token)).status).toBe(200);
    expect(upstream).toEqual(["https://trusted.example/v1/chat/completions", "https://vault.example/v1/chat/completions"]);
    upstream.length = 0;
    answer = () => Response.json({ error: { message: "down" } }, { status: 503 });
    expect((await gateway(token)).status).toBe(503);
    expect(upstream.some((url) => url.includes("open"))).toBe(false);
    // The Anthropic model is cleared for internal data only: its API has none, and nothing is sent.
    upstream.length = 0;
    const refused = await gateway(token, "messages");
    expect(refused).toMatchObject({ status: 403, message: expect.stringContaining("may be sent confidential data") });
    expect(upstream).toEqual([]);
    answer = () => Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    await driver.complete(offer, { result: "Done." });
    await driver.drain();
    const task = await getTask(harness.admin, workspaceId, taskId);
    expect(task.data).toBe("confidential");
    expect(task.proof?.summary?.data).toBe("confidential");
    const warned = (await health(workspaceId)).readiness.find((item) => item.id === "model-withheld");
    expect(warned).toMatchObject({ level: "warning", params: { agents: ["dev"], level: "confidential" } });
  });

  it("holds work no model may be sent, says the level, and readiness blocks before any work starts", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Sealed", { ...files, brain: `data = "restricted"\n${model({ name: "open" })}` });
    await start(workspaceId);
    expect(await driver.claim()).toBeNull();
    expect(await waits(workspaceId)).toMatchObject([{ kind: "unready", problem: "data-class", name: "restricted" }]);
    expect((await health(workspaceId)).readiness).toContainEqual({ id: "data-class", level: "blocker", params: { level: "restricted" }, fix: { screen: "general", anchor: "models" } });
    // Home does not call it running: it waits, and says why as the queue does.
    const [card] = (await harness.admin.query("overview", { workspaceId })).goals;
    expect(card).toMatchObject({ state: "waiting", doing: { kind: "queued", wait: { kind: "unready", problem: "data-class", name: "restricted" } } });
    expect((await harness.admin.query("tasks.list", { workspaceId, rootsOnly: true })).tasks[0]).toMatchObject({ state: "running", idle: true });
    // A goal still to be planned is one link, which waits too.
    const { taskId: planned } = await harness.admin.command("task.create", { workspaceId, goal: "Summarise the year." });
    expect((await harness.admin.query("overview", { workspaceId })).goals.find((goal) => goal.taskId === planned)?.links).toEqual(["waiting"]);
    await harness.admin.command("task.stop", { workspaceId, taskId: planned });
    // A model cleared for it, and the queued work goes on, on its older files: the model must be cleared in those too.
    await write(workspaceId, "brain.toml", `name = "Sealed"\npacks = ["base"]\ndata = "restricted"\n${model({ name: "open", data: "restricted" })}`);
    expect(await driver.claim()).toBeNull();
    await start(workspaceId);
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["open"]);
    await driver.complete(offer, { result: "Done." });
    await driver.drain();
  });

  it("holds a tightening at once for work already queued and running, of a project's level or of a model's", async () => {
    const base = `name = "Later"\npacks = ["base"]\n${model({ name: "open" })}`;
    const { workspaceId } = await makeWorkspace(harness, "Later", { ...files, brain: model({ name: "open" }) });
    await start(workspaceId);
    const running = await claim();
    const token = await modelTokenOf(driver, running);
    await start(workspaceId);
    // A project raises what the whole workspace holds.
    await write(workspaceId, "brain.toml", `${base}[[project]]\nname = "core-code"\nrepo = "https://github.com/acme/core.git"\ndata = "confidential"\n`);
    expect((await gateway(token)).status).toBe(403);
    expect(await driver.claim()).toBeNull();
    expect(await waits(workspaceId)).toMatchObject([{ kind: "unready", problem: "data-class", name: "confidential" }]);
    // Lowered again, the same work goes on; a model lowered below it holds it once more.
    await write(workspaceId, "brain.toml", base);
    expect((await gateway(token)).status).toBe(200);
    await write(workspaceId, "brain.toml", `name = "Later"\npacks = ["base"]\n${model({ name: "open", data: "public" })}`);
    expect((await gateway(token)).status).toBe(403);
    expect(await driver.claim()).toBeNull();
    await write(workspaceId, "brain.toml", base);
    await driver.complete(running, { result: "Done." });
    await driver.drain();
  });

  it("grants no \"*\" to a goal with restricted data and says whose lists named it", async () => {
    const open = 'description = "Reads the web."\neffect = "read"\nnetwork = ["*", "docs.example"]\n';
    const project = '[[project]]\nname = "site"\nrepo = "https://github.com/acme/site.git"\nnetwork = ["*", "registry.npmjs.org"]\n';
    const { workspaceId } = await makeWorkspace(harness, "Closed", { packs: ["base"], agents: { dev: { tools: ["web.read"] } }, tools: { "web.read": open }, plays: { job: job("dev") }, brain: `data = "restricted"\n${model({ name: "vault", data: "restricted" })}${project}` });
    await start(workspaceId);
    const offer = await claim();
    expect(offer.projects.map((one) => one.network)).toEqual([["registry.npmjs.org"]]);
    expect(offer.tools.find((tool) => tool.name === "web.read")?.network).toEqual(["docs.example"]);
    expect(offer.withheldHosts).toEqual(["project site", "tool web.read"]);
    expect((await health(workspaceId)).readiness.find((item) => item.id === "restricted-network")).toMatchObject({ level: "warning", params: { names: expect.arrayContaining(["site", "web.read"]) } });
    await driver.complete(offer, { result: "Done." });
    await driver.drain();
    // Anything below restricted keeps what the files grant.
    await write(workspaceId, "brain.toml", `name = "Closed"\npacks = ["base"]\ndata = "confidential"\n${model({ name: "vault", data: "restricted" })}${project}`);
    await start(workspaceId);
    const wider = await claim();
    expect(wider.projects.map((one) => one.network)).toEqual([["*", "registry.npmjs.org"]]);
    expect(wider.withheldHosts).toBeUndefined();
    await driver.complete(wider, { result: "Done." });
    await driver.drain();
  });
});

describe("reading other workspaces", () => {
  it("shows a platform attempt nothing above its least cleared model, and what it reads its goal holds", async () => {
    await makeWorkspace(harness, "Open work", { packs: ["base"], agents: { scribe: {} }, plays: { job: job("scribe") }, brain: model({ name: "main" }) });
    const secret = await makeWorkspace(harness, "Secret work", { packs: ["base"], agents: { scribe: {} }, plays: { job: job("scribe") }, brain: `data = "confidential"\n${model({ name: "main", data: "confidential" })}` });
    const open = (await harness.admin.query("me", {})).workspaces.find((one) => one.slug === "open-work")!;
    for (const workspaceId of [open.id, secret.workspaceId]) for (let at = 0; at < 4; at += 1) await start(workspaceId);
    await driver.drain();
    const hidden = (await harness.admin.query("tasks.list", { workspaceId: secret.workspaceId, limit: 1 })).tasks[0]!;
    const hiddenStep = (await getTask(harness.admin, secret.workspaceId, hidden.id)).subtasks[0] ?? hidden;
    const hub = (cleared: string): string => `${model({ name: "strong", data: "confidential" })}${model({ name: "spare", ...(cleared === "" ? {} : { data: cleared }) })}`;
    const platform = await makeWorkspace(harness, "Hub", { platform: "admin", packs: ["base", "platform"], brain: hub("") });
    const seen: Record<string, unknown> = {};
    const read = async ({ brain }: Turn): Promise<string> => {
      seen["workspaces"] = answerOf(await brain("platform.workspaces", {}));
      seen["tasks"] = answerOf(await brain("platform.tasks", { limit: 50 }));
      seen["task"] = await brain("platform.task", { workspace: "secret-work", id: hiddenStep.id });
      seen["file"] = await brain("platform.file", { workspace: "secret-work", path: "brain.toml" });
      seen["repeats"] = answerOf(await brain("platform.repeats", { days: 30 }));
      return "Read.";
    };
    driver.script({ capitalizer: read });
    // The fallback is cleared for internal data only: the least of the two is what may be shown.
    await harness.admin.command("task.create", { workspaceId: platform.workspaceId, play: "capitalize" });
    await driver.drain();
    expect((seen["workspaces"] as { workspaces: Array<{ slug: string; data: string; readable: boolean; tasks: { done: number } }> }).workspaces.find((one) => one.slug === "secret-work"))
      .toMatchObject({ data: "confidential", readable: false, tasks: { done: 4 } });
    const listed = seen["tasks"] as { tasks: Array<{ workspace: string }>; withheld: Array<{ workspace: string; data: string; count: number }> };
    expect(listed.tasks.map((task) => task.workspace)).not.toContain("secret-work");
    expect(listed.withheld).toContainEqual({ workspace: "secret-work", data: "confidential", count: 4 });
    expect(seen["task"]).toMatchObject({ state: "failed", error: expect.stringContaining("it holds confidential data") });
    expect(seen["file"]).toMatchObject({ state: "failed", error: expect.stringContaining("it holds confidential data") });
    const repeats = seen["repeats"] as { candidates: Array<{ workspaces: Array<{ slug: string }> }>; withheld: Array<{ workspace: string }> };
    expect(repeats.candidates.flatMap((candidate) => candidate.workspaces.map((one) => one.slug))).toEqual(["open-work"]);
    expect(repeats.withheld).toContainEqual({ workspace: "secret-work", data: "confidential", count: 4 });
    // Nothing of what was left out reached the model: no id of its tasks in any list, no word of its files.
    expect(JSON.stringify([seen["tasks"], seen["repeats"], seen["workspaces"]])).not.toContain(hiddenStep.id);
    expect(JSON.stringify(seen["file"])).not.toContain("main.example");

    // Every model that may answer the attempt is cleared: it is shown. A second API's model, cleared for internal data, is the reviewer's.
    const both = `${model({ name: "strong", data: "confidential" })}${model({ name: "cheap", provider: "anthropic" })}`;
    await harness.admin.command("file.write", { workspaceId: platform.workspaceId, files: [
      { path: "brain.toml", content: `name = "Hub"\nplatform = "admin"\npacks = ["base", "platform"]\n${both}` },
      { path: "agents/capitalizer/agent.toml", content: 'description = "Looks."\nengine = ["fixture"]\nmodel = "strong"\ntools = ["platform.workspaces", "platform.tasks", "platform.task", "platform.file", "platform.repeats"]\n' },
      { path: "agents/checker/agent.toml", content: 'description = "Checks."\nengine = ["fixture"]\nmodel = "cheap"\n' },
      { path: "plays/look.toml", content: 'title = "Look"\n[[step]]\nid = "look"\nagent = "capitalizer"\nreview_by = "checker"\ngoal = "Look."\n' },
    ] });
    const goal = await harness.admin.command("task.create", { workspaceId: platform.workspaceId, play: "look" });
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["strong"]);
    await driver.finish(offer);
    expect(seen["task"]).toMatchObject({ state: "done" });
    expect((await getTask(harness.admin, platform.workspaceId, goal.taskId)).data).toBe("confidential");
    // What was read is in the record the reviewer is given: its own model may not be sent it, so another does the check.
    const check = await claim();
    expect([check.kind, check.agent.name]).toEqual(["check", "checker"]);
    expect(check.model.routes.map((route) => route.route)).toEqual(["strong"]);
    upstream.length = 0;
    expect((await gateway(await modelTokenOf(driver, check), "messages")).status).toBe(403);
    expect(upstream).toEqual([]);
    await driver.finish(check);
    await driver.drain();
  });
});

describe("a model of the admin workspace", () => {
  it("is sent only what it says itself it may receive", async () => {
    const bare = await makeWorkspace(harness, "Borrower", { noModel: true, packs: ["base"], agents: { dev: {} }, plays: { job: job("dev") }, brain: 'data = "confidential"\n' });
    const hub = (await harness.admin.query("me", {})).workspaces.find((one) => one.slug === "hub")!;
    await write(hub.id, "brain.toml", `name = "Hub"\nplatform = "admin"\npacks = ["base", "platform"]\n${model({ name: "strong" })}${model({ name: "cheap", provider: "anthropic" })}`);
    await start(bare.workspaceId);
    expect(await driver.claim()).toBeNull();
    expect(await waits(bare.workspaceId)).toMatchObject([{ kind: "unready", problem: "data-class", name: "confidential" }]);
    await write(hub.id, "brain.toml", `name = "Hub"\nplatform = "admin"\npacks = ["base", "platform"]\n${model({ name: "strong", data: "confidential" })}${model({ name: "cheap", provider: "anthropic" })}`);
    const offer = await claim();
    expect(offer.model.routes.map((route) => route.route)).toEqual(["strong"]);
    await driver.complete(offer, { result: "Done." });
    await driver.drain();
  });
});
