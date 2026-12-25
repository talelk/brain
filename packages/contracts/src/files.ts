import { z } from "zod";
import { isCron } from "./cron";
import { EFFECTS } from "./effects";
import { DATA_LEVELS, type DataLevel } from "./data";
import { CASE_KINDS, type CaseFacts } from "./evaluation";
import { BUNDLED_ENGINES, MODEL_PROVIDERS } from "./engines";
import { PROFILES } from "./resources";
import { DURATION, durationMs, LIMIT_DEFAULTS, MAX_CACHE_MS, RETENTION_DEFAULTS, ROUTING_DEFAULTS, TOOL_DISCOVERY } from "./limits";
import { MAX_CRITERIA, MAX_OUTCOME_LINES, OUTCOME_LINE_CHARS } from "./outcome";
import type { Digest, JsonValue } from "./protocol";
import { isToolName, SLUG } from "./slug";
import type { ConceptFacts } from "./okf";

/** The files of a workspace folder and of a pack (docs/model.md): zod schemas, parsed types, and the step template syntax. Unknown keys are errors. */

const slug = (what: string) => z.string().regex(SLUG, `${what} must be lower-case letters, digits and dashes, starting with a letter`);
export const packRef = z.string().refine((ref) => { const [name = "", pin, ...more] = ref.split("@"); return SLUG.test(name) && more.length === 0 && (pin === undefined || /^[1-9][0-9]{0,5}$/u.test(pin)); }, "a pack is its name, or its name and a release such as base@2");
const toolName = z.string().refine(isToolName, "a tool name must be lower-case words joined by dots, such as deploy.restart");

/** A skill's name as the Agent Skills format has it: lower-case letters, digits and dashes, none at an end, never two together. */
export const isSkillName = (name: string): boolean => name.length <= 64 && /^[a-z0-9-]+$/u.test(name) && !name.startsWith("-") && !name.endsWith("-") && !name.includes("--");

/** A secret is named in a file, never written in one. */
const SECRET_REF = /^secret:[a-z][a-z0-9-]{0,62}$/u;
const secretRef = z.string().regex(SECRET_REF, "must be a reference written secret:<name>; the secret itself is set in the app");
export const secretName = (ref: string): string => ref.slice("secret:".length);
/** A host of a `network` list: a name, optionally with a port, or `"*"` for any public host. */
export const networkHost = z.string().refine((value) => {
  const [name = "", port, ...more] = value.split(":");
  return /^[A-Za-z0-9*.-]{1,253}$/u.test(name) && more.length === 0 && (port === undefined || /^\d{1,5}$/u.test(port));
}, "must be a host name, optionally with a port");
/** True for a time zone name the runtime knows (IANA, such as `Africa/Tunis`). */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
/** A git remote the Governor pushes to: an http or https address, with no user or password written in it. */
export const isRemoteAddress = (value: string): boolean => {
  try { const url = new URL(value); return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" && url.host !== ""; } catch { return false; }
};
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "must be a date written YYYY-MM-DD");

export const NATIVE_LEVELS = ["none", "read", "all"] as const;
/** The tools the Governor runs itself (`runs = "brain"`). */
export const BRAIN_TOOLS = ["task.create", "task.note", "task.ask", "task.wait", "memory.search", "memory.propose", "git.open-pr", "message.send", "workspace.fix", "workspace.stats", "goal.list", "goal.get", "goal.propose", "goal.show", "history.describe", "history.search", "history.read", "platform.workspaces", "platform.tasks", "platform.task", "platform.file", "platform.repeats", "platform.tool-drift"] as const;
/** The pack only the platform workspace may list, and the prefix of the Brain-run tools it holds. */
export const PLATFORM_PACK = "platform";
/** `admin`: the one workspace that keeps, edits and releases the packs and also reads the others. `read`: reads the others and nothing more. */
export const PLATFORM_KINDS = ["admin", "read"] as const;
export type PlatformKind = (typeof PLATFORM_KINDS)[number];

// --- translations: what a person reads, in the page's language; agents read the English ---

export const LANGUAGES = ["fr", "ar"] as const;
export type Language = (typeof LANGUAGES)[number];
export const isLanguage = (value: string): value is Language => (LANGUAGES as readonly string[]).includes(value);
const INPUT_NAME = /^[a-z][a-z0-9_]{0,62}$/u;
/** `[translations.fr]` and `[translations.ar]`: the human-facing keys of the file, and nothing else. Optional in every language. */
export const translations = <S extends z.ZodRawShape>(shape: S) => z.strictObject({ fr: z.strictObject(shape).optional(), ar: z.strictObject(shape).optional() }).optional();
const translatedInputs = z.record(z.string().regex(INPUT_NAME), z.strictObject({ description: z.string() })).optional();
/** A translation of an input names an input the file has. */
function translatedInputsExist(file: { inputs: Record<string, unknown>; translations?: Partial<Record<Language, { inputs?: Record<string, unknown> | undefined } | undefined>> | undefined }, ctx: z.RefinementCtx): void {
  for (const lang of LANGUAGES) for (const name of Object.keys(file.translations?.[lang]?.inputs ?? {})) {
    if (!(name in file.inputs)) ctx.addIssue({ code: "custom", path: ["translations", lang, "inputs", name], message: `translates the input ${name}, which the file does not have` });
  }
}

// --- inputs of a tool or a Play ---

