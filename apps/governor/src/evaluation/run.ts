import {
  BrainError, deliverableName, domainDigest, isEmptyOutcome, keptAs, MAX_REPLAYS, outcomeOf, PLATFORM_PACK, REGRESSION_COST, savingOf, REPLAY_LIVE_TOOLS,
  type Actor, type CaseResult, type CommandInput, type Digest, type Effect, type StepSpec, type EvaluationFile, type EvaluationReport, type JsonValue, type ProposalCase, type ProposalEvaluation, type ProposalOutcome, type ProposalVerdict, type RegressionCause, type ReplayFailure, type ReplayMock, type SnapshotManifest, type TaskNeed, type ToolProof, type VerificationRow, type VerifyItem,
} from "@brain/contracts";
import { parse as parseToml, stringify } from "smol-toml";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { acceptedOfGoal, verificationsOf } from "../tasks/outcome";
import { decideReplan } from "../tasks/replan";
import { newId } from "../ids";
import { attemptOf, json, needOf, payloadOf, replayOf, taskOf, TERMINAL, type AttemptRow, type TaskRow } from "../tasks/rows";
import { ACTIVE_ATTEMPT } from "../tasks/states";
import { createFromPlay, insertTask, queueAttempt, setState, writeOutcome } from "../tasks/store";
import { readArtifact } from "../trust/artifacts";
import { loadWorkspace } from "../workspace/load";
import { releasedDirOf, type Files } from "../workspace/files";
import { readHead } from "../workspace/git";
import { releaseContent, releaseFirst } from "../workspace/pack-content";
import { candidateSnapshot, manifestOf, storeSnapshot, workspaceDir, type WorkspaceRow } from "../workspace/store";
import { isCase, readCase } from "./case";
import { specOf, type ProposalSpec, type RunSpec } from "./results";
import { acceptByRule } from "../trust/accept";
import { COST } from "../sql";

/**
 * Evaluations (docs/model.md, "Evaluation cases"): a run replays cases on a snapshot and, for a pack, runs each script tool's `test.sh`. The
 * run is a goal that holds the report; each replay is a goal of its own (`eval:<run>:<case>`), run as any goal is, except that its tool calls
 * are answered from the case's recordings, it asks no person, and its end is scored against what the case expects.
 */
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const PLANNER = "planner";

interface Chosen { readonly name: string; readonly title: string; readonly file: EvaluationFile }
export interface Prepared {
  readonly snapshotDigest: Digest; readonly commit: string;
  readonly pack?: string; readonly contentDigest?: Digest;
  readonly cases: readonly Chosen[];
  /** The script tools whose `test.sh` the run proves. */
  readonly proofs: readonly string[];
}

/** The case an entry of a snapshot holds. */
export function caseIn(gov: Gov, manifest: SnapshotManifest, name: string): Chosen | undefined {
  const entry = manifest.memory.find((one) => one.name === name && isCase(one));
  if (!entry) return undefined;
  const read = readCase(decode(readArtifact(gov, entry.digest)));
  return "file" in read ? { name, title: entry.title, file: read.file } : undefined;
}

/**
 * Packs as a folder of the admin workspace holds them (`head`: as committed, or as a proposal would make it), with the releases of what they
 * require, in a workspace that has nothing but those packs: the admin workspace's models, projects, limits and data level, and none of its own files,
 * which would replace a pack's.
 */
export function packSnapshot(gov: Gov, head: { readonly files: Files; readonly commit: string }, names: readonly string[]): { readonly snapshotDigest: Digest; readonly commit: string; readonly contentDigest: Digest; readonly manifest: SnapshotManifest } {
  const contents = names.map((name) => {
    const prefix = `packs/${name}/`;
    const working: Files = new Map([...head.files].filter(([path]) => path.startsWith(prefix)).map(([path, bytes]) => [path.slice(prefix.length), bytes] as const));
    const content = releaseContent(gov, name, working);
    if (content.unreleased.length > 0) throw releaseFirst(name, content.unreleased, "it is not tested either");
    return { name, content };
  });
  const brain = parseToml(decode(head.files.get("brain.toml") ?? new Uint8Array()));
  const kept = Object.fromEntries(["timezone", "limits", "model", "project", "runner_domain", "retention", "cleanup", "data"].flatMap((key) => (brain[key] === undefined ? [] : [[key, brain[key]]])));
  const platform = contents.some(({ name, content }) => name === PLATFORM_PACK || content.manifest.requires.some((ref) => ref.startsWith(PLATFORM_PACK)));
  const title = `Test of ${names.join(", ")}`;
  const files: Files = new Map([["brain.toml", encode(stringify({ name: title.slice(0, 60), ...(platform ? { platform: "admin" } : {}), packs: [...names], healing: { mode: "off" }, learning: { mode: "off" }, ...kept }))]]);
  const loaded = loadWorkspace(files, gov.packsDir, releasedDirOf(gov.dataDir), new Map(contents.map(({ name, content }) => [name, content.files])));
  if (!loaded.manifest) throw new BrainError("INVALID_WORKSPACE", `${names.join(", ")} would not be a valid pack as it is, so it was not tested`, loaded.problems);
  return { snapshotDigest: storeSnapshot(gov, { ...loaded, manifest: loaded.manifest }), commit: head.commit, contentDigest: (contents[0] as (typeof contents)[number]).content.digest, manifest: loaded.manifest };
}

