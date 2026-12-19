import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify, TomlDate } from "smol-toml";
import { signIn } from "./brain-client";
import { deliverPacks } from "./deliver-packs";

/**
 * `pnpm playground`: creates (or brings up to date) the playground workspaces on a running Brain. Safe to repeat: a workspace that exists keeps its
 * history and gets this manifest's settings applied as one more commit.
 *
 * Environment: BRAIN_URL (default http://localhost:3100), BRAIN_ADMIN_EMAIL, BRAIN_ADMIN_PASSWORD, BRAIN_GITHUB_TOKEN (read from the
 * private credentials file by the caller), BRAIN_MODEL_URL, BRAIN_MODEL_NAME, optional BRAIN_MODEL_KEY, BRAIN_MODEL_INPUT_USD_PER_MTOK,
 * BRAIN_MODEL_OUTPUT_USD_PER_MTOK, BRAIN_MODEL_CONTEXT_TOKENS (the model's window, to compact before it), BRAIN_MODEL_IMAGES=true (the model accepts images; no model is assumed to, whatever its name), BRAIN_MODEL_COMPACT_AT, BRAIN_TIMEZONE (default Africa/Tunis),
 * BRAIN_PLAYGROUND_PRIVATE_DIR (the operator's folder of the memory entries that describe a real host, which this repository does not hold;
 * without it those entries are left as the workspace has them).
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") throw new Error(`set ${name}`);
  return value;
};
const URL_ = env("BRAIN_URL", "http://localhost:3100").replace(/\/$/u, "");
const PRIVATE = process.env["BRAIN_PLAYGROUND_PRIVATE_DIR"] || undefined;

interface Repo {
  readonly repo: string;
  readonly branch?: string;
  readonly setup?: string;
  /** What the project's sandbox may reach: nothing else. */
  readonly network: readonly string[];
  readonly access?: "read" | "write";
}
interface Workspace {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly packs: readonly string[];
  /** The first project is made with the workspace; the others are added to brain.toml. */
  readonly projects?: readonly Repo[];
  readonly memory?: readonly string[];
  /** Memory entries of BRAIN_PLAYGROUND_PRIVATE_DIR: what names a real host, its domains and its folders. */
  readonly privateMemory?: readonly string[];
  readonly limits?: { readonly daily_spend_usd: number; readonly running_tasks: number };
  readonly healing?: "off";
  readonly learning?: "off";
  /** The platform workspace: reads every other and proposes changes to them, which their admins approve (docs/model.md). */
  readonly platform?: "admin" | "read";
}