const INPUT_TYPES = ["string", "number", "integer", "boolean", "array", "object"] as const;
const inputEnum = z.array(z.union([z.string(), z.number(), z.boolean()])).min(1);
export const InputSpec = z.strictObject({
  type: z.enum(INPUT_TYPES),
  description: z.string().default(""),
  required: z.boolean().default(false),
  enum: inputEnum.optional(),
  items: z.strictObject({ type: z.enum(INPUT_TYPES), enum: inputEnum.optional() }).optional(),
}).refine((spec) => spec.items === undefined || spec.type === "array", { path: ["items"], message: "items is only for an input of type array" });
export type InputSpec = z.infer<typeof InputSpec>;
const inputs = z.record(z.string().regex(INPUT_NAME, "an input name must be lower-case letters, digits and underscores"), InputSpec).default({});
/** What a tool's result or a step's answer holds, written like inputs. */
const outputFields = z.record(z.string().regex(/^[a-z][A-Za-z0-9_]{0,62}$/u, "an output name starts with a lower-case letter and holds letters, digits and underscores"), InputSpec).optional();
export type JsonSchema = { readonly [key: string]: JsonValue };

/**
 * The JSON Schema of `[inputs.<name>]` tables (a call's input, which holds nothing else) or of `[outputs.<name>]` ones (a result, which
 * may hold more than is declared).
 */
export function fieldSchema(fields: Readonly<Record<string, InputSpec>>, kind: "inputs" | "outputs"): JsonSchema {
  const properties: Record<string, JsonValue> = {};
  const names = Object.keys(fields).sort();
  for (const name of names) {
    const spec = fields[name] as InputSpec;
    properties[name] = {
      type: spec.type,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.enum ? { enum: spec.enum } : {}),
      ...(spec.items ? { items: { type: spec.items.type, ...(spec.items.enum ? { enum: spec.items.enum } : {}) } } : {}),
    };
  }
  return { type: "object", properties, required: names.filter((name) => fields[name]?.required), ...(kind === "inputs" ? { additionalProperties: false } : {}) };
}

// --- what done means ---

const outcomeLines = (max: number) => z.array(z.string().trim().min(1).max(OUTCOME_LINE_CHARS)).max(max).default([]);
const outcomeShape = { acceptance: outcomeLines(MAX_CRITERIA), constraints: outcomeLines(MAX_OUTCOME_LINES), deliverables: outcomeLines(MAX_OUTCOME_LINES) };
/** An outcome as a person, a Play or the planner writes it: plain lines (outcome.ts). */
export const OutcomeInput = z.strictObject(outcomeShape);
export type OutcomeInput = z.infer<typeof OutcomeInput>;
/** The planner's answer is read leniently: a key Brain does not know is left out. */
export const PlannedOutcome = z.object(outcomeShape);

// --- verification: of a Play step, and of a project ---

/** A command Brain runs to prove work. It is run as written: nothing is filled into it. */
const command = z.string().trim().min(1).max(2000);
/**
 * One of a step's `verify` entries (docs/model.md, "Verification"): a file the work keeps in `/out`, a command run on the work's state, or a
 * `read` tool with its input and, optionally, what its result must say.
 */
export const VerifySpec = z.strictObject({
  file: z.string().trim().min(1).max(300).optional(),
  command: command.optional(),
  project: slug("a project name").optional(),
  tool: toolName.optional(),
  with: z.record(z.string(), z.json()).optional(),
  expect: z.string().min(1).max(500).optional(),
}).superRefine((entry, ctx) => {
  const add = (path: string, message: string): void => ctx.addIssue({ code: "custom", path: [path], message });
  if ([entry.file, entry.command, entry.tool].filter((value) => value !== undefined).length !== 1) ctx.addIssue({ code: "custom", message: "a verify entry has one of file, command or tool" });
  if (entry.project !== undefined && entry.command === undefined) add("project", "project is where a command runs");
  if (entry.command?.includes("{{")) add("command", "a command is run as it is written: nothing is filled into it");
  if (entry.tool === undefined && entry.with !== undefined) add("with", "with is the input of a tool");
  if (entry.tool === undefined && entry.expect !== undefined) add("expect", "expect is read from the result of a tool");
  if (entry.expect !== undefined && !parseExpect(entry.expect)) add("expect", 'expect must be one comparison of the result, such as result.ok == true');
});
export type VerifySpec = z.infer<typeof VerifySpec>;

// --- brain.toml ---

/** `"6h"`: hours, or `"5 rounds"`: work attempts (docs/model.md, "Checkpoints"). */
export const CHECKPOINT = /^([1-9]\d{0,3})(h| rounds)$/u;
const checkpoint = z.string().regex(CHECKPOINT, 'must be hours such as "6h" or work attempts such as "5 rounds"');

const duration = z.string().regex(DURATION, 'must be minutes, hours or days such as "90m", "4h" or "7d", or "0" for no limit');
const goalLimits = { goal_spend_usd: z.number().min(0), goal_tokens: z.int().min(0), goal_active_time: duration, goal_elapsed_time: duration };