/** What an evaluation will run, with the snapshot it runs on stored: everything that reads the folder, before anything is written. */
export async function prepareEvaluation(gov: Gov, workspace: WorkspaceRow, evaluate: NonNullable<CommandInput<"task.create">["evaluate"]>): Promise<Prepared> {
  let on: Omit<Prepared, "cases" | "proofs"> & { manifest: SnapshotManifest };
  let names: readonly string[];
  let proofs: string[] = [];
  if (evaluate.pack !== undefined) {
    if (manifestOf(gov, workspace.snapshotDigest).platform !== "admin") throw new BrainError("FORBIDDEN", "Only the admin workspace tests packs");
    on = { ...packSnapshot(gov, await readHead(workspaceDir(gov, workspace.slug)), [evaluate.pack]), pack: evaluate.pack };
    names = on.manifest.memory.filter((entry) => entry.source === evaluate.pack && isCase(entry)).map((entry) => entry.name);
    proofs = Object.entries(on.manifest.tools).filter(([, tool]) => tool.source === evaluate.pack && tool.files.some((file) => file.path === "test.sh")).map(([tool]) => tool).sort();
    if (proofs.length > 0 && Object.keys(on.manifest.agents).length === 0) throw new BrainError("CONFLICT", `${evaluate.pack} has no agent, and requires no pack that has one, to run its tools' tests as`);
  } else {
    const change = evaluate.candidate;
    if (change) on = await candidateSnapshot(gov, workspace.slug, { write: new Map(change.files.map((file) => [file.path, encode(file.content)] as const)), remove: change.remove });
    else {
      on = { snapshotDigest: workspace.snapshotDigest, commit: (await readHead(workspaceDir(gov, workspace.slug))).commit, manifest: manifestOf(gov, workspace.snapshotDigest) };
    }
    names = [...new Set(evaluate.cases)];
  }
  const cases = names.map((name) => {
    const found = caseIn(gov, on.manifest, name);
    if (!found) throw new BrainError("NOT_FOUND", `There is no evaluation case ${name}`);
    if (found.file.play === undefined && found.file.agent === undefined && !on.manifest.agents[PLANNER]) throw new BrainError("CONFLICT", `The case ${name} is planned, and there is no planner agent`);
    return found;
  });
  const replays = cases.reduce((sum, one) => sum + one.file.repeat, 0);
  if (replays > MAX_REPLAYS) throw new BrainError("INVALID_INPUT", `An evaluation replays at most ${MAX_REPLAYS} runs: these cases are ${replays}`);
  if (cases.length + proofs.length === 0) throw new BrainError("CONFLICT", evaluate.pack === undefined ? "There is nothing to evaluate" : `${evaluate.pack} has no script tool and no evaluation case: there is nothing to test`);
  const { manifest: _manifest, ...rest } = on;
  return { ...rest, cases, proofs };
}

/** A replay gives way to real work in the queue. */
const low = (gov: Gov, task: TaskRow, actor: Actor): void => void append(gov.db, { type: "task.steered", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { priority: "low", paused: false, title: task.title }, actor });

/** Makes the goal that holds a run's report, and records what it runs. `proofs` are queued; its replays are `startCases`. */
export function startRun(gov: Gov, actor: Actor, workspaceId: string, run: { readonly id: string; readonly title: string; readonly goal: string; readonly snapshotDigest: Digest; readonly commit: string; readonly spec: RunSpec; readonly proofs: readonly string[] }): TaskRow {
  const { db } = gov;
  const manifest = manifestOf(gov, run.snapshotDigest);
  // A candidate is a snapshot of no commit of its own: what reads a task's commit finds the one it was made on.
  const remember = (digest: Digest): void => void db.prepare("INSERT OR IGNORE INTO snapshots(workspace_id, digest, commit_sha, created_at_ms) VALUES (?,?,?,?)").run(workspaceId, digest, run.commit, gov.clock.nowMs());
  remember(run.snapshotDigest);
  if (run.spec.proposal?.base !== undefined) remember(run.spec.proposal.base);
  const { id, spec, proofs } = run;
  const made = insertTask(gov, actor, {
    id, workspaceId, parent: null, snapshotDigest: run.snapshotDigest, title: run.title.slice(0, 200), goal: run.goal, agent: null, state: "running", createdBy: `eval:${id}`,
    inputs: { evaluation: spec as unknown as JsonValue },
  });
  low(gov, made, actor);
  append(db, { type: "eval.started", workspaceId, subject: `task:${id}`, payload: { run: id, snapshot: run.snapshotDigest, ...(spec.pack !== undefined ? { pack: spec.pack, contentDigest: spec.contentDigest as string } : {}), ...(spec.proposal ? { proposal: true } : {}), cases: [...spec.cases], proofs: [...proofs] }, actor });
  // A tool's test is a verification that calls no model; it runs as an agent only so that a runner of the right trust domain takes it.
  const prover = manifest.agents["checker"] ? "checker" : Object.keys(manifest.agents)[0];
  for (const tool of proofs) queueAttempt(gov, { task: made, kind: "check", agent: prover as string, payload: { verify: { items: [{ kind: "proof", name: tool, tool }], files: [] } } });
  return made;
}

