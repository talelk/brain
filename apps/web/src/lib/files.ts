import { LIMIT_DEFAULTS, ROUTING_DEFAULTS, RETENTION_DEFAULTS } from "@brain/contracts/limits";
import type { DataLevel, AgentFile, PlatformKind, PlayFile, SnapshotManifest, StepSpec, ToolFile, WorkspaceBrief } from "@brain/contracts";
import { BUNDLED_ENGINES } from "@brain/contracts/engines";
import { compact, toToml, type TomlTable, type TomlValue } from "./toml";

/**
 * The workspace's files as the forms write them. A form starts from the active snapshot (every file already parsed, defaults filled in),
 * changes some fields and writes the whole file back; what equals a default is left out so the file stays short.
 */

export type Model = SnapshotManifest["models"][number];
export type Project = SnapshotManifest["projects"][number];
type Approvals = SnapshotManifest["approvals"];
/** What `brain.toml` holds; `timezone` is optional and newer than the manifest type. */
export interface Brain {
  name: string;
  description: string;
  timezone?: string;
  visibility?: "private" | "public";
  /** A platform workspace: kept as it is read, set only by a platform administrator. */
  platform?: PlatformKind;
  /** The trust domain its work runs in: kept as it is read, set only by a platform administrator. */
  runner_domain?: string | undefined;
  /** What the workspace holds; left out for `internal`. */
  data?: DataLevel | undefined;
  packs: readonly string[];
  limits: SnapshotManifest["limits"];
  healing: SnapshotManifest["healing"];
  learning: SnapshotManifest["learning"];
  cleanup: SnapshotManifest["cleanup"];
  retention: SnapshotManifest["retention"];
  models: readonly Model[];
  projects: readonly Project[];
  github: SnapshotManifest["github"];
  /** The remote the workspace folder is pushed to. */
  git: SnapshotManifest["git"];
  teams: SnapshotManifest["teams"];
  webhook?: SnapshotManifest["webhook"];
  /** People may talk to it from their linked chat; left out when they may not. */
  telegram?: SnapshotManifest["telegram"];
  approvals: Approvals;
}

export function brainOf(snapshot: WorkspaceBrief["snapshot"]): Brain {
  const { name, description, packs, limits, healing, cleanup, models, projects, github, git, teams, webhook, telegram, approvals } = snapshot;
  // A snapshot made before `[learning]` existed has none.
  const learning = (snapshot as Partial<SnapshotManifest>).learning ?? { mode: "auto" as const, per_day: LIMIT_DEFAULTS.learning_per_day, auto_accept: false };
  // A snapshot made before `[retention]` existed has none.
  const retention = (snapshot as Partial<SnapshotManifest>).retention ?? { ...RETENTION_DEFAULTS };
  const pins = snapshot.pins ?? {};
  return { name, description, timezone: snapshot.timezone, visibility: snapshot.visibility, ...(snapshot.platform ? { platform: snapshot.platform } : {}), ...(snapshot.runner_domain ? { runner_domain: snapshot.runner_domain } : {}), ...(snapshot.data ? { data: snapshot.data } : {}), packs: packs.map((pack) => (pins[pack] ? `${pack}@${pins[pack]}` : pack)), limits, healing, learning, cleanup, retention, models, projects, github, git, teams, ...(webhook ? { webhook } : {}), ...(telegram ? { telegram } : {}), approvals };
}

