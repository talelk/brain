import { dataOf, OPTIMIZE_PLAY, SET_UP_PLAY, STRATEGY_MIN_GOALS, type Digest, type JsonValue, type AgentLimit, type SnapshotManifest, type StrategyFinding } from "@brain/contracts";
import { modelsAt } from "../attempts/cleared";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { judgesOf } from "../evaluation/proposal";
import { COST, NOISE, REAL_WORK } from "../sql";
import { currentText } from "../tools/fix";
import { hiderOf } from "../tools/hider";
import { BRAINS_OWN } from "../tools/repeats";
import { activeManifest, getWorkspace } from "../workspace/store";
import { measuresOf, runsOf, STATS_DAYS, type Run } from "./stats";

/**
 * What could be done better, found in the record by code alone (docs/model.md, "Improving how work is done"): on a kind of goal with at least
 * ten verified goals, a cheaper model that passes, limits far above use, a finding that comes back, a costly reviewer on a step that always
 * passes, and the same tools in the same order every time. The `optimizer` may propose a change for the first three; a person decides about
 * the others. Nothing here is stored or changes anything.
 */
const DAY_MS = 86_400_000;
/** What bounds a look: the newest ended goals read, and the kinds looked at, those with the most verified goals. */
const GOALS_READ = 1000;
const KINDS_READ = 20;
/** A cheaper model must have had this share accepted at the first check, and no more than ten points less than the model in use. */
const ACCEPTED_ENOUGH = 0.8;
const MAY_LOSE = 0.1;
/** A limit is far above use when it is at least this many times what 95 rounds in 100 use. */
const FAR_ABOVE = 5;
/** A finding comes back when it sent back this many goals of a kind, and a fifth of them. */
const COMES_BACK = 3;
/** A reviewer is costly when it takes this share of what its step costs. */
const COSTLY = 0.3;
const FINDING_SHOWN = 300;

interface Goal { readonly id: string; readonly play: string | null; readonly kindKey: string | null; readonly title: string; readonly snapshot: Digest; readonly verified: number }
interface Kind { readonly key: string; readonly prefix: string; readonly play: string | null; readonly work: string; readonly goals: readonly string[]; readonly verified: readonly string[] }
interface Step { readonly id: string; readonly goal: string; readonly agent: string; readonly stepId: string | null; readonly reviewBy: string | null }

/** The newest ended goals of a workspace that are real work somebody asked for (Brain's upkeep and its own Plays apart), each with whether it is verified; along `tasks_workspace_finished`. */
const ENDED = `SELECT r.id, r.play, r.kind_key AS kindKey, r.title, r.snapshot_digest AS snapshot,
    (r.state = 'done'
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.root_id = r.id AND t.agent IS NOT NULL AND t.result IS NOT 'skipped' AND COALESCE((SELECT c.pass FROM checks c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1), 0) = 0)
      AND NOT EXISTS (SELECT 1 FROM tasks t CROSS JOIN events e ON e.subject = 'task:' || t.id AND e.type = 'task.waived' WHERE t.root_id = r.id)) AS verified
  FROM tasks r INDEXED BY tasks_workspace_finished WHERE r.workspace_id = ? AND r.finished_at_ms >= ? AND r.parent_id IS NULL AND r.state IN ('done', 'failed')
    AND ${REAL_WORK("r.created_by")} AND r.created_by NOT GLOB 'heal:*' AND r.created_by NOT GLOB 'learn:*' AND r.created_by NOT GLOB 'revert:*'
    AND COALESCE(r.play, '') NOT IN ('${SET_UP_PLAY}', '${OPTIMIZE_PLAY}')
  ORDER BY r.finished_at_ms DESC LIMIT ${GOALS_READ}`;

/** Whether whoever asks may be told what a goal says: its words, and what its checks found. */
export type Told = (goal: { readonly root_id: string; readonly snapshot_digest: Digest }) => boolean;
/** What stands for words of a goal that holds more than the asker may be sent. */
export const NOT_TOLD = "[not shown: this goal holds data the model that asks may not be sent]";

