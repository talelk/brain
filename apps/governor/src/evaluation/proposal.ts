import {
  canonicalJsonBytes, PROPOSAL_CASES, type Actor, type Digest, type EvaluationFile, type JsonValue, type ProposalEvaluation, type ProposalOutcome, type SnapshotManifest,
} from "@brain/contracts";
import type { Gov } from "../dispatch";
import { settle, stopTask } from "../tasks/orchestrator";
import { taskOf, TERMINAL, type TaskRow } from "../tasks/store";
import type { Files } from "../workspace/files";
import { readHead } from "../workspace/git";
import { candidateSnapshot, getWorkspace, manifestOf, workspaceDir } from "../workspace/store";
import { isCase } from "./case";
import { evaluationDraft } from "./draft";
import { baselineOf, type ProposalSpec, type TriedCase } from "./results";
import { caseIn, comparisonOf, packSnapshot, startRun } from "./run";
import { COST } from "../sql";
import { ToolRefusal } from "../tools/schema";

/**
 * Trying a proposal of `workspace.fix` on past work before it is approved (docs/model.md, "A proposal is tried before it is approved"). What
 * the change touches is found by code: the script tools whose `test.sh` proves them, the task it is about, replayed from its record, and the
 * saved cases of the agents it changes. The run is a goal whose id is the approval's, so an approval's evaluation is read along
 * `tasks_created_by` (`eval:<approval>...`).
 */

/** What a proposal will be tried on, worked out when it is made: everything that reads the folder, before anything is written. */
export interface ProposalPlan {
  readonly snapshotDigest: Digest;
  readonly commit: string;
  readonly spec: ProposalSpec;
  /** The changed script tools whose `test.sh` is run. */
  readonly proofs: readonly string[];
}

/** The name of the case drawn from the task a proposal is about. It is in the snapshot the proposal is tried on, and in no folder. */
const SOURCE_CASE = { failed: "eval-failed-task", succeeded: "eval-source-task" } as const;

const same = (one: unknown, other: unknown): boolean => Buffer.compare(canonicalJsonBytes((one ?? null) as JsonValue), canonicalJsonBytes((other ?? null) as JsonValue)) === 0;

const canonical = (value: unknown): string => Buffer.from(canonicalJsonBytes((value ?? null) as JsonValue)).toString();

/** The agents whose word says whether work was done well: the checker, and every reviewer and judge a Play names. */
export const judgesOf = (manifest: SnapshotManifest): string[] =>
  [...new Set(["checker", ...Object.values(manifest.plays).flatMap((play) => play.step.flatMap((step) => [step.review_by, step.judge]))])].filter((name): name is string => name !== undefined && manifest.agents[name] !== undefined);

/** Whether a change rewrites an agent of `before`: its definition, or a skill it reads. */
export function rewrites(before: SnapshotManifest, after: SnapshotManifest, name: string): boolean {
  const held = (manifest: SnapshotManifest): string => {
    const { source: _source, overridden: _overridden, replaces: _replaces, ...agent } = (manifest.agents[name] ?? {}) as SnapshotManifest["agents"][string] & { replaces?: string };
    return canonical({ agent, skills: (agent.skills ?? []).map((skill) => manifest.skills?.[skill] ?? null) });
  };
  return held(before) !== held(after);
}
/** The judging agents of `before` that a change rewrites. */
export const judgesChanged = (before: SnapshotManifest, after: SnapshotManifest): string[] => judgesOf(before).filter((name) => rewrites(before, after, name));
/** Whether a change moves what a replay never meets: a step's `sample` and an agent's `started_by`. A trial cannot show their effect, so it proves nothing of them. */
const unmet = (before: SnapshotManifest, after: SnapshotManifest): boolean => {
  const held = (manifest: SnapshotManifest): string => canonical({ samples: Object.entries(manifest.plays).map(([name, play]) => [name, play.step.map((step) => [step.id, step.sample ?? null])]), starters: Object.entries(manifest.agents).map(([name, agent]) => [name, agent.started_by ?? null]) });
  return held(before) !== held(after);
};
/** The planner says what done means where nobody did: a change of it may be proposed, and its trial proves nothing. */
const planning = (before: SnapshotManifest, after: SnapshotManifest): Pick<ProposalSpec, "planner"> => (before.agents["planner"] && rewrites(before, after, "planner") ? { planner: true } : {});