export const BrainFile = z.strictObject({
  name: z.string().min(1).max(100),
  description: z.string().max(2000).default(""),
  /** The IANA time zone schedules are read in. */
  timezone: z.string().refine(isTimeZone, "must be an IANA time zone name, such as Europe/Paris").default("UTC"),
  /** `private`: only members see the workspace. `public`: every signed-in person of this Brain reads it, as a viewer. */
  visibility: z.enum(["private", "public"]).default("private"),
  /** A platform workspace (docs/model.md, "The platform workspace"): `admin` is the one that keeps the packs, `read` only reads the others. Only a platform administrator may set it. */
  platform: z.enum(PLATFORM_KINDS).optional(),
  /** The trust domain its work runs in (docs/model.md, "Trust domains"): only a runner enrolled for it takes it. Only a platform administrator may set it. */
  runner_domain: slug("a trust domain").optional(),
  /** How sensitive what the workspace holds is (docs/model.md, "What a model may receive"); `internal` when left out. */
  data: z.enum(DATA_LEVELS).optional(),
  /** `<name>` is the shipped pack, `<name>@<n>` release `n` of it (docs/model.md, "The platform workspace"). */
  packs: z.array(packRef).default([]),
  limits: z.strictObject({
    daily_spend_usd: z.number().min(0).default(LIMIT_DEFAULTS.daily_spend_usd),
    running_tasks: z.int().min(0).max(64).default(LIMIT_DEFAULTS.running_tasks),
    confirm_plans: z.enum(["person", "auto"]).default("person"),
    /** True: nothing of this workspace starts; what runs goes on. */
    paused: z.boolean().default(false),
    /** A goal with no Play pauses for a person this often; an unanswered checkpoint stops it after `checkpoint_timeout` (docs/model.md, "Checkpoints"). */
    checkpoint: checkpoint.optional(),
    checkpoint_timeout: z.string().regex(/^([1-9]\d{0,3})h$/u, 'must be hours such as "24h"').default("24h"),
    /** What a whole goal may use, its planning, retries, sub-tasks, checks and healing together (docs/model.md, "The limits of a goal"). 0 is no limit. */
    goal_spend_usd: goalLimits.goal_spend_usd.default(LIMIT_DEFAULTS.goal_spend_usd),
    goal_tokens: goalLimits.goal_tokens.default(LIMIT_DEFAULTS.goal_tokens),
    goal_active_time: goalLimits.goal_active_time.default(LIMIT_DEFAULTS.goal_active_time),
    goal_elapsed_time: goalLimits.goal_elapsed_time.default(LIMIT_DEFAULTS.goal_elapsed_time),
    /** The sub-tasks a goal may have in all, and how deep they go under it. 0 is no limit. */
    max_subtasks: z.int().min(0).max(1000).default(LIMIT_DEFAULTS.max_subtasks),
    max_depth: z.int().min(0).max(20).default(LIMIT_DEFAULTS.max_depth),
    /** Tokens a goal may use without new evidence before a person is asked (docs/model.md, "Progress"). 0 never asks. */
    stagnation_tokens: z.int().min(0).default(LIMIT_DEFAULTS.stagnation_tokens),
    /** What the files of one goal may take, in MB (docs/model.md, "The limits of a goal"). 0 is no limit. */
    goal_storage_mb: z.int().min(0).max(10_000_000).default(LIMIT_DEFAULTS.goal_storage_mb),
    /** An unfinished goal with nothing happening for this many days is archived: stopped, to be retried. 0 never. */
    archive_after_days: z.int().min(0).max(36_500).default(LIMIT_DEFAULTS.archive_after_days),
  }).prefault({}),
  /** How long what is large of an ended goal is kept, then how long its proof is (docs/model.md, "How long Brain keeps what is large"). 0 keeps for good. */
  retention: z.strictObject({ bytes_days: z.int().min(0).max(36_500).default(RETENTION_DEFAULTS.bytes_days), proof_days: z.int().min(0).max(36_500).default(RETENTION_DEFAULTS.proof_days) }).prefault({}),
  /** What happens when a task has failed all its attempts: a heal task analyses it. `per_day` is the heal tasks of a UTC day; 0 is no cap. */
  healing: z.strictObject({ mode: z.enum(["auto", "off"]).default("auto"), per_day: z.int().min(0).default(LIMIT_DEFAULTS.healing_per_day) }).prefault({}),
  /**
   * What happens when a goal succeeds at the first try after much work: Brain's distiller writes down how, as a skill an admin approves.
   * `per_day` is the learning goals of a UTC day; 0 is no cap.
   */
  learning: z.strictObject({
    mode: z.enum(["auto", "off"]).default("auto"), per_day: z.int().min(0).default(LIMIT_DEFAULTS.learning_per_day),
    /** Brain accepts a safe learning or heal change that did no worse on its trial (docs/model.md, "What Brain accepts by itself"). */
    auto_accept: z.boolean().default(false),
  }).prefault({}),
  /** A goal waiting for a person is closed when a newer identical one has a result and it has waited this many hours; 0 is never. */
  cleanup: z.strictObject({ superseded_after_hours: z.int().min(0).default(24) }).prefault({}),
  model: z.array(z.strictObject({
    name: slug("a model name"),
    provider: z.enum(MODEL_PROVIDERS),
    url: z.string().regex(/^https?:\/\/\S+$/u, "must be an http or https address"),
    model: z.string().min(1),
    key: secretRef.optional(),
    /** What a million tokens cost, in dollars: the gateway prices a call with them when the model server reports no cost. */
    input_usd_per_mtok: z.number().min(0).optional(),
    output_usd_per_mtok: z.number().min(0).optional(),
    /** The model's context window in tokens (default 200000): an engine that keeps a long conversation compacts it before this is reached. */
    context_tokens: z.int().min(8192).optional(),
    /** The model accepts images (docs/model.md, "Images and scanned pages"): attached pictures reach it as pictures. `false` when left out; nothing is promised for a model that does not say it. */
    images: z.boolean().optional(),
    /** The share of the window at which the conversation is compacted (default 0.7): the rest is room for the next tool result and reply. */
    compact_at: z.number().min(0.3).max(0.95).optional(),
    /** The most sensitive content the model may be sent (docs/model.md, "What a model may receive"); `internal` when left out. */
    data: z.enum(DATA_LEVELS).optional(),
  })).default([]),
  project: z.array(z.strictObject({
    name: slug("a project name"),
    repo: z.string().min(1).refine((value) => !value.startsWith("-"), "a repository address does not start with a dash"),
    branch: z.string().min(1).default("main"),
    access: z.enum(["read", "write"]).default("write"),
    credential: secretRef.optional(),
    setup: z.string().min(1).optional(),
    /** Hosts the project's sandbox may reach. Left out or `[]`, no network; `["*"]` is any public host. */
    network: z.array(networkHost).default([]),
    /** Commands that prove a change of this project, run in it after any work that changed it (docs/model.md, "Verification"). */
    verify: z.array(command).max(10).optional(),
    /** How sensitive its code is: it raises what the whole workspace holds (docs/model.md, "What a model may receive"). */
    data: z.enum(DATA_LEVELS).optional(),
  })).default([]),
  github: z.strictObject({ credential: secretRef, webhook_secret: secretRef.optional() }).optional(),
  /** A git remote that receives the workspace folder after every commit (docs/model.md, "A workspace folder"). `credential` defaults to the GitHub one. */
  git: z.strictObject({ remote: z.string().refine(isRemoteAddress, "must be an http or https address without a password in it"), credential: secretRef.optional() }).optional(),
  /** `digest`: the daily digest card (docs/model.md, "The daily digest"); true when left out. */
  teams: z.strictObject({ webhook: secretRef, digest: z.boolean().default(true) }).optional(),
  /** Another system told what Teams is told, as signed CloudEvents (docs/model.md, "Systems that follow work"). */
  webhook: z.strictObject({ url: z.string().refine(isRemoteAddress, "must be an http or https address without a password in it"), secret: secretRef }).optional(),
  /** People may talk to the workspace from their linked chat (docs/model.md, "Talking to Brain from a chat"). */
  telegram: z.boolean().default(false),
  approvals: z.record(toolName, z.strictObject({ targets: z.array(z.string().min(1)).min(1), per_day: z.int().min(1), until: day })).default({}),
});
export type BrainFile = z.infer<typeof BrainFile>;

