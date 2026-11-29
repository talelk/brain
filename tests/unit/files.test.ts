import { AgentFile, BrainFile, MemoryTranslation, conceptText, isStale, readConcept, restamped, PACK_SCHEMA, PackExtension, readPackManifest, writePackManifest, parseRef, parseWhen, PlayFile, renderTemplate, splitTitle, templateRefs, ToolFile } from "@brain/contracts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

const messages = (schema: z.ZodType, value: unknown): string[] => {
  const parsed = schema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
};

const brain = {
  name: "Kios RH", description: "Workforce cost platform", timezone: "Africa/Tunis", packs: ["base", "software-factory"],
  limits: { daily_spend_usd: 20, running_tasks: 4, confirm_plans: "person", paused: false },
  model: [{ name: "main", provider: "openai-compatible", url: "https://models.example/v1", model: "qwen3-coder", key: "secret:model-main", input_usd_per_mtok: 0.4, output_usd_per_mtok: 1.6 }],
  project: [{ name: "kios-newrh", repo: "https://github.com/keyrustunisie/kios-newrh.git", branch: "master", access: "write", credential: "secret:github", setup: "pnpm install --frozen-lockfile", network: ["registry.npmjs.org"] }],
  github: { credential: "secret:github", webhook_secret: "secret:github-webhook" },
  teams: { webhook: "secret:teams-webhook" },
  approvals: { "deploy.restart": { targets: ["kios-rh-new-1"], per_day: 3, until: "2027-01-31" } },
};
const agent = { description: "Checks a change.", engine: ["pi", "claude"], native: "all", tools: ["git.open-pr", "task.note"], model: "main", limits: { turns: 12, tokens: 100000, spend_usd: 0.5 } };
const tool = { description: "Restarts one container.", effect: "privileged", timeout_seconds: 90, needs: ["bash"], network: [], secrets: [], inputs: { container: { type: "string", description: "Container name", required: true } } };
const play = {
  title: "Fix an issue", description: "Investigate, change, review.", inputs: { issue: { type: "string", required: true } }, trigger: { schedule: "0 8 * * 1" },
  step: [
    { id: "investigate", agent: "analyst", goal: "Find the cause of: {{issue}}" },
    { id: "change", agent: "developer", after: ["investigate"], review_by: "reviewer", max_rounds: 3 },
    { id: "release", agent: "release-manager", after: ["change"], approve: true },
  ],
};