/** The names of `after` whose definition differs from the one in `before`, new ones included. */
const changed = <T>(before: Readonly<Record<string, T>> | undefined, after: Readonly<Record<string, T>> | undefined): string[] =>
  Object.entries(after ?? {}).filter(([name, value]) => !same(before?.[name], value)).map(([name]) => name);

/** What a change of a snapshot reaches: the agents whose definition, tools or skills it changes, the Plays it changes and the tools to prove. */
function reach(before: SnapshotManifest | undefined, after: SnapshotManifest): { agents: Set<string>; plays: Set<string>; proofs: string[] } {
  const tools = changed(before?.tools, after.tools);
  const skills = new Set(changed(before?.skills, after.skills));
  const agents = new Set(changed(before?.agents, after.agents));
  for (const [name, agent] of Object.entries(after.agents)) {
    if (agent.tools.some((tool) => tools.includes(tool)) || (agent.skills ?? []).some((skill) => skills.has(skill))) agents.add(name);
  }
  const proofs = tools.filter((name) => after.tools[name]!.files.some((file) => file.path === "test.sh")).sort();
  return { agents, plays: new Set(changed(before?.plays, after.plays)), proofs };
}

/** Whether a case exercises what a change reaches. */
function exercises(manifest: SnapshotManifest, file: EvaluationFile, reached: ReturnType<typeof reach>): boolean {
  if (file.agent !== undefined) return reached.agents.has(file.agent);
  if (file.play === undefined) return reached.agents.has("planner");
  const steps = manifest.plays[file.play]?.step ?? [];
  return reached.plays.has(file.play) || steps.some((step) => [step.agent, step.review_by, step.judge, ...(Array.isArray(step.candidates) ? step.candidates : [])].some((agent) => agent !== undefined && reached.agents.has(agent)));
}

/**
 * The saved cases to try a change on: those it reaches that were there before it, unchanged, the first few by name. A case the change itself
 * adds does not judge it.
 */
function savedCases(gov: Gov, workspaceId: string, before: { digest: Digest; manifest: SnapshotManifest }, after: SnapshotManifest, reached: ReturnType<typeof reach>): TriedCase[] {
  const held = new Map(before.manifest.memory.filter(isCase).map((entry) => [entry.name, entry.digest]));
  return after.memory.filter((entry) => isCase(entry) && held.get(entry.name) === entry.digest).map((entry) => entry.name).sort()
    .flatMap((name) => {
      const found = caseIn(gov, after, name);
      return found && exercises(after, found.file, reached) ? [found] : [];
    })
    .slice(0, PROPOSAL_CASES)
    .map(({ name, title }): TriedCase => {
      const recorded = baselineOf(gov.db, workspaceId, before.digest, name);
      return { name, title, ...(recorded ? { recorded } : {}) };
    });
}

