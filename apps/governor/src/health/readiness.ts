import { ATTACHED_WARN_BYTES, ATTACHED_DIR } from "@brain/contracts/documents";
import { secretName, speaks, type DataLevel, type FolderPush, type Health, type ModelRoute, type Problem, type ReadinessFix, type ReadinessItem, type Runner, type SnapshotManifest } from "@brain/contracts";
import { hostCapability } from "@brain/contracts/launcher";
import { agentLacks, placeable, serves } from "../attempts/placement";
import { credentialOf } from "../attempts/states";
import { GOAL_CHECKER } from "../tasks/outcome";

/**
 * The readiness of a workspace (docs/model.md, "Readiness"): before any work starts, what would stop it (blockers) and what will bite later
 * (warnings), each with the place that puts it right. A pure function of what Health reads anyway, worked out on request.
 */
export interface ReadinessInput {
  readonly manifest: SnapshotManifest;
  /** The models the workspace calls, its own or the admin workspace's, as their probes answered. */
  readonly models: Health["models"];
  /** The models whose key their holder has not set, each with the name of that secret. */
  readonly modelKeysUnset: ReadonlyMap<string, string>;
  /** The routes an agent may call, of the models that may be sent what the workspace holds. */
  readonly routes: (agent: SnapshotManifest["agents"][string]) => readonly ModelRoute[];
  /** What the workspace holds, and the names of its models that may be sent it. */
  readonly level: DataLevel;
  readonly cleared: ReadonlySet<string>;
  readonly hasSecret: (name: string) => boolean;
  readonly runners: readonly Runner[];
  /** Whether the caller administers the workspace: only then is a secret named. */
  readonly admin: boolean;
  readonly now: number;
  readonly triggers: ReadonlyArray<{ readonly play: string; readonly nextRunAtMs: number | null }>;
  readonly backupAt: number | null;
  readonly auditProblem: string | null;
  /** The problems of a folder that is not valid, while the workspace goes on with the files of an earlier commit. */
  readonly invalid: readonly Problem[] | undefined;
  /** The packs with a newer release than the workspace uses. */
  readonly updates: number;
  readonly push: FolderPush | null | undefined;
  readonly unpriced: boolean;
  /** What the documents attached to goals weigh in the workspace's folder (docs/model.md, "Documents on a goal"). */
  readonly attachedBytes: number;
  /** Whether this Brain has the git store a pull request needs. */
  readonly store: boolean;
}

const DAY_MS = 86_400_000;
/** A standing approval that ends this soon is said. */
const ENDING_DAYS = 7;
/** A backup older than this is said. */
const BACKUP_MS = 2 * DAY_MS;
/** A scheduled time this long past that started nothing is overdue. */
const OVERDUE_MS = 10 * 60_000;
const PLANNER = "planner";

type Level = ReadinessItem["level"];