describe("file schemas accept what docs/model.md shows", () => {
  it("brain.toml", () => expect(messages(BrainFile, brain)).toEqual([]));
  it("brain.toml: the time zone is an IANA name, UTC when not given, and a model's prices are optional and not negative", () => {
    expect(BrainFile.parse({ name: "Kios RH" }).timezone).toBe("UTC");
    expect(messages(BrainFile, { ...brain, timezone: "Mars/Olympus" })).toEqual(["timezone: must be an IANA time zone name, such as Europe/Paris"]);
    expect(messages(BrainFile, { ...brain, model: [{ ...brain.model[0], input_usd_per_mtok: -1 }] })).toHaveLength(1);
    expect(BrainFile.parse({ ...brain, model: [{ name: "main", provider: "anthropic", url: "https://api.anthropic.com", model: "opus" }] }).model[0]).not.toHaveProperty("input_usd_per_mtok");
  });
  it("agent.toml", () => expect(messages(AgentFile, agent)).toEqual([]));
  it("a project and a tool reach nothing unless they name it; a trust domain is a slug", () => {
    const { network: _named, ...project } = brain.project[0] as (typeof brain.project)[number];
    expect([BrainFile.parse({ name: "W", project: [project] }).project[0]?.network, ToolFile.parse({ description: "x", effect: "read" }).network]).toEqual([[], []]);
    expect(messages(BrainFile, { ...brain, runner_domain: "prod" })).toEqual([]);
    expect(messages(BrainFile, { ...brain, runner_domain: "Prod EU" })).toHaveLength(1);
  });
  it("tool.toml, with a script, run by Brain, or a host command", () => {
    expect(messages(ToolFile, tool)).toEqual([]);
    expect(messages(ToolFile, { description: "Adds a note.", effect: "read", runs: "brain" })).toEqual([]);
    expect(messages(ToolFile, { description: "Shows disk use.", effect: "read", host_command: "disk-usage" })).toEqual([]);
  });
  it("a Play, with a schedule or a webhook trigger and every step field", () => {
    expect(messages(PlayFile, play)).toEqual([]);
    expect(messages(PlayFile, { ...play, trigger: { webhook: "github.issues.opened" } })).toEqual([]);
    expect(messages(PlayFile, { title: "Compete", step: [{ id: "draft", candidates: ["a", "b"], judge: "person", for_each: "steps.x.result.items", when: 'steps.x.result.ok == true', target_score: 0.8 }] })).toEqual([]);
  });
  it("a memory entry: an Open Knowledge Format concept, with unknown keys left alone", () => {
    expect(readConcept("---\ntype: Runbook\ntitle: Release checklist\ntags: release\nx-team: ops\n---\n\nTag, then deploy.\n")).toEqual({ facts: { type: "Runbook", trust: "unverified" }, title: "Release checklist", tags: ["release"], body: "Tag, then deploy." });
    expect(readConcept(conceptText({ type: "2027", title: "A: b # c" }, "Body."))).toMatchObject({ facts: { type: "2027" }, title: "A: b # c", body: "Body." });
  });
  it("a memory translation", () => {
    expect(MemoryTranslation.parse(splitTitle("# Liste\n\nÉtiqueter, puis déployer.\n"))).toEqual({ title: "Liste", body: "Étiqueter, puis déployer." });
  });
  it.each<[string, string, string]>([
    ["no verification", "", "unverified"],
    ["a machine's verification", 'verified: { by: "process:nightly", at: "2027-01-02T00:00:00Z" }\n', "machine-confirmed"],
    ["a person's verification", 'verified:\n  - { by: "process:nightly", at: "2027-01-02T00:00:00Z" }\n  - { by: "human:amira", at: 2027-01-03 }\n', "human-reviewed"],
    ["a verification older than the content", 'generated: { by: writer/1, at: "2027-01-05T00:00:00Z" }\nverified: { by: "human:amira", at: "2027-01-03T00:00:00Z" }\n', "unverified"],
    ["a verification without a time", 'verified: { by: "human:amira" }\n', "unverified"],
  ])("a concept's trust comes from %s", (_name, frontmatter, trust) => {
    expect(readConcept(`---\ntype: Rule\n${frontmatter}---\n`)).toMatchObject({ facts: { trust } });
  });
  it("a changed concept keeps no claim made of its old text, even from a copy read before the last change", () => {
    const entry = (frontmatter: string, body: string): string => `---\ntype: Rule\n${frontmatter}---\n\n${body}\n`;
    const old = 'generated: { by: writer/1, at: "2027-01-01T00:00:00Z" }\nverified:\n  - { by: "human:amira", at: "2027-01-02T00:00:00Z" }\n';
    const newer = old.replace("writer/1", "human:sami").replace("2027-01-01", "2027-01-03");
    const stamp = (before: string, after: string): string | undefined => restamped(before, after, "human:sami", "2027-01-04T00:00:00Z");
    expect(readConcept(stamp(entry(old, "One."), entry(old, "Two.")) ?? "")).toMatchObject({ facts: { trust: "unverified" }, body: "Two." });
    expect(readConcept(stamp(entry(newer, "Two."), entry(old, "Three.")) ?? "")).toMatchObject({ facts: { trust: "unverified" } });
    expect(readConcept(stamp(entry('verified: { by: "human:amira", at: "2027-01-02T00:00:00Z" }\n', "One."), entry('verified: { by: "human:amira", at: "2027-01-02T00:00:00Z" }\n', "Two.")) ?? "")).toMatchObject({ facts: { trust: "unverified" } });
    // Nothing to correct: the same text, a status change, a new record of who wrote and checked the new text, or no claim at all.
    expect([stamp(entry(old, "One."), entry(old, "One.")), stamp(entry(old, "One."), entry(`${old}status: deprecated\n`, "One.")), stamp(entry(old, "One."), entry(old.replaceAll("2027-01-0", "2027-02-0"), "Two.")), stamp(entry("", "One."), entry("", "Two."))]).toEqual([undefined, undefined, undefined, undefined]);
  });
  it("a concept is due for a new check from stale_after on, and always when that cannot be read", () => {
    const at = Date.parse("2027-01-01T00:00:00Z");
    expect([isStale({}, at), isStale({ staleAfter: "2027-01-01" }, at - 1), isStale({ staleAfter: "2027-01-01" }, at), isStale({ staleAfter: "soon" }, 0)]).toEqual([false, false, true, true]);
  });
  it("fills in what a file leaves out", () => {
    expect(BrainFile.parse({ name: "Small" })).toMatchObject({ packs: [], limits: { daily_spend_usd: 0, running_tasks: 0, confirm_plans: "person", paused: false }, model: [], project: [], approvals: {} });
    expect(AgentFile.parse({ description: "x", engine: ["pi"] })).toMatchObject({ native: "none", tools: [], limits: { spend_usd: 0 } });
    expect(BrainFile.parse({ name: "Open", limits: { running_tasks: 0 } }).limits.running_tasks).toBe(0);
    expect(AgentFile.parse({ description: "x", engine: ["pi"], limits: { turns: 0, tokens: 0 } }).limits).toMatchObject({ turns: 0, tokens: 0 });
    expect(PlayFile.parse({ title: "x", step: [{ id: "a", agent: "b" }] }).step[0]).toMatchObject({ after: [], max_rounds: 3, approve: false });
  });
});