/** How the task a proposal is about did, as its record says: what its attempts and those under it used. */
function recordOf(gov: Gov, task: TaskRow, kind: "failed" | "succeeded"): ProposalOutcome {
  const used = gov.db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
    SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS tokens, COALESCE(SUM(${COST}), 0) AS micro FROM tree CROSS JOIN usage u ON u.task_id = tree.id`).get(task.id) as { tokens: number; micro: number };
  return {
    state: kind === "failed" ? "failed" : "passed", runs: 1, passed: kind === "failed" ? 0 : 1, tokens: used.tokens, microUsd: used.micro, recorded: true,
    ...(kind === "failed" && task.result ? { why: { kind: "failed" as const, text: task.result.slice(0, 600) } } : {}),
  };
}

/** What a change does to the script tools it touches: which must pass their test, and whose test it rewrites. */
export interface ToolChanges { readonly mustProve: readonly string[]; readonly retested: readonly string[] }
const NO_TOOLS: ToolChanges = { mustProve: [], retested: [] };
const scripts = ({ mustProve, retested }: ToolChanges): Pick<ProposalSpec, "mustProve" | "retested"> => ({ ...(mustProve.length > 0 ? { mustProve } : {}), ...(retested.length > 0 ? { retested } : {}) });

/** A title for people: a step nobody titled is named by its id, read as words. */
const said = (task: Pick<TaskRow, "title" | "step_id">): string => (task.title === task.step_id ? task.title.replace(/[-_]+/gu, " ").replace(/^./u, (first) => first.toUpperCase()) : task.title);

/**
 * A change of the workspace's own files, tried on the task it is about (`source`, left out for a set-up, which is about none) and on the saved
 * cases of what it changes. The source is replayed from a case drawn from its record, which only the snapshot it is tried on holds.
 */
export async function workspaceProposal(gov: Gov, workspaceId: string, source: { readonly task: TaskRow; readonly kind: "failed" | "succeeded"; readonly agent: string | null } | undefined, write: ReadonlyMap<string, Uint8Array>, tools: ToolChanges = NO_TOOLS): Promise<ProposalPlan> {
  const workspace = getWorkspace(gov.db, workspaceId);
  const base = { digest: workspace.snapshotDigest, manifest: manifestOf(gov, workspace.snapshotDigest) };
  const name = source && SOURCE_CASE[source.kind];
  let drawn: Awaited<ReturnType<typeof candidateSnapshot>> | undefined;
  try {
    if (source && name) {
      const draft = new TextEncoder().encode(evaluationDraft(gov, workspace.id, source.task.id));
      drawn = await candidateSnapshot(gov, workspace.slug, { write: new Map([...write, [`memory/${name}.md`, draft]]), remove: [] });
      const found = caseIn(gov, drawn.manifest, name);
      if (!found || (found.file.play === undefined && found.file.agent === undefined && !drawn.manifest.agents["planner"])) drawn = undefined;
    }
  } catch {
    // The record makes no case of this task as the files would be (the change removes what it ran): the saved cases are still tried.
    drawn = undefined;
  }
  const candidate = drawn ?? await candidateSnapshot(gov, workspace.slug, { write, remove: [] });
  const reached = reach(base.manifest, candidate.manifest);
  if (source && source.agent !== null) reached.agents.add(source.agent);
  const tried: TriedCase[] = [
    ...(drawn && source && name ? [{ name, title: said(source.task), source: source.kind, recorded: recordOf(gov, source.task, source.kind) }] : []),
    ...savedCases(gov, workspace.id, base, candidate.manifest, reached),
  ];
  return { snapshotDigest: candidate.snapshotDigest, commit: candidate.commit, spec: { base: base.digest, tried, ...scripts(tools), ...planning(base.manifest, candidate.manifest) }, proofs: Object.keys(candidate.manifest.agents).length > 0 ? reached.proofs : [] };
}

/** A change of the admin workspace's pack sources, tried on the saved cases of what it changes in the packs it touches. */
export async function packProposal(gov: Gov, workspaceId: string, write: ReadonlyMap<string, Uint8Array>, tools: ToolChanges = NO_TOOLS): Promise<ProposalPlan> {
  const workspace = getWorkspace(gov.db, workspaceId);
  const head = await readHead(workspaceDir(gov, workspace.slug));
  const names = [...new Set([...write.keys()].flatMap((path) => /^packs\/([^/]+)\//u.exec(path)?.[1] ?? []))].sort();
  const attempt = (files: Files, packs: readonly string[]): ReturnType<typeof packSnapshot> | Error => {
    try { return packSnapshot(gov, { files, commit: head.commit }, packs); } catch (error) { return error as Error; }
  };
  // A pack the proposal makes was not there before it.
  const there = names.filter((name) => [...head.files.keys()].some((path) => path.startsWith(`packs/${name}/`)));
  const before = there.length > 0 ? attempt(head.files, there) : undefined;
  const after = attempt(new Map([...head.files, ...write]), names);
  const why = (error: Error): string => [error.message, ...((error as { problems?: ReadonlyArray<{ path: string; message: string }> }).problems ?? []).slice(0, 5).map((problem) => `${problem.path}: ${problem.message}`)].join("; ").slice(0, 1000);
  if (after instanceof Error) {
    // Packs that do not load without the change either say nothing of it; else the change breaks them, or makes one that does not load.
    if (!(before instanceof Error)) throw new ToolRefusal(`With this change the packs would not load, so nobody is asked. Correct the files and propose it again: ${why(after)}`);
    return { snapshotDigest: workspace.snapshotDigest, commit: head.commit, spec: { tried: [], ...scripts(tools), unreadable: why(after) }, proofs: [] };
  }
  const base = before === undefined || before instanceof Error ? undefined : { digest: before.snapshotDigest, manifest: before.manifest };
  const reached = reach(base?.manifest, after.manifest);
  const proofs = reached.proofs.filter((tool) => names.includes(after.manifest.tools[tool]!.source));
  return {
    snapshotDigest: after.snapshotDigest, commit: head.commit,
    spec: { ...(base ? { base: base.digest } : {}), tried: base ? savedCases(gov, workspace.id, base, after.manifest, reached) : [], ...scripts(tools), ...(base && (judgesChanged(base.manifest, after.manifest).length > 0 || unmet(base.manifest, after.manifest)) ? { judges: true as const } : {}), ...(base ? planning(base.manifest, after.manifest) : {}) },
    proofs: Object.keys(after.manifest.agents).length > 0 ? proofs : [],
  };
}

/** Starts the run that tries the proposal of an approval, when there is anything to try or to say. */
export function startProposal(gov: Gov, actor: Actor, task: TaskRow, approvalId: string, message: string, plan: ProposalPlan): void {
  const { spec, proofs } = plan;
  if (spec.tried.length === 0 && proofs.length === 0 && spec.unreadable === undefined) return;
  startRun(gov, actor, task.workspace_id, {
    id: approvalId, title: `Evaluation of a proposal: ${message}`, goal: `Try the proposal "${message}" on past work before it is approved: ${proofs.length} tool tests and ${spec.tried.length} cases.`,
    snapshotDigest: plan.snapshotDigest, commit: plan.commit, proofs, spec: { cases: spec.tried.map((one) => one.name), proposal: spec },
  });
  // Starts the cases where there is no tool to test first, and ends a run with nothing to run.
  settle(gov, approvalId);
}

/** The run that tries an approval's proposal. */
const runOf = (gov: Gov, approvalId: string): TaskRow | undefined => gov.db.prepare("SELECT * FROM tasks WHERE id=? AND created_by='eval:' || id").get(approvalId) as TaskRow | undefined;

/** Whether an approval's proposal is still being tried. */
export function isTrying(gov: Gov, approvalId: string): boolean {
  const run = runOf(gov, approvalId);
  return run !== undefined && !TERMINAL.includes(run.state);
}

/** How an approval's proposal did on past work. */
export function proposalEvaluation(gov: Gov, approvalId: string): ProposalEvaluation {
  const run = runOf(gov, approvalId);
  return run ? comparisonOf(gov, run) : { run: null, verdict: "unverified", unverified: "nothing", proofs: [], cases: [], causes: [], cost: null };
}

/** A proposal nobody will decide any more is tried no further: replays cost model calls. */
export function stopProposal(gov: Gov, approvalId: string, actor: Actor): void {
  const run = runOf(gov, approvalId);
  if (!run || TERMINAL.includes(run.state)) return;
  // Whoever decided or expired the approval brings the workspace to rest.
  stopTask(gov, taskOf(gov.db, run.id), actor);
}