const differs = <T>(value: T, standard: T): T | undefined => (value === standard ? undefined : value);
export function brainToml(brain: Brain): string {
  const file = compact({
    name: brain.name,
    description: brain.description,
    timezone: brain.timezone,
    visibility: brain.visibility === "public" ? "public" : undefined,
    platform: brain.platform,
    runner_domain: brain.runner_domain,
    data: differs<string>(brain.data ?? "internal", "internal"),
    packs: brain.packs,
    telegram: brain.telegram,
    // A value that is the default is not written: the file says only what was chosen.
    limits: {
      daily_spend_usd: differs(brain.limits.daily_spend_usd, LIMIT_DEFAULTS.daily_spend_usd), running_tasks: differs(brain.limits.running_tasks, LIMIT_DEFAULTS.running_tasks), confirm_plans: differs(brain.limits.confirm_plans, "person"), paused: differs(brain.limits.paused, false), checkpoint: brain.limits.checkpoint, checkpoint_timeout: differs(brain.limits.checkpoint_timeout, "24h"),
      // A snapshot made before the goal limits existed has none of them: `differs` writes nothing for what is absent.
      goal_spend_usd: differs(brain.limits.goal_spend_usd, LIMIT_DEFAULTS.goal_spend_usd), goal_tokens: differs(brain.limits.goal_tokens, LIMIT_DEFAULTS.goal_tokens), goal_active_time: differs<string>(brain.limits.goal_active_time, LIMIT_DEFAULTS.goal_active_time), goal_elapsed_time: differs<string>(brain.limits.goal_elapsed_time, LIMIT_DEFAULTS.goal_elapsed_time),
      max_subtasks: differs(brain.limits.max_subtasks, LIMIT_DEFAULTS.max_subtasks), max_depth: differs(brain.limits.max_depth, LIMIT_DEFAULTS.max_depth),
      stagnation_tokens: differs(brain.limits.stagnation_tokens, LIMIT_DEFAULTS.stagnation_tokens), goal_storage_mb: differs(brain.limits.goal_storage_mb, LIMIT_DEFAULTS.goal_storage_mb), archive_after_days: differs(brain.limits.archive_after_days, LIMIT_DEFAULTS.archive_after_days),
    },
    healing: { mode: differs(brain.healing.mode, "auto"), per_day: differs(brain.healing.per_day, LIMIT_DEFAULTS.healing_per_day) },
    learning: { mode: differs(brain.learning.mode, "auto"), per_day: differs(brain.learning.per_day, LIMIT_DEFAULTS.learning_per_day), auto_accept: brain.learning.auto_accept || undefined },
    cleanup: { superseded_after_hours: differs(brain.cleanup.superseded_after_hours, 24) },
    retention: { bytes_days: differs(brain.retention.bytes_days, RETENTION_DEFAULTS.bytes_days), proof_days: differs(brain.retention.proof_days, RETENTION_DEFAULTS.proof_days) },
    model: brain.models.map((model) => ({ ...model, data: differs<string>(model.data ?? "internal", "internal") })),
    github: brain.github ? { ...brain.github } : undefined,
    git: brain.git ? { ...brain.git } : undefined,
    teams: brain.teams ? { webhook: brain.teams.webhook, digest: differs(brain.teams.digest, true) } : undefined,
    webhook: brain.webhook ? { ...brain.webhook } : undefined,
    approvals: Object.fromEntries(Object.entries(brain.approvals).map(([tool, rule]) => [tool, { ...rule }])),
  });
  // An empty network is the default, no network, so `compact` leaves it out; a grant (`["*"]` included) is written.
  const project = brain.projects.map((entry) => compact({ ...entry, branch: differs(entry.branch, "main"), access: differs(entry.access, "write"), verify: entry.verify?.map((line) => line.trim()).filter((line) => line !== "") }));
  return toToml({ ...file, ...(project.length > 0 ? { project } : {}) });
}

export function agentToml(agent: AgentFile): string {
  const { description, engine, native, tools, skills, model, routing, model_in_commands, tool_discovery, started_by, resources, limits, translations } = agent;
  const standard = engine.join() === BUNDLED_ENGINES.join();
  return toToml(compact({ description, engine: standard ? undefined : engine, native: differs(native, "none"), tools, skills, model, routing: routing ? { models: [...routing.models], min_acceptance: differs<number>(routing.min_acceptance, ROUTING_DEFAULTS.min_acceptance), min_samples: differs<number>(routing.min_samples, ROUTING_DEFAULTS.min_samples) } : undefined, model_in_commands: model_in_commands || undefined, tool_discovery: differs(tool_discovery ?? "auto", "auto"), started_by, resources: resources ? { ...resources } : undefined, limits: { turns: differs(limits.turns, LIMIT_DEFAULTS.turns), tokens: differs(limits.tokens, LIMIT_DEFAULTS.tokens), spend_usd: differs(limits.spend_usd, LIMIT_DEFAULTS.spend_usd) }, translations: translations as TomlTable | undefined }));
}