/**
 * Starts the replays of a run: each case on the run's snapshot, and, for a proposal, each case the record says nothing of on the snapshot
 * without the change too (`eval:<run>:<case>:base`). Returns how many it started.
 */
function startCases(gov: Gov, actor: Actor, run: TaskRow, plan: (goal: TaskRow) => void): number {
  const spec = specOf(run);
  const sides = [
    ...spec.cases.map((name) => ({ name, snapshot: run.snapshot_digest, createdBy: `eval:${run.id}:${name}` })),
    ...(spec.proposal?.base === undefined ? [] : spec.proposal.tried.filter((one) => one.recorded === undefined).map((one) => ({ name: one.name, snapshot: spec.proposal!.base as Digest, createdBy: `eval:${run.id}:${one.name}:base` }))),
  ];
  let started = 0;
  for (const side of sides) {
    const found = caseIn(gov, manifestOf(gov, side.snapshot), side.name);
    if (found) for (let at = 0; at < found.file.repeat; at += 1, started += 1) startReplay(gov, actor, run, found, side, plan);
  }
  return started;
}

/** Makes the goal of a run, one goal for each replay of each case, and the check attempts that prove the tools. `plan` queues the planner. */
export function startEvaluation(gov: Gov, actor: Actor, workspaceId: string, prepared: Prepared, plan: (goal: TaskRow) => void): TaskRow {
  const id = newId("t");
  const names = prepared.cases.map((one) => one.name);
  const title = prepared.pack !== undefined ? `Test of the pack ${prepared.pack}` : names.length === 1 ? `Evaluation: ${prepared.cases[0]!.title}` : `Evaluation: ${names.length} cases`;
  const goal = prepared.pack !== undefined ? `Test the pack ${prepared.pack}: ${prepared.proofs.length} tool tests and ${names.length} evaluation cases.` : `Replay ${names.join(", ")}.`;
  const run = startRun(gov, actor, workspaceId, {
    id, title, goal, snapshotDigest: prepared.snapshotDigest, commit: prepared.commit, proofs: prepared.proofs,
    spec: { ...(prepared.pack !== undefined ? { pack: prepared.pack, contentDigest: prepared.contentDigest as Digest } : {}), cases: names },
  });
  startCases(gov, actor, run, plan);
  return run;
}

function startReplay(gov: Gov, actor: Actor, run: TaskRow, { title, file }: Chosen, side: { readonly snapshot: Digest; readonly createdBy: string }, plan: (goal: TaskRow) => void): void {
  const { createdBy } = side;
  const { acceptance, constraints, deliverables } = file.expect;
  const expected = outcomeOf({ acceptance, constraints, deliverables });
  const outcome = isEmptyOutcome(expected) ? undefined : expected;
  const common = { workspaceId: run.workspace_id, snapshotDigest: side.snapshot, title: `Replay: ${title}`.slice(0, 200), createdBy };
  if (file.play !== undefined) {
    low(gov, createFromPlay(gov, actor, { ...common, play: file.play, inputs: file.inputs as Record<string, JsonValue>, outcome }), actor);
    return;
  }
  // Which step an agent's replay is of is kept on its goal, which is no goal of a Play: `stepOf` reads it.
  const goal = insertTask(gov, actor, { ...common, parent: null, goal: file.goal as string, agent: null, state: "running", ...(file.step && replayedStep(manifestOf(gov, side.snapshot), file) ? { inputs: { replayedStep: file.step } } : {}) });
  low(gov, goal, actor);
  if (outcome) writeOutcome(gov, actor, goal, outcome);
  if (file.agent === undefined) return plan(goal);
  // One agent's work is a goal of one task, so that it is checked as a task and then as a goal.
  const step = replayedStep(manifestOf(gov, side.snapshot), file);
  insertTask(gov, actor, { workspaceId: run.workspace_id, parent: goal, snapshotDigest: side.snapshot, title, goal: file.goal as string, agent: file.agent, state: "waiting", createdBy, ...(step ? { step } : {}) });
}

/** The case a task of a replay runs, as its snapshot holds it. */
function caseOf(gov: Gov, task: Pick<TaskRow, "created_by" | "snapshot_digest">): EvaluationFile | undefined {
  const name = replayOf(task)?.name;
  return name === undefined ? undefined : caseIn(gov, manifestOf(gov, task.snapshot_digest), name)?.file;
}

/** The commits a replay's case, or a goal started with `commits`, pins its projects to (docs/model.md, "Evaluation cases"); none for any other goal. */
export const pinsOf = (gov: Gov, root: TaskRow): Readonly<Record<string, string>> =>
  caseOf(gov, root)?.commits ?? (root.play === null ? json<{ commits?: Record<string, string> }>(root.inputs_json)?.commits : undefined) ?? {};

/**
 * The step an agent's case was drawn from, as a snapshot holds it: who reviews it, in how many rounds, to what score, and the fields its
 * answer is to have. What it verifies is the case's own `[expect]`.
 */
