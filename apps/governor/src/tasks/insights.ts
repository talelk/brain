import { BrainError, dataOf, type Insights } from "@brain/contracts";
import { accessOf, visibleWorkspaces } from "../access";
import type { Governor } from "../app";
import { modelsAt } from "../attempts/cleared";
import type { RoutingAsked } from "../reader/insights";
import { candidatesFor } from "./routing";
import type { Gov } from "../dispatch";
import { markChanged } from "../events";
import { knownIn, lately, type Known } from "../lately";
import { revisionsOf } from "../revisions";
import { activeManifest } from "../workspace/store";

/** The `insights` query: computed in the reading worker (reader/insights.ts) and asked for at most once a minute. */

/** The most answers kept, one for each choice of workspaces, days and time zone. */
const CACHE_MAX = 64;
/** An answer older than this is not shown while a newer one is on its way. */
const TOO_OLD_MS = 5 * 60_000;

/** What each agent with `[routing]` of these workspaces may choose now: only models cleared for what the workspace holds. */
function routingOf(gov: Gov, ids: readonly string[]): RoutingAsked[] {
  return ids.flatMap((workspaceId) => {
    const manifest = activeManifest(gov, workspaceId);
    const routed = Object.entries(manifest.agents).filter(([, agent]) => agent.routing !== undefined);
    if (routed.length === 0) return [];
    const { allowed } = modelsAt(gov, workspaceId, manifest, dataOf(manifest), manifest);
    return routed.map(([agent, spec]) => ({ workspaceId, agent, candidates: candidatesFor(spec, allowed), minSamples: spec.routing!.min_samples, minAcceptance: spec.routing!.min_acceptance }));
  });
}

/** What people call each Play of these workspaces: the title the first of them that has the Play gives it. */
function playTitles(gov: Gov, ids: readonly string[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const id of ids) for (const [name, play] of Object.entries(activeManifest(gov, id).plays)) if (play.title && !titles.has(name)) titles.set(name, play.title);
  return titles;
}

export function registerInsights({ gov }: Governor): void {
  const kept = new Map<string, Known<Insights>>();
  gov.registry.query("insights", (ctx, input): Promise<Insights> => {
    const { user } = ctx;
    if (!user) throw new BrainError("UNAUTHENTICATED", "Sign in first");
    if (input.workspaceId !== undefined && !accessOf(gov, user.id, input.workspaceId)) throw new BrainError("NOT_FOUND", "Workspace not found");
    const mine = new Map<string, { name: string; slug: string }>();
    if (user.instanceAdmin) for (const row of gov.db.prepare("SELECT id, slug, name FROM workspaces WHERE status='active'").all() as Array<{ id: string; slug: string; name: string }>) mine.set(row.id, { name: row.name, slug: row.slug });
    for (const workspace of visibleWorkspaces(gov, user.id)) if (workspace.status === "active") mine.set(workspace.id, { name: workspace.name, slug: workspace.slug });
    const ids = [...mine.keys()].filter((id) => input.workspaceId === undefined || id === input.workspaceId).sort();
    const now = ctx.now();
    const key = `${ids.join(",")}|${input.days}|${input.timeZone}`;
    if (!kept.has(key) && kept.size >= CACHE_MAX) kept.delete(kept.keys().next().value as string);
    const known = knownIn(kept, key);
    return lately(known, {
      now, stale: now - known.at >= TOO_OLD_MS,
      ask: () => gov.reader.run("insights", { ids, names: new Map(ids.map((id) => [id, mine.get(id) as { name: string; slug: string }])), days: input.days, zone: input.timeZone, plays: playTitles(gov, ids), routing: routingOf(gov, ids) }),
      changed: () => { if (gov.db.open) { revisionsOf(gov.db).touch(); for (const id of ids) markChanged(gov.db, id); } },
    });
  });
}