/** A kind of goal: its Play whatever the inputs, else the same words, as the newest goal of it that may be told says them. */
function kindsOf(manifest: SnapshotManifest, ended: readonly Goal[], told: (goal: Goal) => boolean): Kind[] {
  const kinds = new Map<string, { play: string | null; prefix: string; work: string; goals: string[]; verified: string[] }>();
  for (const goal of ended) {
    const key = goal.play === null ? goal.kindKey : `play:${goal.play}`;
    if (key === null) continue;
    const titled = goal.play === null ? undefined : manifest.plays[goal.play]?.title;
    const kind = kinds.get(key) ?? kinds.set(key, { play: goal.play, prefix: `${key}/`, work: titled || NOT_TOLD, goals: [], verified: [] }).get(key)!;
    if (kind.work === NOT_TOLD && told(goal)) kind.work = goal.title;
    kind.goals.push(goal.id);
    if (goal.verified === 1) kind.verified.push(goal.id);
  }
  return [...kinds].map(([key, kind]) => ({ key, ...kind })).filter((kind) => kind.verified.length >= STRATEGY_MIN_GOALS)
    .sort((a, b) => b.verified.length - a.verified.length || a.key.localeCompare(b.key)).slice(0, KINDS_READ);
}

const stepsOf = (db: Db, goals: readonly string[]): Step[] =>
  db.prepare("SELECT t.id, t.root_id AS goal, t.agent, t.step_id AS stepId, t.review_by AS reviewBy FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value WHERE t.agent IS NOT NULL").all(JSON.stringify(goals)) as Step[];

/** The value at place ceil(p × n) of the sorted values. */
const at = (values: readonly number[], p: number): number => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] ?? 0;
/** Up to two significant digits, so a proposed limit reads as one a person would set. */
const roundUp = (value: number): number => {
  if (value <= 0) return 0;
  const unit = 10 ** (Math.floor(Math.log10(value)) - 1);
  return Number((Math.ceil(value / unit - 1e-9) * unit).toPrecision(12));
};

/** A cheaper model of the same API whose results of the agent are accepted enough, beside the model that does the agent's work of this kind now. */
function modelFinding(runs: readonly Run[], kind: Kind, providerOf: ReadonlyMap<string, string>): Omit<StrategyFinding, "kind" | "fixable" | "work" | "goals" | "agent"> | undefined {
  const used = new Map<string, number>();
  for (const run of runs) if (run.kind.startsWith(kind.prefix)) used.set(run.model, (used.get(run.model) ?? 0) + 1);
  const current = [...used].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (current === undefined || !providerOf.has(current)) return undefined;
  const now = measuresOf(runs.filter((run) => run.model === current));
  if (now.medianMicroUsd === null) return undefined;
  const better = [...providerOf.keys()].flatMap((model) => {
    if (model === current || providerOf.get(model) !== providerOf.get(current)) return [];
    const measures = measuresOf(runs.filter((run) => run.model === model));
    const enough = measures.samples >= STRATEGY_MIN_GOALS && (measures.acceptance ?? 0) >= Math.max(ACCEPTED_ENOUGH, (now.acceptance ?? 0) - MAY_LOSE);
    return enough && measures.medianMicroUsd !== null && measures.medianMicroUsd < now.medianMicroUsd! ? [{ model, measures }] : [];
  }).sort((a, b) => a.measures.medianMicroUsd! - b.measures.medianMicroUsd!)[0];
  if (!better) return undefined;
  return { current, model: better.model, acceptance: better.measures.acceptance!, beforeMicroUsd: now.medianMicroUsd, afterMicroUsd: better.measures.medianMicroUsd!, cases: better.measures.samples };
}

const ROUNDS = `SELECT SUM(COALESCE(u.input_tokens + u.output_tokens, 0)) AS tokens, SUM(COALESCE(json_extract(a.payload_json, '$.turns'), 0)) AS turns, SUM(COALESCE(${COST}, 0)) AS micro
  FROM json_each(?) j CROSS JOIN attempts a ON a.task_id = j.value LEFT JOIN usage u ON u.attempt_id = a.id WHERE a.agent = ? AND a.kind = 'work' AND a.started_at_ms IS NOT NULL GROUP BY a.task_id, a.round`;