/**
 * What a fix of a failed task never changes of the workspace (docs/model.md, "When a task fails"): who may do what, where its files, projects
 * and models are, where its work runs, and what a goal may use (a Play's `[budget]` too). The names are those of the manifest, a dot naming a
 * key of it; an admin changes them in Settings. `workspace.fix`'s description names each. Nor does a fix change what proves a Play's work
 * (its `[outcome]` and its steps' `verify`).
 */
export const FIX_LOCKED = [
  "approvals", "github", "git", "teams", "webhook", "telegram", "platform", "models", "projects", "visibility", "runner_domain",
  "limits.goal_spend_usd", "limits.goal_tokens", "limits.goal_active_time", "limits.goal_elapsed_time", "limits.max_subtasks", "limits.max_depth",
  "retention", "limits.stagnation_tokens", "limits.goal_storage_mb", "limits.archive_after_days", "learning", "data",
] as const satisfies ReadonlyArray<keyof SnapshotManifest | `limits.${keyof BrainFile["limits"] & string}`>;

// --- agents/<name>/agent.toml ---


export const AgentFile = z.strictObject({
  description: z.string().min(1),
  engine: z.array(slug("an engine name")).min(1).default([...BUNDLED_ENGINES]),
  native: z.enum(NATIVE_LEVELS).default("none"),
  tools: z.array(toolName).default([]),
  /** Skills it is given, by folder name: procedures it reads, with whatever scripts they carry, inside its sandbox. */
  skills: z.array(z.string().refine(isSkillName, "a skill name is lower-case letters, digits and single dashes, at most 64")).optional(),
  model: slug("a model name").optional(),
  /**
   * Chooses the model by what has worked (docs/model.md, "Choosing a model by results"): `models` cheapest first, the last the trusted one; a
   * cheaper one is used once `min_samples` of its results were judged and `min_acceptance` of them accepted at the first check.
   */
  routing: z.strictObject({
    models: z.array(slug("a model name")).min(2).max(8).refine((names) => new Set(names).size === names.length, "names each model once"),
    min_acceptance: z.number().min(0).max(1).default(ROUTING_DEFAULTS.min_acceptance),
    min_samples: z.int().min(1).max(1000).default(ROUTING_DEFAULTS.min_samples),
  }).optional(),
  /** `auto`: an agent with many tools is shown the ones its task asks for and finds the others (docs/model.md, "An agent"); `all`: every one. */
  tool_discovery: z.enum(TOOL_DISCOVERY).default("auto"),
  /** Who may hand it work (docs/model.md, "An agent"): agents, `play:<name>`, `person`, `heal`, `learn` or `revert`. Left out: anyone. */
  started_by: z.array(z.string().regex(/^(?:play:)?[a-z][a-z0-9-]{0,62}$/u, "a starter is an agent's name, play:<name>, person, heal, learn or revert")).min(1).max(50).optional(),
  /** The commands the agent runs may call the model through the gateway, with the attempt's token (docs/model.md, "An agent"). */
  model_in_commands: z.boolean().default(false),
  /**
   * What its sandbox is given and what its runner holds for it (docs/model.md, "Where work runs"): a profile, or memory and CPU of its
   * own. Left out, the profile follows `native`: `light` for none, `standard` for read, `build` (the runner's most) for all.
   */
  resources: z.strictObject({ profile: z.enum(PROFILES).optional(), memory_mb: z.int().min(128).max(262_144).optional(), cpus: z.number().min(0.1).max(64).optional() })
    .refine((asked) => asked.profile === undefined || (asked.memory_mb === undefined && asked.cpus === undefined), "name a profile, or memory_mb and cpus of its own, not both").optional(),
  limits: z.strictObject({
    turns: z.int().min(0).default(LIMIT_DEFAULTS.turns),
    tokens: z.int().min(0).default(LIMIT_DEFAULTS.tokens),
    spend_usd: z.number().min(0).default(LIMIT_DEFAULTS.spend_usd),
  }).prefault({}),
  translations: translations({ description: z.string().min(1).optional() }),
}).superRefine((agent, ctx) => {
  if (agent.model !== undefined && agent.routing !== undefined) ctx.addIssue({ code: "custom", path: ["routing"], message: "name `model` or [routing], not both: [routing] chooses the model" });
  if (!agent.model_in_commands) return;
  if (agent.native !== "all") ctx.addIssue({ code: "custom", path: ["model_in_commands"], message: 'needs native = "all": an agent that runs no command has nothing to call the model with' });
  if (agent.limits.spend_usd === 0) ctx.addIssue({ code: "custom", path: ["model_in_commands"], message: "needs a spend limit: set [limits] spend_usd, which also caps what the commands spend" });
  if (agent.limits.tokens === 0) ctx.addIssue({ code: "custom", path: ["model_in_commands"], message: "needs a token limit: set [limits] tokens, the only cap when the model has no price" });
});
export type AgentFile = z.infer<typeof AgentFile>;