/** The containers the platform workspace may restart without waiting for a person: the web containers of the host, never Brain, the model or memory. Which commands exist at all is the host operator's file; this list is only what a standing approval covers. */
const RESTARTABLE = ["cvinsights-web-1", "health360-web-1", "kios-rh-new-1", "of-vue360-ai-app-1", "omniflow-docus-docus-1", "zain-docus-docus-1", "teknova-nao", "ps-insights-rill-1", "synthetic-api", "newqlik-query-1", "newqlik-build-1"];
const GH = (repo: string): string => `https://github.com/${repo}.git`;
/** The package registries a project's setup and checks download from. */
const NPM = ["registry.npmjs.org"];
const PRISMA = [...NPM, "binaries.prisma.sh"];
const PYTHON = [...NPM, "pypi.org", "files.pythonhosted.org"];
const PLAYGROUND: readonly Workspace[] = [
  { slug: "sandbox", name: "Sandbox", description: "Where to try agents, tools and Plays safely: a throwaway repository, low spend caps, no healing or learning.", packs: ["base", "software-factory", "frontend-qa"], projects: [{ repo: GH("talelk/playground-scratch"), network: NPM }], limits: { daily_spend_usd: 2, running_tasks: 1 }, healing: "off", learning: "off" },
  { slug: "brain-dev", name: "Brain development", description: "Brain on itself: issues triaged, ready-for-agent work built, changes reviewed.", packs: ["base", "software-factory"], projects: [{ repo: GH("talelk/brain"), setup: "pnpm install --frozen-lockfile", network: NPM }] },
  { slug: "telco-orange", name: "Telco Orange", description: "The Orange customer 360 and selfcare work.", packs: ["base", "software-factory", "customer-operations"], projects: [{ repo: GH("keyrustunisie/of-vue360-ai"), setup: "bun install", network: NPM }, { repo: GH("keyrustunisie/selfcare-obf"), network: NPM }] },
  { slug: "presales-rfp", name: "Presales and RFP", description: "Tenders, terms of reference, responses and leads. Documents only: its memory holds what it has learned, and the tender sources to watch.", packs: ["base", "presales"], memory: ["tender-sources"] },
  { slug: "data-bi", name: "Data and BI", description: "Associative BI, analytics and ETL lineage.", packs: ["base", "software-factory", "data-engineering"], projects: [{ repo: GH("talelk/newmoon"), network: PYTHON }, { repo: GH("talelk/kamaris"), network: PYTHON }, { repo: GH("keyrustunisie/mg-etl-intelligence"), network: PYTHON }] },
  { slug: "bff-platform", name: "BFF platform", description: "The configuration-aware customer BFF: Studio and runtime.", packs: ["base", "software-factory"], projects: [{ repo: GH("keyrustunisie/360v3"), setup: "bun install", network: NPM }] },
  { slug: "kios-newrh", name: "Kios RH", description: "Workforce cost platform (Nuxt, Prisma).", packs: ["base", "software-factory"], projects: [{ repo: GH("keyrustunisie/kios-newrh"), branch: "master", setup: "pnpm install --frozen-lockfile", network: PRISMA }] },
  { slug: "ops", name: "Ops", description: "The demos host: health, incidents, restarts.", packs: ["base", "sre"], memory: ["runbook"], privateMemory: ["inventory", "monitoring"] },
  { slug: "brain-admin", name: "Brain admin", description: "Optimizing the platform: its configuration, its workspaces and what they keep repeating. Reads every workspace; each change it proposes waits for an admin.", packs: ["base", "platform"], platform: "admin" },
];

const brain = await signIn(URL_, env("BRAIN_ADMIN_EMAIL"), env("BRAIN_ADMIN_PASSWORD"));
const { command, query } = brain;

const token = env("BRAIN_GITHUB_TOKEN");
const model = { name: "main", provider: "openai-compatible" as const, url: env("BRAIN_MODEL_URL"), model: env("BRAIN_MODEL_NAME"), ...(process.env["BRAIN_MODEL_KEY"] ? { key: process.env["BRAIN_MODEL_KEY"] } : {}) };
const prices = { in: process.env["BRAIN_MODEL_INPUT_USD_PER_MTOK"], out: process.env["BRAIN_MODEL_OUTPUT_USD_PER_MTOK"] };

