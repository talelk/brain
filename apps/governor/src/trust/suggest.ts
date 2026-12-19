import type { JsonValue, StandingSuggestion } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { utcDay } from "../tasks/store";
import { hiderOf } from "../tools/hider";
import { activeManifest } from "../workspace/store";
import { BY_RULE, decidedRevision } from "./approvals";

/**
 * Standing approvals Brain offers to fill in (docs/model.md, "A tool"): a kind of call, the same tool with the same targets, that people
 * approved at least `SUGGEST_AFTER` times in `WINDOW_DAYS` days. The offer is exactly that kind: never several kinds of a tool merged (which
 * would allow combinations nobody approved), never one whose calls held anything but strings (a standing approval checks only the strings,
 * so it would allow any number or object there), never one that would cover a call a person rejected, never for `workspace.fix`, a
 * `privileged` tool or a call whose input holds a secret's value, never for a tool with an approved call of more than `MOST_BYTES` (a file's
 * content or a pull request's body: such a call is not read to see its kind), and never where the tool has a standing approval already. Nothing is saved
 * here: a person saves it as an edit of `brain.toml`.
 */
const SUGGEST_AFTER = 5;
const WINDOW_DAYS = 30;
const UNTIL_DAYS = 90;
/** The most decided approvals of one state read: the newest. */
const READ = 500;
const DAY_MS = 86_400_000;
/** The largest approved call read; its size is in the row's header, so a larger one is passed over without reading it, and its tool is offered nothing. */
const MOST_BYTES = 65_536;

/** The targets a call names, as a standing approval reads them (`standingCovers`): the strings among its inputs. */
const targetsOf = (input: JsonValue): string[] =>
  input !== null && typeof input === "object" && !Array.isArray(input) ? [...new Set(Object.values(input).filter((value): value is string => typeof value === "string"))].sort() : [];
/** Whether every input of a call is a string, so that a standing approval of its targets allows nothing it did not show. */
const onlyStrings = (input: JsonValue): boolean => input !== null && typeof input === "object" && !Array.isArray(input) && Object.values(input).every((value) => typeof value === "string");

interface Decided { readonly tool: string; readonly effect: string; readonly input: string | null; readonly by: string | null; readonly standing: number; readonly at: number }

/** The offers of a workspace, worked out again only when a decision, the folder or the day changed. */
const kept = new WeakMap<Gov, Map<string, { readonly key: string; readonly offers: StandingSuggestion[] }>>();

/** The standing approvals Brain offers for a workspace, one a tool, from what its people approved. */
export function suggestedStanding(gov: Gov, workspaceId: string): StandingSuggestion[] {
  const now = gov.clock.nowMs();
  const today = utcDay(now);
  const since = now - WINDOW_DAYS * DAY_MS;
  // What changes the answer: a decision, the active folder, and the day the window and `until` are counted from.
  const key = `${today}\u0000${decidedRevision(gov, workspaceId, since)}`;
  const mine = kept.get(gov) ?? new Map<string, { key: string; offers: StandingSuggestion[] }>();
  kept.set(gov, mine);
  const held = mine.get(workspaceId);
  if (held?.key === key) return held.offers;
  // Along `approvals_workspace_state`, the newest of each state since the window opened.
  // Every rejected call is read, however large: one that an offer would allow rules the offer out.
  const read = (state: "approved" | "rejected"): Decided[] => gov.db.prepare(`SELECT tool, effect, json_extract(subject_json, '$.input') AS input, decided_by AS by, standing, COALESCE(decided_at_ms, created_at_ms) AS at
    FROM approvals WHERE workspace_id=? AND state=? AND created_at_ms>=? AND tool != 'workspace.fix'${state === "approved" ? ` AND octet_length(subject_json) <= ${MOST_BYTES}` : ""} ORDER BY created_at_ms DESC LIMIT ${READ}`).all(workspaceId, state, since) as Decided[];
  const approved = read("approved");
  // A call not read might be of an offered kind with more than strings in it, which the offer would allow: its tool is offered nothing.
  const large = new Set((gov.db.prepare(`SELECT DISTINCT tool FROM approvals WHERE workspace_id=? AND state='approved' AND created_at_ms>=? AND tool != 'workspace.fix' AND octet_length(subject_json) > ${MOST_BYTES}`)
    .all(workspaceId, since) as Array<{ tool: string }>).map((row) => row.tool));
  const rejected = read("rejected").filter((one) => one.by !== null && one.by !== BY_RULE);
  const manifest = activeManifest(gov, workspaceId);
  const hide = hiderOf(gov);
  const groups = new Map<string, { tool: string; targets: string[]; days: Map<string, number>; plain: boolean }>();
  for (const one of approved) {
    // Only what a person approved counts: not a standing approval's use, nor Brain's rule.
    if (one.by === null || one.by === BY_RULE || one.standing === 1 || one.effect !== "write") continue;
    const input = one.input === null ? null : JSON.parse(one.input) as JsonValue;
    const targets = targetsOf(input);
    if (targets.length === 0) continue;
    const kind = `${one.tool}\u0000${JSON.stringify(targets)}`;
    const group = groups.get(kind) ?? { tool: one.tool, targets, days: new Map<string, number>(), plain: true };
    const day = utcDay(one.at);
    group.days.set(day, (group.days.get(day) ?? 0) + 1);
    group.plain &&= onlyStrings(input);
    groups.set(kind, group);
  }
  const byTool = new Map<string, StandingSuggestion>();
  for (const group of groups.values()) {
    const approvedCount = [...group.days.values()].reduce((sum, n) => sum + n, 0);
    if (approvedCount < SUGGEST_AFTER || !group.plain || large.has(group.tool)) continue;
    // The tool as the workspace has it now: one that became privileged, or is gone, is offered nothing; nor one with a standing approval.
    if (manifest.tools[group.tool]?.effect !== "write" || manifest.approvals[group.tool] !== undefined) continue;
    if (group.targets.some((target) => hide(workspaceId, target) !== target)) continue;
    // A call a person rejected that this would allow, as `standingCovers` reads a call, rules it out.
    if (rejected.some((one) => { const targets = one.tool === group.tool && one.input !== null ? targetsOf(JSON.parse(one.input) as JsonValue) : []; return targets.length > 0 && targets.every((target) => group.targets.includes(target)); })) continue;
    const best = byTool.get(group.tool);
    if (best && best.approved >= approvedCount) continue;
    byTool.set(group.tool, { tool: group.tool, targets: group.targets, per_day: Math.max(1, ...group.days.values()), until: utcDay(now + UNTIL_DAYS * DAY_MS), approved: approvedCount });
  }
  const offers = [...byTool.values()].sort((a, b) => b.approved - a.approved || (a.tool < b.tool ? -1 : 1));
  mine.set(workspaceId, { key, offers });
  return offers;
}

/** The standing approval Brain would fill in for a pending call of this kind, if it offers one. */
export function suggestionFor(gov: Gov, workspaceId: string, call: { readonly tool: string; readonly input: JsonValue }): StandingSuggestion | undefined {
  const targets = targetsOf(call.input);
  if (targets.length === 0 || call.tool === "workspace.fix") return undefined;
  return suggestedStanding(gov, workspaceId).find((one) => one.tool === call.tool && targets.every((target) => one.targets.includes(target)));
}