// --- tools/<name>/tool.toml ---

export const ToolFile = z.strictObject({
  description: z.string().min(1),
  effect: z.enum(EFFECTS),
  timeout_seconds: z.int().min(1).max(3600).default(60),
  needs: z.array(slug("a runner capability")).default([]),
  /** Hosts the tool may reach. Left out or `[]`, no network; `["*"]` is any public host. */
  network: z.array(networkHost).default([]),
  secrets: z.array(slug("a secret name")).default([]),
  runs: z.literal("brain").optional(),
  host_command: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u, "must be the name of a command declared on the runner host").optional(),
  /** A tool of an external MCP server: its URL and the tool's name there. Its schemas are the files beside, `input.schema.json` and `output.schema.json`. */
  mcp: z.strictObject({ url: z.string().refine(isRemoteAddress, "must be an http or https address without a password in it"), tool: z.string().min(1).max(128) }).optional(),
  /** Making the same call again with the same operation id does nothing more: Brain may repeat a call whose outcome is unknown. */
  idempotent: z.boolean().optional(),
  /** A `read` tool with the same inputs that answers whether a call happened: `{"done": true | false | null, "result"?}`. */
  check: z.string().min(1).max(100).optional(),
  /** The tool that undoes a call, shown to the person who decides about one; Brain never runs it. */
  compensate: z.string().min(1).max(100).optional(),
  /** How long an answer of this `read` tool is reused for the same input (`15m`, `6h`, `1d`, at most `7d`): it then runs with no working copy. */
  cache: z.string().refine((text) => DURATION.test(text) && durationMs(text) > 0 && durationMs(text) <= MAX_CACHE_MS, "must be minutes, hours or days such as 15m, 6h or 1d, at most 7d").optional(),
  inputs,
  /** What the result holds: it is checked, and told to whoever reads the tool's schema. */
  outputs: outputFields,
  translations: translations({ description: z.string().min(1).optional(), inputs: translatedInputs }),
}).superRefine((tool, ctx) => {
  translatedInputsExist(tool, ctx);
  if (tool.cache !== undefined) {
    if (tool.effect !== "read") ctx.addIssue({ code: "custom", path: ["cache"], message: "only the answer of a read tool is reused" });
    if (tool.runs !== undefined || tool.host_command !== undefined) ctx.addIssue({ code: "custom", path: ["cache"], message: "only a tool that runs in a sandbox of its own, with no working copy, has answers to reuse: not one Brain runs, nor a host command" });
  }
  if (tool.runs === "brain") for (const key of ["idempotent", "check", "compensate"] as const) if (tool[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: "Brain settles the calls of the tools it runs itself" });
  if (tool.idempotent === true && tool.host_command !== undefined) ctx.addIssue({ code: "custom", path: ["idempotent"], message: "a privileged host command runs once for its call, so it cannot be made again: name a check tool instead" });
  if (tool.runs !== undefined && tool.host_command !== undefined) ctx.addIssue({ code: "custom", path: ["host_command"], message: "a tool is run by Brain or by a host command, not both" });
  if (tool.host_command !== undefined && tool.outputs !== undefined) ctx.addIssue({ code: "custom", path: ["outputs"], message: "a host command answers with text, so it declares no outputs" });
  if (tool.mcp !== undefined) {
    const add = (path: string, message: string): void => ctx.addIssue({ code: "custom", path: [path], message });
    if (tool.runs !== undefined || tool.host_command !== undefined) add("mcp", "a tool is one of: a script, run by Brain, a host command, or a tool of an MCP server");
    if (Object.keys(tool.inputs).length > 0 || tool.outputs !== undefined) add("mcp", "the server's schemas describe an MCP tool: write input.schema.json (and output.schema.json) beside it, no [inputs] or [outputs]");
    if (tool.secrets.length > 1) add("secrets", "an MCP tool has at most one secret, sent to its server as a bearer token");
    const server = (() => { try { return new URL(tool.mcp.url).host.toLowerCase(); } catch { return undefined; } })();
    if (server !== undefined && (tool.network.length !== 1 || tool.network[0] !== server)) add("network", `an MCP tool reaches its server and nothing else: network = ["${server}"]`);
  }
  if (tool.host_command !== undefined && tool.effect === "write") ctx.addIssue({ code: "custom", path: ["effect"], message: "a host command that changes anything must have effect privileged" });
});
export type ToolFile = z.infer<typeof ToolFile>;