/** The limits of an agent that are far above what its rounds use, whatever kind of goal they worked on, each with what is proposed. */
function limitFinding(db: Db, agent: SnapshotManifest["agents"][string], name: string, tasks: readonly string[]): Omit<StrategyFinding, "kind" | "fixable" | "work" | "goals" | "agent"> | undefined {
  const rounds = db.prepare(ROUNDS).all(JSON.stringify(tasks), name) as Array<{ tokens: number; turns: number; micro: number }>;
  if (rounds.length < STRATEGY_MIN_GOALS) return undefined;
  const measured: ReadonlyArray<readonly [AgentLimit, readonly number[]]> = [["turns", rounds.map((round) => round.turns)], ["tokens", rounds.map((round) => round.tokens)], ["spend_usd", rounds.map((round) => round.micro / 1_000_000)]];
  const limits = measured.flatMap(([limit, values]) => {
    const set = agent.limits[limit];
    const most = Math.max(...values);
    const usual = at(values, 0.95);
    if (set <= 0 || most <= 0 || set < usual * FAR_ABOVE) return [];
    // Room above the most any round used, and above the usual: a limit is to stop a runaway, never ordinary work.
    const after = limit === "spend_usd" ? Math.max(0.05, roundUp(Math.max(most * 1.5, usual * 3))) : Math.max(limit === "turns" ? 10 : 20_000, roundUp(Math.max(most * 1.5, usual * 3)));
    return after < set ? [{ name: limit, before: set, used: limit === "spend_usd" ? Math.ceil(most * 1e6) / 1e6 : most, after }] : [];
  });
  return limits.length > 0 ? { limits, cases: rounds.length } : undefined;
}

const FAILED_CHECKS = `SELECT t.root_id AS goal, t.step_id AS stepId, t.agent, c.findings FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value CROSS JOIN checks c ON c.task_id = t.id WHERE c.pass = 0 AND c.findings != '' ORDER BY c.id`;
/** A finding as it is compared: without case, figures or spacing. */
const sameness = (text: string): string => text.toLowerCase().replace(/\d+/gu, "0").replace(/\s+/gu, " ").trim().slice(0, FINDING_SHOWN);

function checkFindings(db: Db, kind: Kind, manifest: SnapshotManifest, shown: (text: string) => string, told: (goalId: string) => boolean): StrategyFinding[] {
  const found = new Map<string, { stepId: string | null; agent: string | null; text: string | undefined; goals: Set<string> }>();
  for (const row of db.prepare(FAILED_CHECKS).all(JSON.stringify(kind.goals)) as Array<{ goal: string; stepId: string | null; agent: string | null; findings: string }>) {
    const key = `${row.stepId ?? ""}\n${sameness(row.findings)}`;
    const one = found.get(key) ?? found.set(key, { stepId: row.stepId, agent: row.agent, text: undefined, goals: new Set() }).get(key)!;
    // The words are quoted from a goal the asker may be told of; where none is, the finding stands without them and nothing is proposed from it.
    if (one.text === undefined && told(row.goal)) one.text = row.findings;
    one.goals.add(row.goal);
  }
  return [...found.values()].filter((one) => one.goals.size >= COMES_BACK && one.goals.size * 5 >= kind.goals.length).map((one): StrategyFinding => {
    // A step of a Play of the workspace can be told what its checks keep asking for.
    const step = kind.play === null || one.stepId === null ? undefined : manifest.plays[kind.play]?.step.find((spec) => spec.id === one.stepId);
    const text = one.text === undefined ? NOT_TOLD : shown(one.text);
    return {
      kind: "check", fixable: step !== undefined && one.text !== undefined, work: kind.work, goals: kind.verified.length, cases: kind.goals.length, times: one.goals.size,
      text: text.length > FINDING_SHOWN ? `${text.slice(0, FINDING_SHOWN)}…` : text,
      ...(one.agent ? { agent: one.agent } : {}), ...(step ? { play: kind.play!, step: step.id } : {}),
    };
  });
}