const inputsTable = (inputs: ToolFile["inputs"]): TomlTable => Object.fromEntries(Object.entries(inputs).map(([name, spec]) => [name, { type: spec.type, description: spec.description || undefined, required: spec.required, enum: spec.enum, items: spec.items ? { ...spec.items } : undefined }]));

/** The translations of a file, written back as they are; a translated input the form removed or renamed is dropped with it. */
function keepInputs(translations: ToolFile["translations"] | PlayFile["translations"], inputs: ToolFile["inputs"]): TomlTable | undefined {
  if (!translations) return undefined;
  const out: Record<string, TomlTable> = {};
  for (const [lang, entry] of Object.entries(translations)) {
    const { inputs: translated, ...rest } = entry as { inputs?: Record<string, TomlTable> } & TomlTable;
    out[lang] = { ...rest, ...(translated ? { inputs: Object.fromEntries(Object.entries(translated).filter(([name]) => name in inputs)) } : {}) };
  }
  return out;
}

export function toolToml(tool: ToolFile): string {
  const { description, effect, timeout_seconds, needs, network, secrets, runs, host_command, mcp, idempotent, check, compensate, cache, inputs, outputs, translations } = tool;
  // `inputs` is filled after `compact`, which would drop a `required = false` it must keep.
  return toToml({ ...compact({ description, runs, host_command, effect, idempotent: idempotent || undefined, check, compensate, cache, timeout_seconds: differs(timeout_seconds, 60), needs, secrets, mcp: mcp ? { ...mcp } : undefined, network }), inputs: inputsTable(inputs), ...(outputs ? { outputs: inputsTable(outputs) } : {}), ...compact({ translations: keepInputs(translations, inputs) }) });
}

function stepTable(step: StepSpec): TomlTable {
  const { id, agent, goal, after, for_each, review_by, max_rounds, target_score, sample, candidates, judge, when, requires, approve, outputs, verify } = step;
  // `outputs` and `verify` are added after `compact`, which would drop a table or an empty value they must keep.
  return { ...compact({ id, agent, goal, after, for_each, when, requires, review_by, max_rounds: differs(max_rounds, LIMIT_DEFAULTS.max_rounds), target_score, sample, candidates: candidates as TomlValue, judge, approve: approve || undefined }), ...(verify && verify.length > 0 ? { verify: verify.map((entry) => ({ ...entry }) as TomlTable) } : {}), ...(outputs ? { outputs: inputsTable(outputs) } : {}) };
}

export function playToml(play: PlayFile): string {
  const { title, description, checkpoint, budget, outcome, inputs, trigger, step, translations } = play;
  return toToml({ ...compact({ title, description, checkpoint }), ...(budget ? compact({ budget: { ...budget } }) : {}), ...(outcome ? compact({ outcome: { ...outcome } }) : {}), inputs: inputsTable(inputs), ...compact({ trigger: trigger ? { ...trigger } : undefined }), step: step.map(stepTable), ...compact({ translations: keepInputs(translations, inputs) }) });
}

/** Where each kind of thing lives in the workspace folder. */
export const paths = {
  brain: "brain.toml",
  agent: (name: string): string => `agents/${name}/agent.toml`,
  prompt: (name: string): string => `agents/${name}/prompt.md`,
  tool: (name: string): string => `tools/${name}/tool.toml`,
  script: (name: string): string => `tools/${name}/run.sh`,
  play: (name: string): string => `plays/${name}.toml`,
  memory: (name: string): string => `memory/${name}.md`,
  memoryIn: (name: string, lang: "fr" | "ar"): string => `memory/${name}.${lang}.md`,
};