// --- plays/<name>.toml ---

const cron = z.string().refine((text) => text.trim().split(/\s+/u).length === 5 && isCron(text), "must be a five-field cron expression of numbers, lists, ranges and steps that names a time, such as 0 8 * * 1");
export const StepSpec = z.strictObject({
  id: slug("a step id"),
  agent: slug("an agent name").optional(),
  goal: z.string().min(1).optional(),
  after: z.array(slug("a step id")).default([]),
  for_each: z.string().min(1).optional(),
  review_by: slug("an agent name").optional(),
  max_rounds: z.int().min(1).max(10).default(LIMIT_DEFAULTS.max_rounds),
  target_score: z.number().min(0).max(1).optional(),
  candidates: z.union([z.int().min(2).max(8), z.array(slug("an agent name")).min(2).max(8)]).optional(),
  judge: slug("a judge").optional(),
  when: z.string().min(1).optional(),
  /** Memory entry names the step needs (`*` matches any run of characters): when one has no entry, the step is skipped. */
  requires: z.array(z.string().regex(/^[a-z0-9*][a-z0-9*._-]*$/u, "must be a memory entry name, with * for any run of characters")).default([]),
  approve: z.boolean().default(false),
  /** The percentage of this step's results a reviewer judges, chosen by the task's id; 100 when left out (docs/model.md, "Sampling"). */
  sample: z.int().min(0).max(100).optional(),
  /** What the step's result holds: the agent is asked for that JSON object, its answer is checked, and later steps may read these fields only. */
  outputs: outputFields,
  /** What Brain proves of the work with code before anyone judges it: files kept, commands run, tools read. */
  verify: z.array(VerifySpec).max(10).optional(),
});
export type StepSpec = z.infer<typeof StepSpec>;
export const PlayFile = z.strictObject({
  title: z.string().min(1).max(200),
  checkpoint: checkpoint.optional(),
  /** What a goal started from this Play may use. Where `brain.toml` limits the same, the stricter of the two holds. */
  budget: z.strictObject(goalLimits).partial().optional(),
  /** What must be true when a goal started from this Play is done (docs/model.md, "What done means"). `{{input}}` is filled in. */
  outcome: OutcomeInput.optional(),
  description: z.string().default(""),
  inputs,
  trigger: z.strictObject({
    schedule: cron.optional(),
    webhook: z.string().refine((value) => {
      const [source, ...event] = value.split(".");
      return source === "github" && (event.length === 1 || event.length === 2) && event.every((part) => /^[a-z_]+$/u.test(part));
    }, "must name a GitHub event, such as github.issues.opened").optional(),
    /** A paused schedule stays in the file and never fires. */
    paused: z.boolean().optional(),
  }).refine((trigger) => (trigger.schedule === undefined) !== (trigger.webhook === undefined), "a trigger has either schedule or webhook")
    .refine((trigger) => trigger.paused === undefined || trigger.schedule !== undefined, { path: ["paused"], message: "only a schedule can be paused" }).optional(),
  step: z.array(StepSpec).min(1),
  translations: translations({ title: z.string().min(1).max(200).optional(), description: z.string().optional(), inputs: translatedInputs }),
}).superRefine(translatedInputsExist);
export type PlayFile = z.infer<typeof PlayFile>;

// --- memory/<name>.md: an Open Knowledge Format concept (okf.ts) ---

export const MemoryTranslation = z.strictObject({ title: z.string().min(1).max(200), body: z.string() });
export type MemoryTranslation = z.infer<typeof MemoryTranslation>;
/** The title line (`# Title`) of a translation or of a document, and what follows it; a file with no title line has an empty title. */
export function splitTitle(text: string): { title: string; body: string } {
  const [first = "", ...rest] = text.replace(/^﻿/u, "").trimStart().split("\n");
  return first.startsWith("# ") ? { title: first.slice(2).trim(), body: rest.join("\n").trim() } : { title: "", body: text.trim() };
}

/** `memory/<name>.<lang>.md`: the entry written for people who read that language. Agents never see it. Returns the entry's name and language. */
export function parseMemoryTranslationName(file: string): { name: string; lang: Language } | undefined {
  const found = /^([a-z][a-z0-9-]{0,62})\.(fr|ar)\.md$/u.exec(file);
  return found ? { name: found[1] as string, lang: found[2] as Language } : undefined;
}

// --- an evaluation case: the `toml` block of a memory entry of `type: Evaluation` (evaluation.ts) ---