const STEP_COST = `SELECT COALESCE(SUM(${COST}), 0) AS micro, COALESCE(SUM(CASE WHEN a.kind = 'check' THEN ${COST} END), 0) AS checks
  FROM json_each(?) j CROSS JOIN attempts a ON a.task_id = j.value JOIN usage u ON u.attempt_id = a.id`;

/** Steps whose reviewer always passed them and takes a good part of what they cost. */
function reviewerFindings(db: Db, kind: Kind, steps: readonly Step[]): StrategyFinding[] {
  if (kind.play === null) return [];
  const verified = new Set(kind.verified);
  const reviewed = new Map<string, { reviewer: string; agent: string; stepId: string; tasks: string[] }>();
  for (const step of steps) {
    if (step.reviewBy === null || step.stepId === null || !verified.has(step.goal)) continue;
    (reviewed.get(step.stepId) ?? reviewed.set(step.stepId, { reviewer: step.reviewBy, agent: step.agent, stepId: step.stepId, tasks: [] }).get(step.stepId)!).tasks.push(step.id);
  }
  return [...reviewed.values()].flatMap((one): StrategyFinding[] => {
    if (one.tasks.length < STRATEGY_MIN_GOALS || db.prepare("SELECT 1 FROM json_each(?) j CROSS JOIN checks c ON c.task_id = j.value WHERE c.pass = 0 LIMIT 1").get(JSON.stringify(one.tasks))) return [];
    const cost = db.prepare(STEP_COST).get(JSON.stringify(one.tasks)) as { micro: number; checks: number };
    return cost.micro > 0 && cost.checks / cost.micro >= COSTLY
      ? [{ kind: "reviewer", fixable: false, work: kind.work, goals: kind.verified.length, cases: one.tasks.length, play: kind.play!, step: one.stepId, agent: one.agent, reviewer: one.reviewer, share: cost.checks / cost.micro }] : [];
  });
}

const CALLS = `SELECT t.root_id AS goal, c.tool FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value CROSS JOIN tool_calls c ON c.task_id = t.id JOIN attempts a ON a.id = c.attempt_id
  WHERE c.outcome = 'succeeded' AND a.kind IN ('work', 'act') ORDER BY t.root_id, c.rowid`;

/** The same tools in the same order in every verified goal of a kind: work that could be a Play step or a tool. */
function sequenceFinding(db: Db, kind: Kind): StrategyFinding[] {
  const calls = new Map<string, string[]>(kind.verified.map((goal) => [goal, []]));
  for (const row of db.prepare(CALLS).all(JSON.stringify(kind.verified)) as Array<{ goal: string; tool: string }>) if (!NOISE.has(row.tool)) calls.get(row.goal)?.push(row.tool);
  const sequences = new Set([...calls.values()].map((tools) => tools.join("\n")));
  const tools = [...calls.values()][0] ?? [];
  return sequences.size === 1 && tools.length >= 2 ? [{ kind: "sequence", fixable: false, work: kind.work, goals: kind.verified.length, cases: kind.verified.length, tools, ...(kind.play ? { play: kind.play } : {}) }] : [];
}

const ORDER: readonly StrategyFinding["kind"][] = ["model", "check", "limits", "reviewer", "sequence"];

/** Each agent's results, read once however many ask in one look: a reading covers up to a thousand tasks. */
function readOnce(gov: Gov, workspaceId: string): (agent: string) => readonly Run[] {
  const read = new Map<string, readonly Run[]>();
  return (agent) => read.get(agent) ?? read.set(agent, runsOf(gov.db, workspaceId, agent, gov.clock.nowMs())).get(agent)!;
}

