import { canonicalJsonBytes, nextCron, PACK_NAMESPACE, type JsonValue, type PreviewChange, type PreviewItem, type PreviewKind, type SnapshotManifest } from "@brain/contracts";
import { classifyPath } from "../workspace/files";

/**
 * What a proposed change of a workspace's files adds, changes and removes (docs/model.md, "Setting up in plain words"), read from the
 * manifest as it is and as it would be, never from the proposer's words. A pure function: the approval subject holds its answer, so the
 * approval is bound to it. A changed file that no item accounts for is named, so nothing changes unsaid.
 */
export interface Preview { readonly preview: readonly PreviewItem[]; readonly unexplained: readonly string[] }
export interface PreviewOf {
  /** The manifest as it is; undefined for a pack that was not there. */
  readonly before: SnapshotManifest | undefined;
  /** The manifest as it would be; undefined when the change would not load, and then no item accounts for anything. */
  readonly after: SnapshotManifest | undefined;
  /** The paths whose content the change alters. */
  readonly written: readonly string[];
  readonly nowMs: number;
  /** Whether a secret is set, for a change of a workspace's own files: a pack's tools run in other workspaces. */
  readonly secretSet?: (name: string) => boolean;
}

const same = (one: unknown, other: unknown): boolean => Buffer.compare(canonicalJsonBytes((one ?? null) as JsonValue), canonicalJsonBytes((other ?? null) as JsonValue)) === 0;
type Held = Readonly<Record<string, unknown>>;
/** The names whose definition differs, with how, in the order of their names. */
function differing<T>(before: Readonly<Record<string, T>> | undefined, after: Readonly<Record<string, T>>): Array<[string, PreviewChange, T | undefined, T]> {
  const out: Array<[string, PreviewChange, T | undefined, T]> = [];
  for (const name of [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].sort()) {
    const [was, is] = [before?.[name], after[name]];
    if (was === undefined && is !== undefined) out.push([name, "added", undefined, is]);
    else if (is === undefined) out.push([name, "removed", was, was as T]);
    else if (!same(was, is)) out.push([name, "changed", was, is]);
  }
  return out;
}
/** The fields of a changed definition that differ, by the name a person knows them by. */
function fieldsOf(change: PreviewChange, was: Held | undefined, is: Held, named: Readonly<Record<string, string>> = {}): string[] {
  if (change !== "changed" || was === undefined) return [];
  return [...new Set(Object.keys({ ...was, ...is }).filter((key) => !same(was[key], is[key])).map((key) => named[key] ?? key))].sort();
}

const agentItem = (after: SnapshotManifest, name: string, change: PreviewChange, was: SnapshotManifest["agents"][string] | undefined, is: SnapshotManifest["agents"][string], manifest: SnapshotManifest): PreviewItem => ({
  kind: "agent", name, change, fields: fieldsOf(change, was as Held | undefined, is as unknown as Held, { prompt: "instructions", overridden: "instructions", model_in_commands: "commandsCallModel" }),
  facts: {
    description: is.description, tools: is.tools.map((tool) => ({ name: tool, effect: (manifest.tools[tool] ?? after.tools[tool])?.effect ?? "privileged" })), native: is.native,
    limits: { turns: is.limits.turns, tokens: is.limits.tokens, spendUsd: is.limits.spend_usd }, engines: [...is.engine], ...(is.model === undefined ? {} : { model: is.model }), ...(is.routing ? { routing: { models: [...is.routing.models], minAcceptance: is.routing.min_acceptance, minSamples: is.routing.min_samples } } : {}), skills: [...(is.skills ?? [])],
    ...(is.model_in_commands === true ? { commandsCallModel: true as const } : {}),
    startedBy: [...(is.started_by ?? [])], ...(change === "changed" && !same(was?.started_by, is.started_by) ? { startedByWas: [...(was?.started_by ?? [])] } : {}),
  },
});