/** A tool's input or answer as the JSON text it was, since TOML cannot say `null`. */
const jsonText = z.string().max(100_000).refine((text) => { try { JSON.parse(text); return true; } catch { return false; } }, "must be a JSON value written as text");
/** The commit each named project is worked on at, instead of its branch head: of a case's replay, or of a goal (docs/model.md, "Evaluation cases"). */
export const CommitPins = z.record(slug("a project name"), z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u, "a full commit id of 40 or 64 hexadecimal digits"));
export const EvaluationFile = z.strictObject({
  description: z.string().trim().min(1).max(2000),
  kind: z.enum(CASE_KINDS),
  /** What is replayed: a Play with `inputs`, or `goal` for one `agent`, or `goal` alone for the planner. */
  play: slug("a Play name").optional(),
  agent: slug("an agent name").optional(),
  goal: z.string().trim().min(1).max(20_000).optional(),
  /** The step of a Play an agent case was drawn from: its replay is reviewed, scored and asked for outputs as that step says. */
  step: z.strictObject({ play: slug("a Play name"), id: z.string().min(1).max(100) }).optional(),
  inputs: z.record(z.string(), z.json()).default({}),
  /** How often it is replayed: a model does not answer the same way twice. */
  repeat: z.int().min(1).max(5).default(1),
  /** The commit each named project is worked on at, so a replay does not move with the branch (docs/model.md, "Evaluation cases"). */
  commits: CommitPins.default({}),
  recorded: z.array(z.strictObject({ tool: toolName, input: jsonText.default("{}"), output: jsonText, outcome: z.enum(["succeeded", "failed", "rejected"]).default("succeeded") })).max(200).default([]),
  /** What must hold of a replay: what done means (judged as a goal's), what is proved by code, and what it may use. 0 is no limit. */
  expect: z.strictObject({ ...outcomeShape, verify: z.array(VerifySpec).max(10).default([]), max_tokens: z.int().min(0).default(0), max_usd: z.number().min(0).default(0) }).prefault({}),
  /** The task it was drawn from. */
  source: z.strictObject({ task: z.string().max(100), snapshot: z.string().max(100) }).optional(),
}).superRefine((file, ctx) => {
  const add = (path: string, message: string): void => ctx.addIssue({ code: "custom", path: [path], message });
  if (file.play !== undefined && file.agent !== undefined) add("agent", "a case replays a Play or one agent, not both");
  if (file.play === undefined && file.goal === undefined) add("goal", "a case with no Play says the goal to replay");
  if (file.play !== undefined && file.goal !== undefined) add("goal", "a Play says its own goal: give its inputs");
  if (file.play === undefined && Object.keys(file.inputs).length > 0) add("inputs", "inputs are those of a Play");
  if (file.step !== undefined && file.agent === undefined) add("step", "a step is replayed by one agent: say it");
});
export type EvaluationFile = z.infer<typeof EvaluationFile>;

// --- documents: any other file of the workspace folder ---

/** The most a file of a workspace may be, and the most one write may carry, in bytes. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_WRITE_BYTES = 20 * 1024 * 1024;
/** Documents `memory.search` finds: text under `docs/`, at most this long. */
export const MAX_INDEXED_BYTES = 1024 * 1024;
const INDEXED = /^docs\/.+\.(?:md|markdown|txt|rst|csv|json|ya?ml)$/iu;
export const isIndexedDocument = (path: string): boolean => INDEXED.test(path);
/** Why a path cannot be a file of a workspace folder, or undefined when it can. Hidden names are refused, except the `.gitkeep` that keeps an empty folder. */
export function pathProblem(path: string): string | undefined {
  if (path.length > 300) return "a path is at most 300 characters";
  if (/[\\\u0000-\u001f\u007f]/u.test(path)) return "a path has no backslash or control character";
  const parts = path.split("/");
  if (parts.length > 12) return "a path is at most 12 folders deep";
  for (const [index, part] of parts.entries()) {
    if (part === "") return "a path has no empty part: no leading, trailing or double slash";
    if (part === "." || part === "..") return "a path cannot contain . or ..";
    if (part.startsWith(".") && !(part === ".gitkeep" && index === parts.length - 1)) return "a name cannot start with a dot, except .gitkeep";
    if (part.length > 120) return "a name is at most 120 characters";
  }
  return undefined;
}

// --- step templates: {{input}}, {{steps.<id>.result[.field]}}, {{item[.field]}} ---

export type Ref =
  | { readonly kind: "input"; readonly name: string; readonly path: readonly string[] }
  | { readonly kind: "step"; readonly step: string; readonly path: readonly string[] }
  | { readonly kind: "item"; readonly path: readonly string[] };

/** Reads one reference, without braces. Undefined when it is not one. */
export function parseRef(text: string): Ref | undefined {
  const parts = text.trim().split(".");
  const [head, second, third] = parts;
  if (head === undefined || !parts.every((part) => /^[A-Za-z0-9_-]+$/u.test(part))) return undefined;
  if (head === "item") return { kind: "item", path: parts.slice(1) };
  if (head === "steps") return second !== undefined && third === "result" ? { kind: "step", step: second, path: parts.slice(3) } : undefined;
  return { kind: "input", name: head, path: parts.slice(1) };
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/gu;
/** Every `{{...}}` of a text, with the reference it holds (undefined when it holds none). */
export function templateRefs(text: string): Array<{ raw: string; ref: Ref | undefined }> {
  return [...text.matchAll(PLACEHOLDER)].map((match) => ({ raw: match[0], ref: parseRef(match[1] ?? "") }));
}
/** Replaces every `{{...}}` with its value: a string as it is, anything else as JSON, and nothing for a value that does not exist. */
export function renderTemplate(text: string, resolve: (ref: Ref) => JsonValue | undefined): string {
  return text.replace(PLACEHOLDER, (_raw, inner: string) => {
    const ref = parseRef(inner);
    const value = ref ? resolve(ref) : undefined;
    return value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  });
}

export interface When { readonly ref: Ref; readonly op: "==" | "!="; readonly value: string | number | boolean }
/** Reads a step's `when`: one reference (braces optional), `==` or `!=`, and a quoted string, a number or a boolean. */
export function parseWhen(text: string): When | undefined {
  const at = text.search(/[=!]=/u);
  if (at < 0) return undefined;
  const left = text.slice(0, at).trim();
  const right = text.slice(at + 2).trim();
  const ref = parseRef(left.startsWith("{{") && left.endsWith("}}") ? left.slice(2, -2) : left);
  const quoted = /^"([^"]*)"$|^'([^']*)'$/u.exec(right);
  const value = quoted ? (quoted[1] ?? quoted[2] ?? "") : right === "true" ? true : right === "false" ? false : right !== "" && Number.isFinite(Number(right)) ? Number(right) : undefined;
  return ref && value !== undefined ? { ref, op: text.slice(at, at + 2) as When["op"], value } : undefined;
}