export function readiness(input: ReadinessInput): ReadinessItem[] {
  const { manifest, models, now, admin } = input;
  const items: ReadinessItem[] = [];
  const add = (level: Level, id: ReadinessItem["id"], params: ReadinessItem["params"], fix: ReadinessFix | null): void => void items.push({ id, level, params, fix });
  const named = (secret: string): Record<string, string> => (admin ? { secret } : {});
  /** A secret already said as what stops work is not said again as unset. */
  const said = new Set<string>();

  if (input.invalid) {
    const first = input.invalid[0];
    add("blocker", "invalid-folder", { count: input.invalid.length, path: first?.path ?? "", problem: first?.message ?? "" }, { screen: "files", ...(first ? { anchor: first.path } : {}) });
  }

  // The models: the workspace's own are changed in its settings, inherited ones in the admin workspace's, which only its admins are told.
  const inherited = models[0]?.inherited;
  const modelFix = (screen: "general" | "people"): ReadinessFix | null => {
    if (!inherited) return { screen, ...(screen === "general" ? { anchor: "models" } : {}) };
    return inherited.workspace === "" ? null : { screen, workspace: inherited.workspace, ...(screen === "general" ? { anchor: "models" } : {}) };
  };
  const keyless = input.modelKeysUnset;
  // Only a model that may be sent what the workspace holds does its work.
  const usable = models.filter((model) => input.cleared.has(model.name));
  if (models.length === 0) add("blocker", "no-model", {}, { screen: "general", anchor: "models" });
  else if (usable.length === 0) add("blocker", "data-class", { level: input.level }, modelFix("general"));
  else if (usable.every((model) => keyless.has(model.name))) add("blocker", "model-key", { count: usable.length, ...(admin ? { secrets: [...new Set(usable.map((model) => keyless.get(model.name) as string))].sort() } : {}) }, modelFix("people"));
  else {
    const answering = usable.filter((model) => !keyless.has(model.name) && model.reachable);
    const silent = usable.filter((model) => !keyless.has(model.name) && !model.reachable && !model.pending);
    const none = answering.length === 0 && !usable.some((model) => !keyless.has(model.name) && model.pending);
    for (const model of silent) add(none ? "blocker" : "warning", none ? "model-unreachable" : "model-silent", { name: model.name, model: model.model, detail: model.detail, ...(model.inherited ? { inherited: model.inherited.workspace } : {}) }, modelFix("general"));
    if (answering[0]) add("ok", "model", { name: answering[0].name, model: answering[0].model }, null);
    for (const [name, secret] of keyless) add("warning", "secret", { use: "model", name, ...named(secret) }, modelFix("people"));
    // An agent that names a model which may not be sent this data is given another: say so, so that nobody thinks the named one runs.
    const barred = (name: string): boolean => models.some((model) => model.name === name) && !input.cleared.has(name);
    const instead = Object.entries(manifest.agents).filter(([, agent]) => [...(agent.model === undefined ? [] : [agent.model]), ...(agent.routing?.models ?? [])].some(barred)).map(([name]) => name).sort();
    if (instead.length > 0) add("warning", "model-withheld", { agents: instead, level: input.level }, { screen: "agents", ...(instead.length === 1 ? { anchor: instead[0] as string } : {}) });
  }

  for (const project of manifest.projects) {
    const credential = credentialOf(manifest, project);
    if (credential === undefined || input.hasSecret(secretName(credential))) continue;
    said.add(secretName(credential));
    add("blocker", "credential", { project: project.name, ...named(secretName(credential)) }, { screen: "people" });
  }

  // The runners that take this workspace's work: those of its trust domain, or those of none.
  const online = input.runners.filter((runner) => runner.online);
  const serving = online.filter((runner) => serves(new Set(runner.domains), manifest.runner_domain));
  if (online.length === 0) add("blocker", "no-runner", {}, { screen: "health", anchor: "runners" });
  else if (serving.length === 0) add("blocker", "no-domain-runner", { domain: manifest.runner_domain ?? "" }, { screen: "health", anchor: "runners" });
  else add("ok", "runner", { count: serving.length }, null);

  // Each agent: whether a model speaks to one of its engines, and whether an online runner can take it. Agents that lack the same are said once.
  const lacking = new Map<string, { what: string; need: string; agents: string[] }>();
  const unspoken: string[] = [];
  for (const [name, agent] of Object.entries(manifest.agents).sort(([a], [b]) => a.localeCompare(b))) {
    const routes = input.routes(agent);
    if (usable.length > 0 && !agent.engine.some((engine) => speaks(engine, routes))) { unspoken.push(name); continue; }
    if (serving.length === 0) continue;
    const hosts = agent.tools.flatMap((tool) => { const command = manifest.tools[tool]?.host_command; return command === undefined ? [] : [hostCapability(command)]; });
    const lacks = serving.map((runner) => agentLacks(manifest, agent, routes, placeable(runner)) ?? ((missing) => (missing === undefined ? null : { what: "capability" as const, name: missing }))(hosts.find((host) => !runner.capabilities.includes(host as Runner["capabilities"][number]))));
    if (lacks.some((lack) => lack === null)) continue;
    const lack = lacks[0] as NonNullable<(typeof lacks)[number]>;
    const key = `${lack.what}\n${lack.name}`;
    const group = lacking.get(key) ?? { what: lack.what, need: lack.name, agents: [] };
    group.agents.push(name);
    lacking.set(key, group);
  }
  if (unspoken.length > 0) add("blocker", "agent-model", { agents: unspoken }, { screen: "agents", ...(unspoken.length === 1 ? { anchor: unspoken[0] as string } : {}) });
  for (const group of lacking.values()) add("blocker", "agent-runner", { agents: group.agents, what: group.what, need: group.need }, { screen: "health", anchor: "runners" });
  for (const needed of [PLANNER, GOAL_CHECKER]) if (!manifest.agents[needed]) add("blocker", "no-agent", { agent: needed }, { screen: "agents" });
  if (serving.length > 0 && unspoken.length === 0 && lacking.size === 0 && Object.keys(manifest.agents).length > 0) add("ok", "agents", { count: Object.keys(manifest.agents).length }, null);

  // Every attempt on a project hands its work on through the git store: without one it cannot run.
  // Set up on the host, as a backup is made there: the sentence says so, and there is nothing to press.
  if (!input.store && manifest.projects.length > 0) add("blocker", "no-store", { count: manifest.projects.length }, null);

  // --- warnings ---

  // A record that does not verify stops no work, and is said first: only whoever runs this Brain can look into it.
  if (input.auditProblem !== null) add("warning", "record", { problem: input.auditProblem }, { screen: "health", anchor: "record" });

  const used = new Set(Object.values(manifest.agents).flatMap((agent) => agent.tools));
  const refs: Array<{ secret: string; use: string; tool?: string }> = [
    ...[...used].sort().flatMap((tool) => (manifest.tools[tool]?.secrets ?? []).map((secret) => ({ secret, use: "tool", tool }))),
    ...(manifest.teams ? [{ secret: secretName(manifest.teams.webhook), use: "teams" }] : []),
    ...(manifest.webhook?.secret ? [{ secret: secretName(manifest.webhook.secret), use: "webhook" }] : []),
    ...(manifest.github?.webhook_secret ? [{ secret: secretName(manifest.github.webhook_secret), use: "github" }] : []),
    ...(manifest.git?.credential ? [{ secret: secretName(manifest.git.credential), use: "folder" }] : []),
  ];
  for (const ref of refs) {
    if (said.has(ref.secret) || input.hasSecret(ref.secret)) continue;
    said.add(ref.secret);
    add("warning", "secret", { use: ref.use, ...(ref.tool ? { tool: ref.tool } : {}), ...named(ref.secret) }, { screen: "people" });
  }
  const plays = Object.entries(manifest.plays).sort(([a], [b]) => a.localeCompare(b));
  const unsigned = plays.filter(([, play]) => play.trigger?.webhook !== undefined && manifest.github?.webhook_secret === undefined).map(([name]) => name);
  if (unsigned.length > 0) add("warning", "webhook-secret", { plays: unsigned }, { screen: "general", anchor: "connections" });
  // With restricted data "*" is not granted at all: what names it, a pack's web tools among them, reaches fewer hosts than it says.
  const restricted = input.level === "restricted";
  for (const project of manifest.projects) {
    if (project.setup !== undefined && project.network.length === 0) add("warning", "setup-network", { project: project.name }, { screen: "projects" });
    if (!restricted && project.network.includes("*")) add("warning", "open-network", { project: project.name }, { screen: "projects" });
  }
  // A pack's web tools are open by design and say so; a workspace's own tool that reaches any host is the workspace's choice to look at.
  for (const tool of [...used].sort()) {
    const spec = manifest.tools[tool];
    if (!restricted && spec?.source === "workspace" && spec.network.includes("*")) add("warning", "open-network", { tool }, { screen: "tools", anchor: tool });
  }
  if (restricted) {
    const projects = manifest.projects.filter((project) => project.network.includes("*")).map((project) => project.name);
    const tools = [...used].sort().filter((tool) => manifest.tools[tool]?.network.includes("*"));
    if (projects.length + tools.length > 0) add("warning", "restricted-network", { names: [...projects, ...tools] }, { screen: projects.length > 0 ? "projects" : "tools" });
  }
  const commands = manifest.projects.some((project) => (project.verify?.length ?? 0) > 0) || plays.some(([, play]) => play.step.some((step) => step.verify?.some((entry) => entry.command !== undefined)));
  if (commands && serving.length > 0 && !serving.some((runner) => runner.capabilities.includes("native-tools") && runner.engines.some((engine) => engine !== "fixture"))) add("warning", "sandbox", {}, { screen: "health", anchor: "runners" });
  if (input.unpriced) add("warning", "unpriced", {}, modelFix("general"));
  if (manifest.limits.daily_spend_usd === 0) add("warning", "no-cap", {}, { screen: "general" });
  const today = new Date(now).toISOString().slice(0, 10);
  const soon = new Date(now + ENDING_DAYS * DAY_MS).toISOString().slice(0, 10);
  for (const [tool, standing] of Object.entries(manifest.approvals).sort(([a], [b]) => a.localeCompare(b))) {
    if (standing.until < today) add("warning", "approval-expired", { tool, until: standing.until }, { screen: "general", anchor: "approvals" });
    else if (standing.until <= soon) add("warning", "approval-ending", { tool, until: standing.until }, { screen: "general", anchor: "approvals" });
  }
  for (const [name, play] of plays) {
    if (play.trigger?.schedule === undefined) continue;
    const row = input.triggers.find((trigger) => trigger.play === name);
    // A pack may ship a schedule paused, for a person to turn on (base's optimize); one of the workspace's own files that is paused is said.
    if (play.trigger.paused) { if (play.source === "workspace") add("warning", "schedule-paused", { play: name, title: play.title }, { screen: "scheduled" }); }
    else if (!manifest.limits.paused && row?.nextRunAtMs != null && now - row.nextRunAtMs > OVERDUE_MS) add("warning", "schedule-overdue", { play: name, title: play.title }, { screen: "scheduled" });
  }
  if (input.backupAt === null || now - input.backupAt > BACKUP_MS) add("warning", "backup", input.backupAt === null ? {} : { days: Math.floor((now - input.backupAt) / DAY_MS) }, null);
  if (input.attachedBytes > ATTACHED_WARN_BYTES) add("warning", "documents-large", { mb: Math.round(input.attachedBytes / 1024 / 1024) }, { screen: "files", anchor: ATTACHED_DIR });
  if (input.updates > 0) add("warning", "pack-update", { count: input.updates }, { screen: "general" });
  if (input.push && !input.push.ok) add("warning", "push-failed", { detail: input.push.message }, { screen: "general", anchor: "connections" });
  if (manifest.limits.paused) add("warning", "queue-paused", {}, { screen: "queue" });

  const rank: Record<Level, number> = { blocker: 0, warning: 1, ok: 2 };
  return items.sort((a, b) => rank[a.level] - rank[b.level]);
}