function toolItem(input: PreviewOf, name: string, change: PreviewChange, was: SnapshotManifest["tools"][string] | undefined, is: SnapshotManifest["tools"][string]): PreviewItem {
  const files = (tool: SnapshotManifest["tools"][string] | undefined): Record<string, string> => Object.fromEntries((tool?.files ?? []).map((file) => [file.path, file.digest]));
  const changedFiles = change === "changed" ? [...new Set([...Object.keys(files(was)), ...Object.keys(files(is))])].filter((path) => files(was)[path] !== files(is)[path]).sort() : [];
  const fields = fieldsOf(change, was as Held | undefined, is as unknown as Held, { network: "hosts", input_schema: "inputs", output_schema: "outputs" }).filter((field) => field !== "files");
  return {
    kind: "tool", name, change, fields: [...new Set([...fields, ...changedFiles])],
    facts: {
      description: is.description, effect: is.effect, hosts: [...is.network],
      secrets: is.secrets.map((secret) => ({ name: secret, ...(input.secretSet ? { set: input.secretSet(secret) } : {}) })),
      runs: is.runs === "brain" ? "brain" : is.host_command !== undefined ? "host" : is.mcp !== undefined ? "mcp" : "script",
    },
  };
}

function playItems(input: PreviewOf, name: string, change: PreviewChange, was: SnapshotManifest["plays"][string] | undefined, is: SnapshotManifest["plays"][string], timezone: string, zoneWas: string | undefined): PreviewItem[] {
  const items: PreviewItem[] = [];
  const without = (play: SnapshotManifest["plays"][string] | undefined): Held | undefined => {
    if (!play) return undefined;
    // A schedule is said as an item of its own; a webhook is part of the Play.
    const { trigger, ...rest } = play;
    return { ...rest, ...(trigger?.webhook !== undefined ? { webhook: trigger.webhook } : {}) };
  };
  if (change !== "changed" || !same(without(was), without(is))) {
    items.push({
      kind: "play", name, change, fields: fieldsOf(change, without(was), without(is) as Held, { step: "steps" }),
      facts: {
        title: is.title, description: is.description, inputs: Object.keys(is.inputs),
        steps: is.step.map((step) => ({ id: step.id, agent: step.agent ?? (Array.isArray(step.candidates) ? step.candidates.join(", ") : ""), ...(step.approve ? { approve: true as const } : {}), ...(step.review_by !== undefined ? { reviewBy: step.review_by } : {}), ...(step.sample !== undefined ? { sample: step.sample } : {}), ...(step.judge !== undefined ? { judge: step.judge } : {}), ...(step.target_score !== undefined ? { targetScore: step.target_score } : {}) })),
        commands: is.step.flatMap((step) => (step.verify ?? []).flatMap((entry) => (entry.command === undefined ? [] : [entry.command]))),
        ...(is.trigger?.webhook !== undefined ? { webhook: is.trigger.webhook } : {}),
      },
    });
  }
  const [cronWas, cron] = [was?.trigger?.schedule, change === "removed" ? undefined : is.trigger?.schedule];
  const paused = is.trigger?.paused === true;
  const moved = cron !== undefined && zoneWas !== undefined && zoneWas !== timezone;
  if (change === "removed" ? cronWas === undefined : cronWas === cron && (cron === undefined || ((was?.trigger?.paused === true) === paused && !moved))) return items;
  const kind: PreviewChange = cronWas === undefined ? "added" : cron === undefined ? "removed" : "changed";
  const shown = cron ?? (cronWas as string);
  const next: number[] = [];
  for (let at = input.nowMs; kind !== "removed" && !paused && next.length < 3;) {
    const found = nextCron(shown, at, timezone);
    if (found === undefined) break;
    next.push(found);
    at = found;
  }
  items.push({ kind: "schedule", name, change: kind, fields: [], facts: { title: is.title, cron: shown, timezone, next, paused } });
  return items;
}

/** The settings of `brain.toml` that are said as items; any other difference of it is named as a file nothing accounts for. */
const LIMITS = ["limits", "healing", "cleanup"] as const;
const THINGS = new Set<string>(["agents", "tools", "plays", "memory", "documents", "skills", "definitions"]);