describe("file schemas refuse", () => {
  it.each<[string, z.ZodType, unknown, RegExp]>([
    ["an unknown key in brain.toml", BrainFile, { ...brain, colour: "blue" }, /Unrecognized key/u],
    ["an unknown key in a nested table", BrainFile, { ...brain, limits: { daily_spend_usd: 1, weekly: 2 } }, /limits: Unrecognized key/u],
    ["a secret written in the file", BrainFile, { ...brain, model: [{ ...brain.model[0], key: "sk-live-123" }] }, /model\.0\.key: must be a reference written secret:<name>/u],
    ["a malformed secret reference", BrainFile, { ...brain, teams: { webhook: "secret:Teams Webhook" } }, /teams\.webhook/u],
    ["an unknown confirm_plans", BrainFile, { ...brain, limits: { confirm_plans: "never" } }, /limits\.confirm_plans/u],
    ["a negative spend cap", BrainFile, { ...brain, limits: { daily_spend_usd: -1 } }, /limits\.daily_spend_usd/u],
    ["a project access that is not read or write", BrainFile, { ...brain, project: [{ name: "p", repo: "r", access: "admin" }] }, /project\.0\.access/u],
    ["a standing approval without targets", BrainFile, { ...brain, approvals: { "deploy.restart": { targets: [], per_day: 3, until: "2027-01-31" } } }, /approvals\.deploy\.restart\.targets/u],
    ["a standing approval without an end date", BrainFile, { ...brain, approvals: { "deploy.restart": { targets: ["a"], per_day: 3 } } }, /until/u],
    ["a github table without a credential", BrainFile, { ...brain, github: { webhook_secret: "secret:x" } }, /github\.credential/u],
    ["an agent without an engine", AgentFile, { ...agent, engine: [] }, /engine/u],
    ["commands given the model without native all", AgentFile, { ...agent, native: "read", model_in_commands: true }, /model_in_commands: needs native/u],
    ["commands given the model without a spend limit", AgentFile, { ...agent, model_in_commands: true, limits: { spend_usd: 0 } }, /model_in_commands: needs a spend limit/u],
    ["commands given the model without a token limit", AgentFile, { ...agent, model_in_commands: true, limits: { spend_usd: 1, tokens: 0 } }, /model_in_commands: needs a token limit/u],
    ["an unknown native level", AgentFile, { ...agent, native: "write" }, /native/u],
    ["an unknown key in agent limits", AgentFile, { ...agent, limits: { turns: 1, minutes: 2 } }, /limits: Unrecognized key/u],
    ["a tool name that is not one", AgentFile, { ...agent, tools: ["Deploy Restart"] }, /tools\.0/u],
    ["an unknown effect", ToolFile, { ...tool, effect: "destroy" }, /effect/u],
    ["a tool with no effect", ToolFile, { description: "x" }, /effect/u],
    ["runs with anything but brain", ToolFile, { ...tool, runs: "runner" }, /runs/u],
    ["a tool both run by Brain and a host command", ToolFile, { ...tool, runs: "brain", host_command: "restart" }, /not both/u],
    ["a host command with effect write", ToolFile, { ...tool, effect: "write", host_command: "restart" }, /must have effect privileged/u],
    ["an input of an unknown type", ToolFile, { ...tool, inputs: { container: { type: "text" } } }, /inputs\.container\.type/u],
    ["items on an input that is not an array", ToolFile, { ...tool, inputs: { container: { type: "string", items: { type: "string" } } } }, /items is only for an input of type array/u],
    ["a Play without steps", PlayFile, { ...play, step: [] }, /step/u],
    ["a step field that does not exist", PlayFile, { ...play, step: [{ id: "a", agent: "b", retries: 3 }] }, /step\.0: Unrecognized key/u],
    ["a trigger with both schedule and webhook", PlayFile, { ...play, trigger: { schedule: "0 8 * * 1", webhook: "github.issues.opened" } }, /either schedule or webhook/u],
    ["an empty trigger", PlayFile, { ...play, trigger: {} }, /either schedule or webhook/u],
    ["a schedule that is not cron", PlayFile, { ...play, trigger: { schedule: "every monday" } }, /five-field cron/u],
    ["a webhook that is not a GitHub event", PlayFile, { ...play, trigger: { webhook: "gitlab.push" } }, /GitHub event/u],
    ["a single candidate", PlayFile, { ...play, step: [{ id: "a", agent: "b", candidates: 1 }] }, /candidates/u],
    ["max_rounds of zero", PlayFile, { ...play, step: [{ id: "a", agent: "b", max_rounds: 0 }] }, /max_rounds/u],
    ["an unknown key in Brain's part of a pack manifest", PackExtension, { require: ["base"] }, /Unrecognized key/u],
    ["a memory translation without a title line", MemoryTranslation, splitTitle("Tag, then deploy."), /title/u],
  ])("%s", (_name, schema, value, expected) => {
    expect(messages(schema, value).join("\n")).toMatch(expected);
  });
});