/** Reads a verify entry's `expect`: one comparison of `result` or of a field of it. */
export function parseExpect(text: string): When | undefined {
  const when = parseWhen(text);
  return when?.ref.kind === "input" && when.ref.name === "result" ? when : undefined;
}
/** Whether a tool's result says what `expect` asks. A field the result does not have makes `==` false and `!=` true. */
export function expectHolds(expect: string, result: JsonValue): boolean {
  const when = parseExpect(expect);
  if (!when || when.ref.kind !== "input") return false;
  let at: JsonValue | undefined = result;
  for (const key of when.ref.path) at = at !== null && typeof at === "object" ? (Array.isArray(at) ? at[Number(key)] : (at as { readonly [name: string]: JsonValue })[key]) : undefined;
  const equal = at !== undefined && at === when.value;
  return when.op === "==" ? equal : !equal;
}

// --- the snapshot: one manifest of everything a workspace folder and its packs hold ---

export interface FileRef { readonly path: string; readonly digest: Digest; readonly bytes: number }
/** One pack of a snapshot's closure: the release it was read at (0: as this Brain ships it) and the digest over its files' paths and digests. */
export interface PackPin { readonly pin: number; readonly digest: Digest }
/** Where a file came from: `workspace`, or the name of the pack that supplied it. */
export interface Sourced { readonly source: string }
export interface SnapshotManifest {
  readonly name: string;
  readonly description: string;
  readonly timezone: string;
  readonly visibility: "private" | "public";
  /** Present only for a platform workspace. */
  readonly platform?: PlatformKind;
  /** Left out when the workspace names no trust domain: any runner enrolled without one may take its work. */
  readonly runner_domain?: string;
  /** What the workspace says it holds; left out when it says nothing or `internal`, the default. */
  readonly data?: Exclude<DataLevel, "internal">;
  /** Every pack in use, required packs first. */
  readonly packs: readonly string[];
  /** The release each pinned pack is used at; left out when none is pinned. */
  readonly pins?: Readonly<Record<string, number>>;
  /** Exactly what each pack in use holds: its release (0, the shipped baseline) and a digest of its files. */
  readonly closure: Readonly<Record<string, PackPin>>;
  readonly limits: BrainFile["limits"];
  readonly healing: BrainFile["healing"];
  readonly learning: BrainFile["learning"];
  readonly cleanup: BrainFile["cleanup"];
  readonly retention: BrainFile["retention"];
  readonly models: BrainFile["model"];
  readonly projects: BrainFile["project"];
  readonly github: BrainFile["github"] | null;
  /** The remote the folder is pushed to; left out when there is none. */
  readonly git?: NonNullable<BrainFile["git"]>;
  readonly teams: BrainFile["teams"] | null;
  /** Left out when there is none. */
  readonly webhook?: NonNullable<BrainFile["webhook"]>;
  /** Left out when it takes no part. */
  readonly telegram?: true;
  readonly approvals: BrainFile["approvals"];
  /** `overridden`: a pack's agent whose prompt the workspace replaced, so its work is no longer the pack's alone. */
  readonly agents: Readonly<Record<string, AgentFile & Sourced & { readonly overridden?: true; readonly prompt: { readonly digest: Digest; readonly bytes: number } }>>;
  /** `files` are the files beside `tool.toml` (`run.sh`, `test.sh`, ...); `input_schema` is the JSON Schema a call's input must satisfy, `output_schema` (with `[outputs]`) its result. */
  readonly tools: Readonly<Record<string, ToolFile & Sourced & { readonly input_schema: JsonSchema; readonly output_schema?: JsonSchema; readonly files: readonly FileRef[] }>>;
  readonly plays: Readonly<Record<string, PlayFile & Sourced>>;
  /** `titles` are the titles of the entry's translations (`memory/<name>.fr.md`), which only people read. */
  /** `evaluation`: what an entry of `type: Evaluation` replays; no agent is ever shown such an entry. */
  readonly memory: ReadonlyArray<Sourced & { readonly name: string; readonly title: string; readonly titles: Readonly<Partial<Record<Language, string>>>; readonly concept?: ConceptFacts; readonly evaluation?: CaseFacts; readonly digest: Digest; readonly bytes: number }>;
  /** The skills of the folder and its packs, by name; left out when there is none. */
  readonly skills?: Readonly<Record<string, Sourced & { readonly description: string; readonly files: readonly FileRef[] }>>;
  /** The definition files as they are written (`brain.toml`, every `agent.toml`, `tool.toml` and Play), which an agent that reads files is given. */
  readonly definitions: ReadonlyArray<{ readonly path: string; readonly digest: Digest; readonly bytes: number }>;
  /** The text documents of the workspace under `docs/` that agents can search. */
  /** A document that is an Open Knowledge Format concept has its facts. */
  readonly documents: ReadonlyArray<{ readonly path: string; readonly title: string; readonly concept?: ConceptFacts; readonly digest: Digest; readonly bytes: number }>;
}
/** One thing wrong with a workspace folder: the file and what to fix. */
export interface Problem { readonly path: string; readonly message: string }
