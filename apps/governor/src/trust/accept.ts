import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonBytes, type ApprovalSubject, type JsonValue, type LearnedChange, type ProposalEvaluation, type SnapshotManifest } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { SYSTEM } from "../events";
import { judgesChanged, judgesOf, rewrites } from "../evaluation/proposal";
import { healedBy } from "../tasks/heal";
import { learnedBy } from "../tasks/learn";
import { taskOf, type TaskRow } from "../tasks/rows";
import { utcDay } from "../ids";
import { activeManifest, commitOf, getWorkspace, workspaceDir } from "../workspace/store";
import { BY_RULE, decidedRevision, decideApproval, type ApprovalRow } from "./approvals";

/**
 * What Brain accepts by itself (docs/model.md, "What Brain accepts by itself"): a heal's or a learning task's change that touches only
 * skills and prompts of agents that judge nothing, whose trial did no worse on at least one case run both ways, where the
 * workspace says `[learning] auto_accept = true`, up to the day's `per_day` of its kind. Everything else waits for a person.
 */

/**
 * The files such a change may write: skills, and an agent's definition (of which only `skills` may differ) or prompt. Never a memory entry:
 * one written here would keep whatever `verified` it says and be read by judges through memory.search, so memory goes through memory.propose.
 */
const SAFE_PATH = /^(?:skills\/.+|agents\/[^/]+\/(?:agent\.toml|prompt\.md))$/u;
const LEARNED_DAYS = 30;
const LEARNED_SHOWN = 20;
const DAY_MS = 86_400_000;

const same = (one: unknown, other: unknown): boolean => Buffer.compare(canonicalJsonBytes((one ?? null) as JsonValue), canonicalJsonBytes((other ?? null) as JsonValue)) === 0;

/** An agent without what a safe change may alter (its skills and its prompt) or what says where it comes from. */
const bare = (agent: SnapshotManifest["agents"][string]): unknown => {
  const { skills: _skills, prompt: _prompt, source: _source, overridden: _overridden, replaces: _replaces, ...rest } = agent as SnapshotManifest["agents"][string] & { replaces?: string };
  return rest;
};

/**
 * Whether a change of the files `written`, from `before` to `after`, is one Brain may accept by itself: only skills and
 * prompts or skill lists of agents that exist, no tool, Play or setting of `brain.toml`, and no agent that judges work, nor the planner, rewritten.
 */
export function isSafeChange(before: SnapshotManifest, after: SnapshotManifest, written: readonly string[]): boolean {
  if (written.length === 0 || !written.every((path) => SAFE_PATH.test(path))) return false;
  if (!same(before.tools, after.tools) || !same(before.plays, after.plays)) return false;
  const names = new Set([...Object.keys(before.agents), ...Object.keys(after.agents)]);
  for (const name of names) {
    const was = before.agents[name];
    const now = after.agents[name];
    if (!was || !now || !same(bare(was), bare(now))) return false;
  }
  if (!same(judgesOf(before), judgesOf(after)) || judgesChanged(before, after).length > 0) return false;
  return !(before.agents["planner"] && rewrites(before, after, "planner"));
}

/** The workspace folder's own files at these paths as they are now: null where it holds none (a pack's file, or none at all). */
export function ownFiles(gov: Gov, slug: string, paths: readonly string[]): Array<{ path: string; content: string | null }> {
  const dir = workspaceDir(gov, slug);
  return paths.map((path) => { const file = join(dir, path); return { path, content: existsSync(file) ? readFileSync(file, "utf8") : null }; });
}

/** Of a heal's or a learning goal, the setting of `brain.toml` that caps it. */
const kindOf = (task: TaskRow): "healing" | "learning" | undefined => (task.id !== task.root_id ? undefined : healedBy(task) !== undefined ? "healing" : learnedBy(task) !== undefined ? "learning" : undefined);

/** Whether a case of the trial was run both ways and its run with the change rests on no call that no recording answered. */
const ranBothWays = (evaluation: ProposalEvaluation): boolean =>
  evaluation.cases.some((one) => one.before !== null && one.after !== null && one.before.state !== "running" && one.after.state !== "running" && one.after.runs > 0 && (one.after.unmatched ?? 0) === 0);

/**
 * When the trial of an approval's proposal is scored, in its transaction: accepts the change where the rule allows it. The approval must still
 * be pending, its change safe (`ApprovalSubject.safe`, worked out when it was proposed) and made on the workspace's commit of now (else it
 * could not be applied: it waits, and a person sees why), the workspace's `[learning] auto_accept` on, the verdict
 * Did better or Nothing got worse with no tool blocked and a case run both ways, and the day's accepts of its kind under `per_day`.
 */