describe("step templates", () => {
  it("reads inputs, earlier results and the for_each item", () => {
    expect(parseRef("issue")).toEqual({ kind: "input", name: "issue", path: [] });
    expect(parseRef("delivery.pull_request.title")).toEqual({ kind: "input", name: "delivery", path: ["pull_request", "title"] });
    expect(parseRef("steps.plan.result")).toEqual({ kind: "step", step: "plan", path: [] });
    expect(parseRef("steps.plan.result.tasks")).toEqual({ kind: "step", step: "plan", path: ["tasks"] });
    expect(parseRef("item.title")).toEqual({ kind: "item", path: ["title"] });
    expect(parseRef("steps.plan.output")).toBeUndefined();
    expect(parseRef("not a ref")).toBeUndefined();
  });
  it("finds every placeholder of a goal and leaves single braces alone", () => {
    expect(templateRefs('Fix {{issue}} using {{ steps.find.result.cause }}; reply {"ok": true} {{}}').map((found) => found.ref?.kind)).toEqual(["input", "step", undefined]);
  });
  it("renders strings as they are, other values as JSON and missing values as nothing", () => {
    const values: Record<string, unknown> = { issue: "the login bug", count: 3, list: ["a"] };
    expect(renderTemplate("{{issue}} / {{count}} / {{list}} / {{missing}}.", (ref) => (ref.kind === "input" ? (values[ref.name] as never) : undefined))).toBe('the login bug / 3 / ["a"] / .');
  });
  it("reads when as one comparison with a string, a number or a boolean", () => {
    expect(parseWhen('steps.route.result.category == "billing"')).toEqual({ ref: { kind: "step", step: "route", path: ["category"] }, op: "==", value: "billing" });
    expect(parseWhen("steps.check.result.healthy != false")).toMatchObject({ op: "!=", value: false });
    expect(parseWhen("{{count}} == 3")).toEqual({ ref: { kind: "input", name: "count", path: [] }, op: "==", value: 3 });
    expect(parseWhen("steps.a.result.x > 3")).toBeUndefined();
    expect(parseWhen("steps.a.result.x == billing")).toBeUndefined();
    expect(parseWhen("steps.a.result.x")).toBeUndefined();
  });
});