function replayedStep(manifest: SnapshotManifest, file: EvaluationFile): StepSpec | undefined {
  const step = file.step && manifest.plays[file.step.play]?.step.find((one) => one.id === file.step!.id);
  if (!step || (step.agent !== undefined && step.agent !== file.agent)) return undefined;
  const { review_by: reviewer, target_score: score, max_rounds: rounds, outputs } = step;
  return { id: step.id, agent: file.agent as string, ...(reviewer !== undefined && manifest.agents[reviewer] ? { review_by: reviewer } : {}), ...(score !== undefined ? { target_score: score } : {}), ...(rounds !== undefined ? { max_rounds: rounds } : {}), ...(outputs ? { outputs } : {}) } as StepSpec;
}

/** The recordings the attempts of a replay are answered from; undefined for any other task, whose calls are made. */
export function mocksOf(gov: Gov, task: TaskRow): ReplayMock[] | undefined {
  if (replayOf(task)?.name === undefined) return undefined;
  return (caseOf(gov, task)?.recorded ?? []).map((one) => ({ tool: one.tool, input: JSON.parse(one.input) as JsonValue, output: JSON.parse(one.output) as JsonValue, outcome: one.outcome }));
}

/** The commands and tools a case expects to pass on what a replay left. Files are looked up by the score itself. */
const expectedItems = (file: EvaluationFile): VerifyItem[] => file.expect.verify.flatMap((entry): VerifyItem[] => {
  if (entry.command !== undefined) return [{ kind: "command", name: entry.project === undefined ? entry.command : `${entry.project}: ${entry.command}`, command: entry.command, ...(entry.project === undefined ? {} : { project: entry.project }) }];
  if (entry.tool !== undefined) return [{ kind: "tool", name: entry.tool, tool: entry.tool, input: (entry.with ?? {}) as JsonValue, ...(entry.expect === undefined ? {} : { expect: entry.expect }) }];
  return [];
});