/** What Brain finds to do better in a workspace as it is now, those the optimizer may change first, in words only of the goals `told` allows. */
export function findingsOf(gov: Gov, workspaceId: string, runs = readOnce(gov, workspaceId), told: Told = () => true): { readonly findings: StrategyFinding[]; readonly kinds: ReadonlyArray<{ readonly work: string; readonly goals: number; readonly verified: number }> } {
  const { db } = gov;
  const manifest = activeManifest(gov, workspaceId);
  const ended = db.prepare(ENDED).all(workspaceId, gov.clock.nowMs() - STATS_DAYS * DAY_MS) as Goal[];
  const byId = new Map(ended.map((goal) => [goal.id, goal]));
  const asked = new Map<string, boolean>();
  const mayTell = (id: string): boolean => asked.get(id) ?? asked.set(id, told({ root_id: id, snapshot_digest: byId.get(id)!.snapshot })).get(id)!;
  const kinds = kindsOf(manifest, ended, (goal) => mayTell(goal.id));
  /** Every step of every verified goal: what a limit must stay above is what any of an agent's work used. */
  const proven = stepsOf(db, ended.filter((goal) => goal.verified === 1).map((goal) => goal.id));
  const hidden = hiderOf(gov);
  // Only a model that may be sent what the workspace holds, and that its own files name, can be put in an agent's route.
  const usable = new Map(modelsAt(gov, workspaceId, manifest, dataOf(manifest), manifest).allowed.filter(() => manifest.models.length > 0).map((model) => [model.name, model.provider]));
  const judges = new Set(judgesOf(manifest));
  const findings: StrategyFinding[] = [];
  /** Each agent is looked at once, on the kind with the most verified goals it works in. */
  const seen = new Set<string>();
  for (const kind of kinds) {
    const steps = stepsOf(db, kind.goals);
    for (const name of [...new Set(steps.map((step) => step.agent))].sort()) {
      const agent = manifest.agents[name];
      if (!agent || seen.has(name) || BRAINS_OWN.includes(name)) continue;
      seen.add(name);
      const base = { work: kind.work, goals: kind.verified.length, agent: name, ...(kind.play ? { play: kind.play } : {}) };
      // Who judges work is an admin's to change.
      const fixable = !judges.has(name);
      const model = agent.routing ? undefined : modelFinding(runs(name), kind, usable);
      if (model) findings.push({ kind: "model", fixable, ...base, ...model });
      const limits = limitFinding(db, agent, name, proven.map((step) => step.id));
      if (limits) findings.push({ kind: "limits", fixable, ...base, ...limits });
    }
    findings.push(...checkFindings(db, kind, manifest, (text) => hidden(workspaceId, text), mayTell), ...reviewerFindings(db, kind, steps), ...sequenceFinding(db, kind));
  }
  findings.sort((a, b) => Number(b.fixable) - Number(a.fixable) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.goals - a.goals);
  return { findings: findings.slice(0, 20), kinds: kinds.map((kind) => ({ work: kind.work, goals: kind.goals.length, verified: kind.verified.length })) };
}

/** The file of the workspace a fixable finding is about, as it is now. */
export const fileOf = (finding: StrategyFinding): string | undefined =>
  (!finding.fixable ? undefined : finding.kind === "check" ? `plays/${finding.play}.toml` : `agents/${finding.agent}/agent.toml`);

/**
 * What `workspace.stats` answers: the kinds of goals with enough verified ones, what was found on them, each agent's results by model, and
 * the files the fixable findings are about. What a past goal said is answered only where the calling attempt's models may be sent it.
 */
export function statsAnswer(gov: Gov, workspaceId: string, told?: Told): JsonValue {
  const runs = readOnce(gov, workspaceId);
  const { findings, kinds } = findingsOf(gov, workspaceId, runs, told);
  const manifest = activeManifest(gov, workspaceId);
  const workspace = getWorkspace(gov.db, workspaceId);
  const routes = Object.keys(manifest.agents).sort().flatMap((agent) => {
    const worked = runs(agent);
    return [...new Set(worked.map((run) => run.model))].sort().map((model) => ({ agent, model, ...measuresOf(worked.filter((run) => run.model === model)) }));
  });
  const files = [...new Set(findings.flatMap((finding) => fileOf(finding) ?? []))].flatMap((path) => { const content = currentText(gov, workspace.slug, manifest, path); return content === undefined ? [] : [{ path, content }]; });
  return { days: STATS_DAYS, minimum: STRATEGY_MIN_GOALS, kinds, findings, routes, files } as unknown as JsonValue;
}