export function acceptByRule(gov: Gov, approvalId: string, evaluation: ProposalEvaluation): void {
  const { db } = gov;
  const row = db.prepare("SELECT * FROM approvals WHERE id=? AND state='pending' AND tool='workspace.fix'").get(approvalId) as ApprovalRow | undefined;
  if (!row || (row.expires_at_ms !== null && row.expires_at_ms <= gov.clock.nowMs())) return;
  const subject = JSON.parse(row.subject_json) as ApprovalSubject;
  if (subject.safe !== true) return;
  const task = taskOf(db, row.task_id);
  const kind = kindOf(task);
  const workspace = getWorkspace(db, row.workspace_id);
  if (kind === undefined || workspace.status !== "active" || subject.baseCommit !== commitOf(db, workspace.id, workspace.snapshotDigest)) return;
  const manifest = activeManifest(gov, row.workspace_id);
  if (!manifest.learning.auto_accept) return;
  const verdict = evaluation.verdict;
  if ((verdict !== "improved" && verdict !== "unchanged") || (evaluation.blocked?.length ?? 0) > 0 || !ranBothWays(evaluation)) return;
  const limit = manifest[kind].per_day;
  if (limit > 0 && acceptedToday(gov, row.workspace_id, kind) >= limit) return;
  decideApproval(gov, row, { state: "approved", actor: SYSTEM, reason: verdict, rule: true, said: { rule: `learning.auto_accept`, kind, evaluation: verdict } });
}

/** The changes of this kind Brain accepted by itself in the UTC day: along `approvals_workspace_state`, asked within the week an approval lasts. */
function acceptedToday(gov: Gov, workspaceId: string, kind: "healing" | "learning"): number {
  const day = Date.parse(utcDay(gov.clock.nowMs()));
  const rows = gov.db.prepare("SELECT a.task_id AS taskId FROM approvals a WHERE a.workspace_id=? AND a.state='approved' AND a.created_at_ms>=? AND a.tool='workspace.fix' AND a.decided_by=? AND a.decided_at_ms>=?")
    .all(workspaceId, day - 8 * DAY_MS, BY_RULE, day) as Array<{ taskId: string }>;
  return rows.filter((one) => kindOf(taskOf(gov.db, one.taskId)) === kind).length;
}

/** What Brain accepted by itself in a workspace, newest first, each with the files as they were and whether Undo still fits. */
export function learnedOf(gov: Gov, workspaceId: string): LearnedChange[] {
  const since = gov.clock.nowMs() - LEARNED_DAYS * DAY_MS;
  // Kept until a decision or the folder changes (whether Undo fits reads the folder's files), or the day does.
  const key = `${utcDay(gov.clock.nowMs())}\u0000${decidedRevision(gov, workspaceId, since)}`;
  const mine = keptLearned.get(gov) ?? new Map<string, { key: string; learned: LearnedChange[] }>();
  keptLearned.set(gov, mine);
  const held = mine.get(workspaceId);
  if (held?.key === key) return held.learned;
  const learned = readLearned(gov, workspaceId, since);
  mine.set(workspaceId, { key, learned });
  return learned;
}

const keptLearned = new WeakMap<Gov, Map<string, { readonly key: string; readonly learned: LearnedChange[] }>>();

function readLearned(gov: Gov, workspaceId: string, since: number): LearnedChange[] {
  const rows = gov.db.prepare(`SELECT id, task_id AS taskId, subject_json AS subject, reason, decided_at_ms AS at FROM approvals WHERE workspace_id=? AND state='approved' AND created_at_ms>=? AND tool='workspace.fix' AND decided_by=? ORDER BY created_at_ms DESC LIMIT ${LEARNED_SHOWN}`)
    .all(workspaceId, since, BY_RULE) as Array<{ id: string; taskId: string; subject: string; reason: string; at: number }>;
  if (rows.length === 0) return [];
  const { slug } = getWorkspace(gov.db, workspaceId);
  return rows.map((row): LearnedChange => {
    const subject = JSON.parse(row.subject) as ApprovalSubject;
    const input = subject.input as { message?: string; files?: Array<{ path: string; content: string }> };
    const before = subject.before ?? [];
    const wrote = new Map((input.files ?? []).map((file) => [file.path, file.content]));
    const now = ownFiles(gov, slug, before.map((file) => file.path));
    return {
      approvalId: row.id, taskId: row.taskId, message: input.message ?? "", verdict: row.reason === "improved" ? "improved" : "unchanged", at: row.at, before,
      // Undo writes the files back only while each is as the change wrote it: else it would undo what was changed since too.
      undoable: before.length > 0 && now.every((file) => file.content !== null && file.content === wrote.get(file.path)),
      undone: before.length > 0 && now.every((file, at) => file.content === before[at]?.content),
    };
  });
}