function limitItems(before: SnapshotManifest, after: SnapshotManifest): PreviewItem[] {
  return LIMITS.flatMap((group) => {
    const [was, is] = [before[group] as unknown as Held, after[group] as unknown as Held];
    return [...new Set([...Object.keys(was), ...Object.keys(is)])].sort().filter((key) => !same(was[key], is[key]))
      .map((key): PreviewItem => ({ kind: "limit", name: `${group}.${key}`, change: "changed", fields: [], facts: { before: (was[key] ?? null) as JsonValue, after: (is[key] ?? null) as JsonValue } }));
  });
}

type Entry = { readonly digest?: string; readonly title?: string; readonly description?: string; readonly files?: ReadonlyArray<{ readonly digest: string }> };
const textItems = (kind: "skill" | "memory" | "document", before: Readonly<Record<string, Entry>> | undefined, after: Readonly<Record<string, Entry>>): PreviewItem[] =>
  differing(before, after).map(([name, change, , is]): PreviewItem => ({ kind, name, change, fields: [], facts: { title: kind === "skill" ? (is.description ?? name) : (is.title ?? name) } }));

/** A path of the folder as the item that would account for it, a pack's source path read as the pack holds it. */
function accountedBy(path: string): { readonly kinds: readonly PreviewKind[]; readonly name: string } | undefined {
  const parts = path.split("/");
  const inner = parts[0] === "packs" ? parts.slice(parts[2] === PACK_NAMESPACE ? 3 : 2).join("/") : path;
  const found = classifyPath(inner);
  if (found?.kind === "agent" || found?.kind === "tool" || found?.kind === "skill" || found?.kind === "memory") return { kinds: [found.kind], name: found.name };
  if (found?.kind === "play") return { kinds: ["play", "schedule"], name: found.name };
  return found?.kind === "document" && parts[0] !== "packs" ? { kinds: ["document"], name: inner } : undefined;
}

export function previewOf(input: PreviewOf): Preview {
  const { before, after, written } = input;
  if (!after) return { preview: [], unexplained: [...written].sort() };
  const items: PreviewItem[] = [
    ...differing(before?.agents, after.agents).map(([name, change, was, is]) => agentItem(after, name, change, was, is, change === "removed" ? (before as SnapshotManifest) : after)),
    ...differing(before?.tools, after.tools).map(([name, change, was, is]) => toolItem(input, name, change, was, is)),
  ];
  // A schedule is read in the workspace's time zone, so a change of the zone moves every one.
  const plays = [...new Set([...Object.keys(before?.plays ?? {}), ...Object.keys(after.plays)])].sort();
  for (const name of plays) {
    const [was, is] = [before?.plays[name], after.plays[name]];
    const change: PreviewChange = was === undefined ? "added" : is === undefined ? "removed" : "changed";
    items.push(...playItems(input, name, change, was, (is ?? was) as SnapshotManifest["plays"][string], after.timezone, before?.timezone));
  }
  if (before) items.push(...limitItems(before, after));
  const named = <T extends { readonly name?: string; readonly path?: string }>(list: readonly T[] | undefined): Record<string, T> => Object.fromEntries((list ?? []).map((one) => [(one.name ?? one.path) as string, one]));
  items.push(
    ...textItems("skill", before?.skills, after.skills ?? {}),
    ...textItems("memory", before && named(before.memory), named(after.memory)),
    ...textItems("document", before && named(before.documents), named(after.documents)),
  );
  const brain = (manifest: SnapshotManifest | undefined): Held => Object.fromEntries(Object.entries(manifest ?? {}).filter(([key]) => !THINGS.has(key) && !(LIMITS as readonly string[]).includes(key)));
  const brainSaid = before !== undefined && items.some((item) => item.kind === "limit") && same(brain(before), brain(after));
  const unexplained = written.filter((path) => {
    if (path === "brain.toml") return !brainSaid;
    const found = accountedBy(path);
    return !found || !items.some((item) => found.kinds.includes(item.kind) && item.name === found.name);
  }).sort();
  // What the digest binds is plain JSON.
  return JSON.parse(JSON.stringify({ preview: items, unexplained })) as Preview;
}
