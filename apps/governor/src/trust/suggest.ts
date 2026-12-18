import type { JsonValue, SnapshotManifest, StandingSuggestion } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { utcDay } from "../tasks/store";
import { hiderOf } from "../tools/hider";
import { activeManifest } from "../workspace/store";
import { BY_RULE } from "./approvals";

/**
 * Standing approvals Brain offers to fill in (docs/model.md, "A tool"): a kind of call, the same tool with the same targets, that people
 * approved at least `SUGGEST_AFTER` times in `WINDOW_DAYS` days and rejected none of. Never for `workspace.fix`, a `privileged` tool or a call
 * whose input holds a secret's value, nor where a standing approval covers it already. Nothing is saved here: a person saves it as an edit
 * of `brain.toml`.
 */
const SUGGEST_AFTER = 5;
const WINDOW_DAYS = 30;
const UNTIL_DAYS = 90;
/** The most decided approvals of one state read: the newest. */
const READ = 500;
const DAY_MS = 86_400_000;

/** The targets a call names, as a standing approval reads them: the strings among its inputs. */
const targetsOf = (input: JsonValue): string[] =>
  input !== null && typeof input === "object" && !Array.isArray(input) ? [...new Set(Object.values(input).filter((value): value is string => typeof value === "string"))].sort() : [];

interface Decided { readonly tool: string; readonly effect: string; readonly input: string | null; readonly by: string | null; readonly standing: number; readonly at: number }

/** Whether a standing approval of `brain.toml` already allows every one of these targets today. */
const covered = (standing: SnapshotManifest["approvals"][string] | undefined, targets: readonly string[], today: string): boolean =>
  standing !== undefined && standing.until >= today && targets.every((target) => standing.targets.includes(target));

/** The standing approvals Brain offers for a workspace, one a tool, from what its people approved. */
export function suggestedStanding(gov: Gov, workspaceId: string): StandingSuggestion[] {
  const now = gov.clock.nowMs();
  const today = utcDay(now);
  const since = now - WINDOW_DAYS * DAY_MS;
  // Along `approvals_workspace_state`, the newest of each state since the window opened.
  const read = gov.db.prepare(`SELECT tool, effect, json_extract(subject_json, '$.input') AS input, decided_by AS by, standing, COALESCE(decided_at_ms, created_at_ms) AS at
    FROM approvals WHERE workspace_id=? AND state=? AND created_at_ms>=? AND tool != 'workspace.fix' ORDER BY created_at_ms DESC LIMIT ${READ}`);
  const approved = read.all(workspaceId, "approved", since) as Decided[];
  const rejected = read.all(workspaceId, "rejected", since) as Decided[];
  const manifest = activeManifest(gov, workspaceId);
  const hide = hiderOf(gov);
  const keyOf = (one: Decided): { key: string; targets: string[] } | undefined => {
    const targets = targetsOf(one.input === null ? null : JSON.parse(one.input) as JsonValue);
    return targets.length === 0 ? undefined : { key: `${one.tool}\u0000${JSON.stringify(targets)}`, targets };
  };
  const refused = new Set(rejected.filter((one) => one.by !== null).flatMap((one) => keyOf(one)?.key ?? []));
  const groups = new Map<string, { tool: string; targets: string[]; days: Map<string, number> }>();
  for (const one of approved) {
    // Only what a person approved counts: not a standing approval's use, nor Brain's rule.
    if (one.by === null || one.by === BY_RULE || one.standing === 1 || one.effect !== "write") continue;
    const kind = keyOf(one);
    if (!kind || refused.has(kind.key)) continue;
    const group = groups.get(kind.key) ?? { tool: one.tool, targets: kind.targets, days: new Map<string, number>() };
    const day = utcDay(one.at);
    group.days.set(day, (group.days.get(day) ?? 0) + 1);
    groups.set(kind.key, group);
  }
  const byTool = new Map<string, StandingSuggestion>();
  for (const group of groups.values()) {
    const approvedCount = [...group.days.values()].reduce((sum, n) => sum + n, 0);
    if (approvedCount < SUGGEST_AFTER) continue;
    // The tool as the workspace has it now: one that became privileged, or is gone, is offered nothing.
    if (manifest.tools[group.tool]?.effect !== "write") continue;
    if (group.targets.some((target) => hide(workspaceId, target) !== target)) continue;
    const standing = manifest.approvals[group.tool];
    if (covered(standing, group.targets, today)) continue;
    const held = byTool.get(group.tool);
    const live = standing !== undefined && standing.until >= today ? standing : undefined;
    const targets = [...new Set([...(live?.targets ?? []), ...(held?.targets ?? []), ...group.targets])].sort();
    const perDay = Math.max(1, live?.per_day ?? 1, held?.per_day ?? 1, ...group.days.values());
    byTool.set(group.tool, { tool: group.tool, targets, per_day: perDay, until: utcDay(now + UNTIL_DAYS * DAY_MS), approved: (held?.approved ?? 0) + approvedCount });
  }
  return [...byTool.values()].sort((a, b) => b.approved - a.approved || (a.tool < b.tool ? -1 : 1));
}

/** The standing approval Brain would fill in for a pending call of this kind, if it offers one. */
export function suggestionFor(gov: Gov, workspaceId: string, call: { readonly tool: string; readonly input: JsonValue }): StandingSuggestion | undefined {
  const targets = targetsOf(call.input);
  if (targets.length === 0 || call.tool === "workspace.fix") return undefined;
  return suggestedStanding(gov, workspaceId).find((one) => one.tool === call.tool && targets.every((target) => one.targets.includes(target)));
}