/** The attempt that ran what a case expects of a goal, the latest. */
const expectation = (gov: Gov, goalId: string): AttemptRow | undefined =>
  gov.db.prepare("SELECT * FROM attempts WHERE task_id=? AND json_type(payload_json, '$.expect') IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(goalId) as AttemptRow | undefined;

/**
 * Called when the tasks of a replay's goal are done: what the case expects to be proved by code is run on what they left, before the goal
 * goes on to its own check. `wait`: it is queued or running; `queued`: it was queued now.
 */
export function verifyExpected(gov: Gov, goal: TaskRow): "queued" | "wait" | "over" {
  const file = goal.parent_id === null ? caseOf(gov, goal) : undefined;
  const items = file ? expectedItems(file) : [];
  if (items.length === 0) return "over";
  const asked = expectation(gov, goal.id);
  if (asked) return asked.state === "queued" || asked.state === "offered" || asked.state === "running" ? "wait" : "over";
  const accepted = acceptedOfGoal(gov.db, goal.id);
  const last = accepted.at(-1);
  const agent = last !== undefined ? attemptOf(gov.db, last).agent : Object.keys(manifestOf(gov, goal.snapshot_digest).agents)[0];
  queueAttempt(gov, { task: goal, kind: "check", agent: agent as string, payload: { review: accepted, expect: true, verify: { items, files: [] } } });
  return "queued";
}

// --- a replay asks no person ---

const said = (gov: Gov, task: TaskRow, need: TaskNeed): ReplayFailure => {
  if (need.kind === "answer") return { kind: "asked", text: need.question };
  if (need.kind === "check") {
    // What code could not prove is named as it is, so that it reads in every language.
    const latest = gov.db.prepare("SELECT by_id FROM checks WHERE task_id=? ORDER BY id DESC LIMIT 1").get(task.id) as { by_id: string } | undefined;
    const missing = latest?.by_id === "brain" ? (verificationsOf(gov.db, task.id).filter((one) => one.taskId === task.id).at(-1)?.rows ?? []).filter((row) => !row.pass).map((row) => row.name) : [];
    return missing.length > 0 ? { kind: "verification", text: missing.join(", ") } : { kind: "failed", text: need.findings };
  }
  if (need.kind === "checkpoint") return { kind: "failed", text: need.summary };
  return { kind: "asked", text: need.kind };
};

/** Ends a replay as failed: why is on record for its report, and `result` is what its goal ends with, in the record's words. */
function giveUp(gov: Gov, goal: TaskRow, why: ReplayFailure, result: string, stop: (gov: Gov, task: TaskRow, actor: Actor) => number): void {
  append(gov.db, { type: "eval.gave_up", workspaceId: goal.workspace_id, subject: `task:${goal.id}`, payload: { ...why } as JsonValue, actor: SYSTEM });
  stop(gov, goal, SYSTEM);
  setState(gov, taskOf(gov.db, goal.id), "failed", { result });
}

/**
 * Brings the replays among these goals to rest: where a person would only have allowed what comes next (a plan, a sign-off) it goes on,
 * anything else a person would be asked ends the replay as failed, and a run among them whose replays and tool tests have all ended is
 * scored. `goals` holds a run together with its replays, which count against its budget. True when something changed.
 */
export function settleReplays(gov: Gov, goals: readonly string[], stop: (gov: Gov, task: TaskRow, actor: Actor) => number, plan: (goal: TaskRow) => void): boolean {
  const { db } = gov;
  let changed = false;
  const named = JSON.stringify(goals);
  const waiting = db.prepare("SELECT t.id FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value WHERE t.state='needs_you' AND t.created_by >= 'eval:' AND t.created_by < 'eval;' ORDER BY t.rowid").all(named) as Array<{ id: string }>;
  for (const { id } of waiting) {
    const task = taskOf(db, id);
    const need = needOf(task);
    if (!need) continue;
    const goal = taskOf(db, task.root_id);
    if (TERMINAL.includes(goal.state)) continue;
    if (need.kind === "confirm-plan") {
      if (need.replan) decideReplan(gov, task, need.replan, false, "Brain", SYSTEM);
      else setState(gov, task, "running");
    } else if (need.kind === "sign-off") setState(gov, task, "done");
    // The goal says which task broke; the replay ends with what that one ended with.
    else if (need.kind === "failed-subtask") {
      const text = taskOf(db, need.taskId).result ?? "";
      giveUp(gov, goal, { kind: "failed", text }, text, stop);
    } else {
      const why = said(gov, task, need);
      giveUp(gov, goal, why, need.kind === "check" ? need.findings : why.kind === "asked" ? `A replay asks no person, and this one would have: ${why.text ?? need.kind}` : (why.text ?? ""), stop);
    }
    changed = true;
  }
  const runs = db.prepare("SELECT t.* FROM json_each(?) j CROSS JOIN tasks t ON t.id = j.value WHERE t.state IN ('waiting','ready','running','needs_you') AND t.created_by = 'eval:' || t.id ORDER BY t.rowid").all(named) as TaskRow[];
  for (const run of runs) {
    if (run.state !== "running" || db.prepare(`SELECT 1 FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} LIMIT 1`).get(run.id)) continue;
    const replays = replaysOf(gov, run.id);
    if (replays.some((goal) => !TERMINAL.includes(goal.state))) continue;
    // A proposal is proved by code first: its cases, which cost model calls, are replayed only once every tool test passed. A test that was
    // skipped holds them back only where the change needs it to pass.
    const spec = specOf(run);
    const proved = spec.proposal !== undefined && replays.length === 0 && proofsOf(gov, run).every((proof) => proof.state === "passed" || (proof.state === "skipped" && !spec.proposal?.mustProve?.includes(proof.tool)));
    if (!proved || startCases(gov, SYSTEM, run, plan) === 0) finish(gov, run);
    changed = true;
  }
  return changed;
}

/** The goals that replay a run's cases, or one case of it, in the order they were made. Read along `tasks_created_by`. */
export const replaysOf = (gov: Gov, runId: string, name?: string): TaskRow[] =>
  gov.db.prepare("SELECT * FROM tasks INDEXED BY tasks_created_by WHERE created_by >= ? AND created_by < ? AND parent_id IS NULL ORDER BY rowid")
    // `;` is the character after `:`: every case of the run; a space comes before every character a name has.
    .all(...(name === undefined ? [`eval:${runId}:`, `eval:${runId};`] : [`eval:${runId}:${name}`, `eval:${runId}:${name} `])) as TaskRow[];

// --- the score ---

function verificationFailure(gov: Gov, goal: TaskRow, file: EvaluationFile): ReplayFailure | undefined {
  const files = file.expect.verify.flatMap((entry) => (entry.file === undefined ? [] : [deliverableName(entry.file)]));
  const missing: string[] = [];
  if (files.length > 0) {
    const kept = (gov.db.prepare("SELECT l.name FROM artifact_links l WHERE l.attempt_id IN (SELECT value FROM json_each(?)) AND l.kind='output'").all(JSON.stringify(acceptedOfGoal(gov.db, goal.id))) as Array<{ name: string }>).map((row) => row.name);
    missing.push(...files.filter((name) => keptAs(name, kept) === undefined));
  }
  if (expectedItems(file).length > 0) {
    const ran = expectation(gov, goal.id);
    if (ran?.state !== "succeeded") return { kind: "unverified" };
    missing.push(...(json<{ verification?: VerificationRow[] }>(ran.output_json)?.verification ?? []).filter((row) => !row.pass).map((row) => row.name));
  }
  return missing.length > 0 ? { kind: "verification", text: missing.join(", ") } : undefined;
}

function scoreOf(gov: Gov, goal: TaskRow, file: EvaluationFile | undefined): { state: "running" | "passed" | "failed"; why?: ReplayFailure; tokens: number; microUsd: number; unmatched: number; effects: number } {
  const { db } = gov;
  const usage = db.prepare(`SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS tokens, COALESCE(SUM(${COST}), 0) AS micro FROM tasks t JOIN usage u ON u.task_id = t.id WHERE t.root_id=?`).get(goal.id) as { tokens: number; micro: number };
  const recorded = new Set((file?.recorded ?? []).map((one) => `${one.tool} ${domainDigest("brain:tool-input:v1", JSON.parse(one.input) as JsonValue)}`));
  const unanswered = (db.prepare("SELECT c.tool, c.effect, c.input_digest AS digest FROM tasks t JOIN tool_calls c ON c.task_id = t.id WHERE t.root_id=?").all(goal.id) as Array<{ tool: string; effect: Effect; digest: string }>)
    .filter((call) => !REPLAY_LIVE_TOOLS.includes(call.tool) && !recorded.has(`${call.tool} ${call.digest}`));
  const used = { tokens: usage.tokens, microUsd: usage.micro, unmatched: unanswered.length, effects: unanswered.filter((call) => call.effect !== "read").length };
  const failed = (why: ReplayFailure) => ({ state: "failed" as const, why, ...used });
  if (!TERMINAL.includes(goal.state)) return { state: "running", ...used };
  const gave = db.prepare("SELECT payload_json AS payload FROM events WHERE subject=? AND type='eval.gave_up' ORDER BY seq DESC LIMIT 1").get(`task:${goal.id}`) as { payload: string } | undefined;
  if (gave) return failed(JSON.parse(gave.payload) as ReplayFailure);
  if (goal.state !== "done") return failed({ kind: goal.state as "failed" | "stopped", ...(goal.result ? { text: goal.result } : {}) });
  if (!file) return failed({ kind: "unverified" });
  const wrong = verificationFailure(gov, goal, file);
  if (wrong) return failed(wrong);
  if (file.expect.max_tokens > 0 && usage.tokens > file.expect.max_tokens) return failed({ kind: "tokens", used: usage.tokens, max: file.expect.max_tokens });
  const max = Math.round(file.expect.max_usd * 1_000_000);
  if (max > 0 && usage.micro > max) return failed({ kind: "cost", used: usage.micro, max });
  return { state: "passed", ...used };
}

/** The test of each tool of a run: the latest attempt that proves it says how it went. `leaveStopped`: a test a person's stop ended says nothing. */
function proofsOf(gov: Gov, run: TaskRow, leaveStopped = false): ToolProof[] {
  const latest = new Map<string, AttemptRow>();
  for (const attempt of gov.db.prepare("SELECT * FROM attempts WHERE task_id=? ORDER BY rowid").all(run.id) as AttemptRow[]) {
    const item = payloadOf(attempt).verify?.items[0];
    if (item?.kind === "proof") latest.set(item.tool, attempt);
  }
  return [...latest].filter(([, attempt]) => !leaveStopped || attempt.state !== "stopped").map(([tool, attempt]): ToolProof => {
    if (attempt.state === "queued" || attempt.state === "offered" || attempt.state === "running") return { tool, state: "running" };
    const row = json<{ verification?: VerificationRow[] }>(attempt.output_json)?.verification?.[0];
    const tail = row?.tail ?? (attempt.state === "succeeded" ? undefined : json<{ detail?: string }>(attempt.failure_json)?.detail);
    const state = attempt.state !== "succeeded" ? "failed" as const : row?.pass === true ? "passed" as const : row?.skipped === true ? "skipped" as const : "failed" as const;
    return { tool, state, ...(tail ? { tail } : {}) };
  });
}

/** A run as it stands, from its tool tests and its replays. */
export function reportOf(gov: Gov, run: TaskRow): EvaluationReport {
  const spec = specOf(run);
  const manifest = manifestOf(gov, run.snapshot_digest);
  const proofs = proofsOf(gov, run);
  const cases = spec.cases.map((name): CaseResult => {
    const found = caseIn(gov, manifest, name);
    const goals = replaysOf(gov, run.id, name).map((goal) => ({ taskId: goal.id, ...scoreOf(gov, goal, found?.file) }));
    const sum = (key: "tokens" | "microUsd" | "unmatched"): number => goals.reduce((total, goal) => total + goal[key], 0);
    return {
      name, title: found?.title ?? name, runs: goals.length, passed: goals.filter((goal) => goal.state === "passed").length, failed: goals.filter((goal) => goal.state === "failed").length,
      tokens: sum("tokens"), microUsd: sum("microUsd"), unmatched: sum("unmatched"), goals: goals.map(({ taskId, state, why }) => ({ taskId, state, ...(why ? { why } : {}) })),
    };
  });
  const passed = proofs.filter((proof) => proof.state === "passed").length + cases.filter((one) => one.runs > 0 && one.passed === one.runs).length;
  const failed = proofs.filter((proof) => proof.state === "failed").length + cases.filter((one) => one.failed > 0).length;
  const running = proofs.some((proof) => proof.state === "running") || cases.some((one) => one.goals.some((goal) => goal.state === "running"));
  const state = run.state === "stopped" ? "stopped" : running || !TERMINAL.includes(run.state) ? "running" : failed > 0 ? "failed" : "passed";
  const total = (key: "tokens" | "microUsd" | "unmatched"): number => cases.reduce((sum, one) => sum + one[key], 0);
  return { run: run.id, ...(spec.pack !== undefined ? { pack: spec.pack } : {}), state, proofs, cases, passed, failed, tokens: total("tokens"), microUsd: total("microUsd"), unmatched: total("unmatched"), ...(spec.proposal ? { comparison: comparisonOf(gov, run) } : {}) };
}

// --- a proposal, without its change and with it ---

/** The replays of one side of a case, as one outcome; null when none was started, or a person's stop ended them. */
function sideOf(gov: Gov, run: TaskRow, goals: readonly TaskRow[], file: EvaluationFile | undefined): ProposalOutcome | null {
  const scored = goals.map((goal) => scoreOf(gov, goal, file)).filter((one) => !(run.state === "stopped" && one.why?.kind === "stopped"));
  if (scored.length === 0) return null;
  const passed = scored.filter((one) => one.state === "passed").length;
  const why = scored.find((one) => one.why)?.why;
  const state = scored.some((one) => one.state === "running") ? "running" : passed === scored.length ? "passed" : "failed";
  const effects = scored.reduce((sum, one) => sum + one.effects, 0);
  return { state, runs: scored.length, passed, tokens: scored.reduce((sum, one) => sum + one.tokens, 0), microUsd: scored.reduce((sum, one) => sum + one.microUsd, 0), ...(effects > 0 ? { unmatched: effects } : {}), ...(why ? { why } : {}) };
}

type Pair = ProposalCase & { readonly before: ProposalOutcome; readonly after: ProposalOutcome };
/** What one run of a side used. */
const perRun = (side: ProposalOutcome, key: "microUsd" | "tokens"): number => side[key] / Math.max(1, side.runs);
const unitOf = (pairs: readonly Pair[]): "usd" | "tokens" => (pairs.length > 0 && pairs.every((one) => one.before.microUsd > 0 && one.after.microUsd > 0) ? "usd" : "tokens");
/** What the pairs used on each side, a run of each. */
function costOf(pairs: readonly Pair[]): ProposalEvaluation["cost"] {
  if (pairs.length === 0) return null;
  const unit = unitOf(pairs);
  const sum = (side: "before" | "after"): number => Math.round(pairs.reduce((total, one) => total + perRun(one[side], unit === "usd" ? "microUsd" : "tokens"), 0));
  return { unit, before: sum("before"), after: sum("after") };
}
const dearer = (cost: ProposalEvaluation["cost"]): boolean => cost !== null && cost.before > 0 && cost.after > cost.before * REGRESSION_COST;

/**
 * How a proposal did on past work (docs/model.md, "A proposal is tried before it is approved"). It did worse when a case that passed fails,
 * a tool's test fails, the change rewrites the test that judges it, or a case that did as well, or those cases
 * together, cost a quarter more. A pass that rests on a call no recording answered says nothing, and the record of a failed task, with all
 * its retries, is no measure of cost.
 */
export function comparisonOf(gov: Gov, run: TaskRow): ProposalEvaluation {
  const spec = specOf(run);
  const proposal = spec.proposal as ProposalSpec;
  const after = manifestOf(gov, run.snapshot_digest);
  const before = proposal.base === undefined ? undefined : manifestOf(gov, proposal.base);
  const baseReplays = (name: string): TaskRow[] => gov.db.prepare("SELECT * FROM tasks INDEXED BY tasks_created_by WHERE created_by=? AND parent_id IS NULL ORDER BY rowid").all(`eval:${run.id}:${name}:base`) as TaskRow[];
  const cases = proposal.tried.map((one): ProposalCase => ({
    name: one.name, title: one.title, ...(one.source ? { source: one.source } : {}),
    before: one.recorded ?? sideOf(gov, run, baseReplays(one.name), before && caseIn(gov, before, one.name)?.file),
    after: sideOf(gov, run, replaysOf(gov, run.id, one.name), caseIn(gov, after, one.name)?.file),
  }));
  const proofs = proofsOf(gov, run, true);
  const tried = cases.filter((one): one is Pair => one.before !== null && one.after !== null && one.before.state !== "running" && one.after.state !== "running");
  const both = tried.filter((one) => !(one.after.state === "passed" && (one.after.unmatched ?? 0) > 0));
  // The record of a failed task is real work with every attempt and retry: no replay is measured against it. A success the proposal learns
  // from ran once, at the first try.
  const measured = both.filter((one) => !(one.source === "failed" && one.before.recorded));
  // Work that failed before and passes now did more: its cost is no regression.
  const alike = measured.filter((one) => one.before.state === one.after.state);
  const improved = both.some((one) => one.before.state === "failed" && one.after.state === "passed");
  const causes: RegressionCause[] = [];
  if (proofs.some((proof) => proof.state === "failed")) causes.push("proof");
  if (both.some((one) => one.before.state === "passed" && one.after.state === "failed")) causes.push("case");
  if (alike.some((one) => dearer(costOf([one]))) || dearer(costOf(alike))) causes.push("cost");
  if ((proposal.retested?.length ?? 0) > 0) causes.push("test");
  const ended = TERMINAL.includes(run.state);
  const unverified = run.state === "stopped" ? "stopped" as const : proposal.unreadable !== undefined ? "unreadable" as const
    : proposal.judges ? "judge" as const : proposal.planner ? "planner" as const : tried.length > both.length && !improved ? "unmatched" as const : both.length === 0 && proofs.every((proof) => proof.state !== "passed") && !proofs.some((proof) => proof.state === "failed") ? "nothing" as const : undefined;
  const verdict: ProposalVerdict = !ended ? "running" : causes.length > 0 ? "regressed" : unverified ? "unverified" : improved ? "improved" : "unchanged";
  const cost = costOf(measured);
  const detail = proposal.unreadable;
  // A test that failed, or one a changed script needs that never passed (stopped, or never run): either keeps the change from being approved.
  const passed = new Set(proofsOf(gov, run).filter((proof) => proof.state === "passed").map((proof) => proof.tool));
  const blocked = ended ? [...new Set([...proofs.filter((proof) => proof.state === "failed").map((proof) => proof.tool), ...(proposal.mustProve ?? []).filter((tool) => !passed.has(tool))])] : [];
  return { run: run.id, verdict, proofs, cases, causes: ended ? causes : [], ...(blocked.length > 0 ? { blocked } : {}), ...(ended && verdict === "unverified" && unverified ? { unverified } : {}), ...(detail !== undefined ? { detail } : {}), ...(proposal.retested ? { retested: proposal.retested } : {}), cost };
}

/** What the goal of a proposal's run ends with, in the record's words. */
const PROPOSAL_SAID: Record<ProposalVerdict, string> = {
  running: "", improved: "The change did better on past work.", unchanged: "Nothing did worse with the change.", regressed: "The change did worse than before.", unverified: "Nothing of the change could be tried.",
};

/** What a side's replays came to, as the audit log keeps it, for the next proposal made on that snapshot. */
const ranOf = (name: string, side: ProposalOutcome | null) => (side && !side.recorded ? [{ name, runs: side.runs, passed: side.passed, tokens: side.tokens, microUsd: side.microUsd }] : []);

/** The runs and passes of each side of the cases a proposal's trial tried both with the change and without it. */
function bothSides(cases: ProposalEvaluation["cases"]): { candidate: { runs: number; passed: number }; baseline: { runs: number; passed: number } } {
  const sides = { candidate: { runs: 0, passed: 0 }, baseline: { runs: 0, passed: 0 } };
  for (const one of cases) {
    if (!one.after?.runs || !one.before?.runs) continue;
    for (const [side, ran] of [[sides.candidate, one.after], [sides.baseline, one.before]] as const) { side.runs += ran.runs; side.passed += ran.passed; }
  }
  return sides;
}

/** Scores a run that came to its end, writes what it came to in the audit log and ends its goal: done when everything passed. */
function finish(gov: Gov, run: TaskRow): void {
  const report = reportOf(gov, run);
  const spec = specOf(run);
  const cases = report.cases.map(({ name, runs, passed, tokens, microUsd, unmatched }) => ({ name, runs, passed, tokens, microUsd, unmatched }));
  // The goal is still open while it is scored: what it came to is read as ended.
  const compared = spec.proposal ? comparisonOf(gov, { ...run, state: "done" }) : undefined;
  append(gov.db, {
    type: "eval.finished", workspaceId: run.workspace_id, subject: `workspace:${run.workspace_id}`,
    payload: {
      run: run.id, digest: run.snapshot_digest, passed: report.passed, failed: report.failed, tokens: report.tokens, microUsd: report.microUsd, unmatched: report.unmatched, cases,
      ...(compared ? { proposal: true, verdict: compared.verdict, ...(spec.proposal?.base !== undefined ? { base: spec.proposal.base, baseline: compared.cases.flatMap((one) => ranOf(one.name, one.before)) } : {}) } : {}),
    }, actor: SYSTEM,
  });
  if (spec.pack !== undefined) {
    append(gov.db, {
      type: "pack.evaluated", workspaceId: run.workspace_id, subject: `pack:${spec.pack}`,
      payload: { pack: spec.pack, contentDigest: spec.contentDigest as string, run: run.id, cases: cases.length, passed: report.passed, failed: report.failed }, actor: SYSTEM,
    });
  }
  // The run's goal keeps how the cases tried both ways did, which is what says whether changes help (docs/model.md, "Outcome measures").
  if (compared) {
    const saves = savingOf(compared);
    setState(gov, run, compared.verdict === "regressed" ? "failed" : "done", { result: PROPOSAL_SAID[compared.verdict], output: { compared: bothSides(compared.cases), ...(saves === undefined ? {} : { saves }) } });
    // A safe change that did no worse is accepted here where the workspace allows it; anything else waits for a person.
    return acceptByRule(gov, run.id, compared);
  }
  const skipped = report.proofs.filter((proof) => proof.state === "skipped").length;
  const tools = report.proofs.length > 0 ? `Tool tests: ${report.proofs.filter((proof) => proof.state === "passed").length} of ${report.proofs.length} passed${skipped > 0 ? `, ${skipped} skipped` : ""}.` : "";
  const replayed = cases.length > 0 ? `Cases: ${report.cases.filter((one) => one.runs > 0 && one.passed === one.runs).length} of ${cases.length} passed.` : "";
  setState(gov, run, report.failed === 0 ? "done" : "failed", { result: [tools, replayed].filter(Boolean).join(" ") });
}