describe("plugin.json, the manifest of a pack (docs/model.md, Packs)", () => {
  const ns = "io.github.talelk.brain";
  const manifest = (more: object = {}) => JSON.stringify({ $schema: PACK_SCHEMA, name: "support", ...more });

  it("is read: the format's fields, and Brain's own under its namespace", () => {
    expect(readPackManifest(manifest())).toEqual({ pack: { name: "support", description: "", version: 0, requires: [], translations: undefined }, problems: [], ignored: [] });
    expect(readPackManifest(manifest({ description: "Support.", version: "3.0.0", license: "MIT", extensions: { [ns]: { requires: ["base@2"] } } })).pack).toMatchObject({ description: "Support.", version: 3, requires: ["base@2"] });
    // Another publisher's version names no release of Brain.
    expect(readPackManifest(manifest({ version: "nightly" })).pack?.version).toBe(0);
  });

  it("ignores what it does not know, another client's entry whatever it holds, and says which fields those were", () => {
    expect(readPackManifest(manifest({ colour: "blue", extensions: { "com.example.other": { anything: 1 }, "org.example.odd": 7 } }))).toMatchObject({ pack: { name: "support" }, problems: [], ignored: ["colour"] });
    expect(readPackManifest(manifest({ extensions: "none" }))).toMatchObject({ pack: { requires: [] }, ignored: ["extensions"] });
  });

  it.each<[string, string, RegExp]>([
    ["text that is not JSON", "name = 'support'", /not a JSON object/u],
    ["no schema", JSON.stringify({ name: "support" }), /\$schema/u],
    ["a schema of another version", JSON.stringify({ $schema: PACK_SCHEMA.replace("1.0.0", "2.0.0"), name: "support" }), /\$schema/u],
    ["a name the format refuses", manifest({ name: "two--dashes" }), /name: a pack name/u],
    ["a field of the wrong type", manifest({ keywords: "support" }), /keywords/u],
    ["an unknown key in Brain's entry", manifest({ extensions: { [ns]: { require: ["base"] } } }), /extensions\.io\.github\.talelk\.brain: Unrecognized key/u],
  ])("is refused for %s", (_name, source, expected) => {
    const read = readPackManifest(source);
    expect(read.pack).toBeUndefined();
    expect(read.problems.join("\n")).toMatch(expected);
  });

  it("is written again the same way, keeping what others said in it", () => {
    const source = manifest({ colour: "blue", extensions: { "com.example.other": { a: 1 }, [ns]: { requires: ["base"] } } });
    const released = writePackManifest(source, { version: 2, requires: ["base@1"] });
    expect(JSON.parse(released)).toEqual({ $schema: PACK_SCHEMA, name: "support", version: "2.0.0", colour: "blue", extensions: { "com.example.other": { a: 1 }, [ns]: { requires: ["base@1"] } } });
    expect(Object.keys(JSON.parse(released) as object)).toEqual(["$schema", "name", "version", "extensions", "colour"]);
    expect(writePackManifest(released, { version: 0 })).toBe(writePackManifest(source, { requires: ["base@1"] }));
  });
});