// The Starter workspace made at setup gets the same model as the rest, so its sample goal runs.
const WITH_STARTER: readonly Workspace[] = [{ slug: "starter", name: "Starter", description: "", packs: ["base"] }, ...PLAYGROUND];
for (const entry of WITH_STARTER) {
  const known = ((await query("me")) as { workspaces: Array<{ id: string; slug: string }> }).workspaces.find((one) => one.slug === entry.slug);
  if (!known && entry.slug === "starter") continue;
  const [first, ...more] = entry.projects ?? [];
  // A read workspace of the platform pack is made without it and given the pack and the flag in brain.toml below.
  const created = entry.platform === "read" ? entry.packs.filter((name) => name !== "platform") : entry.packs;
  const id = known?.id ?? ((await command("workspace.create", {
    name: entry.name, slug: entry.slug, description: entry.description, packs: created, model, ...(entry.platform === "admin" ? { platform: "admin" } : {}),
    ...(first ? { project: { repo: first.repo, branch: first.branch ?? "main", access: first.access ?? "write", credential: token } } : {}),
  })) as { workspaceId: string }).workspaceId;
  if (known && first) await command("secret.set", { workspaceId: id, name: "github", value: token });
  if (known && process.env["BRAIN_MODEL_KEY"]) await command("secret.set", { workspaceId: id, name: "model-main", value: process.env["BRAIN_MODEL_KEY"] });

  const file = (await query("file.read", { workspaceId: id, path: "brain.toml" })) as { content: string };
  const config = parse(file.content) as Record<string, unknown> & { model?: Array<Record<string, unknown>>; project?: Array<Record<string, unknown>> };
  if (entry.slug === "starter" && !(config.model ?? []).length) config.model = [{ name: model.name, provider: model.provider, url: model.url, model: model.model }];
  config["packs"] = [...entry.packs];
  config["limits"] = { ...(config["limits"] as object | undefined), ...(entry.limits ?? { daily_spend_usd: 0, running_tasks: 0 }) };
  if (entry.healing) config["healing"] = { ...(config["healing"] as object | undefined), mode: entry.healing };
  if (entry.learning) config["learning"] = { ...(config["learning"] as object | undefined), mode: entry.learning };
  if (entry.platform) config["platform"] = entry.platform;
  config["timezone"] = env("BRAIN_TIMEZONE", "Africa/Tunis");
  for (const one of config.model ?? []) {
    if (process.env["BRAIN_MODEL_CONTEXT_TOKENS"]) one["context_tokens"] = Number(process.env["BRAIN_MODEL_CONTEXT_TOKENS"]);
    if (process.env["BRAIN_MODEL_COMPACT_AT"]) one["compact_at"] = Number(process.env["BRAIN_MODEL_COMPACT_AT"]);
    if (process.env["BRAIN_MODEL_IMAGES"] === "true") one["images"] = true;
  }
  if (prices.in && prices.out) for (const one of config.model ?? []) { one["input_usd_per_mtok"] = Number(prices.in); one["output_usd_per_mtok"] = Number(prices.out); }
  const projects = config.project ?? [];
  for (const one of [first, ...more]) {
    if (!one) continue;
    const name = one.repo.replace(/\.git$/u, "").split("/").pop() ?? one.repo;
    let project = projects.find((existing) => existing["repo"] === one.repo);
    if (!project) {
      project = { name, repo: one.repo, branch: one.branch ?? "main", credential: "secret:github" };
      projects.push(project);
    }
    if (one.setup) project["setup"] = one.setup;
    // Nothing is reached that is not named here (docs/model.md).
    project["network"] = [...one.network];
    // Write access is the default: it is written only to limit it.
    if (one.access === "read") project["access"] = "read"; else delete project["access"];
  }
  if (projects.length > 0) config.project = projects;
  if (entry.packs.includes("sre")) {
    // Self-healing: a restart of a named container needs no person, within a daily limit and until a date. A redeploy always waits for one.
    config["approvals"] = { "host.restart": { targets: RESTARTABLE, per_day: 3, until: new TomlDate("2027-02-28") } };
  }
  const kept = entry.privateMemory ?? [];
  if (kept.length > 0 && !PRIVATE) console.warn(`${entry.slug}: no BRAIN_PLAYGROUND_PRIVATE_DIR, so memory/${kept.join(".md, memory/")}.md are left as they are`);
  const own = PRIVATE ? kept.map((name) => ({ path: `memory/${name}.md`, content: readFileSync(join(PRIVATE, `${name}.md`), "utf8") })) : [];
  const files = [{ path: "brain.toml", content: stringify(config) }, ...(entry.memory ?? []).map((name) => ({ path: `memory/${name}.md`, content: readFileSync(join(HERE, "playground", `${name}.md`), "utf8") })), ...own];
  await command("file.write", { workspaceId: id, files, message: known ? "Apply the playground manifest" : "Set up the playground workspace" });
  console.log(`${known ? "updated" : "created"}  ${entry.slug}  ${id}`);
}

// Deliver the packs shipped with this Brain (scripts/deliver-packs.ts). Skipped when there is no admin workspace.
if (((await query("me")) as { workspaces: Array<{ platform: string | null }> }).workspaces.some((one) => one.platform === "admin")) await deliverPacks(brain, join(HERE, "..", "packs"));
