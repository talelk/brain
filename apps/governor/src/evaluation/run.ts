import {
  BrainError, deliverableName, domainDigest, isEmptyOutcome, keptAs, MAX_REPLAYS, outcomeOf, PLATFORM_PACK, REPLAY_LIVE_TOOLS,
  type Actor, type CaseResult, type CommandInput, type Digest, type EvaluationFile, type EvaluationReport, type JsonValue, type ReplayFailure, type ReplayMock, type SnapshotManifest, type TaskNeed, type ToolProof, type VerificationRow, type VerifyItem,
} from "@brain/contracts";
import { parse as parseToml, stringify } from "smol-toml";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { acceptedOfGoal, verificationsOf } from "../tasks/outcome";
import { decideReplan } from "../tasks/replan";
import {
  ACTIVE_ATTEMPT, attemptOf, createFromPlay, insertTask, json, needOf, newId, payloadOf, queueAttempt, replayOf, setState, taskOf, TERMINAL, writeOutcome, type AttemptRow, type TaskRow,
} from "../tasks/store";
import { readArtifact } from "../trust/artifacts";
import { COST } from "../trust/usage";
import { loadWorkspace } from "../workspace/load";
import { releasedDirOf, type Files } from "../workspace/files";
import { readHead } from "../workspace/git";
import { releaseContent, releaseFirst } from "../workspace/pack-content";
import { candidateSnapshot, manifestOf, storeSnapshot, workspaceDir, type WorkspaceRow } from "../workspace/store";
import { isCase, readCase } from "./case";
import { openRuns, specOf } from "./results";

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
function caseIn(gov: Gov, manifest: SnapshotManifest, name: string): Chosen | undefined {
  const entry = manifest.memory.find((one) => one.name === name && isCase(one));
  if (!entry) return undefined;
  const read = readCase(decode(readArtifact(gov, entry.digest)));
  return "file" in read ? { name, title: entry.title, file: read.file } : undefined;
}

/**
 * A pack as the admin workspace holds it, with the releases of what it requires, in a workspace that has nothing but that pack: the admin
 * workspace's models, projects and limits, and none of its own files, which would replace the pack's.
 */
async function packSnapshot(gov: Gov, workspace: WorkspaceRow, name: string): Promise<Omit<Prepared, "cases" | "proofs"> & { manifest: SnapshotManifest }> {
  const head = await readHead(workspaceDir(gov, workspace.slug));
  const prefix = `packs/${name}/`;
  const working: Files = new Map([...head.files].filter(([path]) => path.startsWith(prefix)).map(([path, bytes]) => [path.slice(prefix.length), bytes] as const));
  const content = releaseContent(gov, name, working);
  if (content.unreleased.length > 0) throw releaseFirst(name, content.unreleased, "it is not tested either");
  const brain = parseToml(decode(head.files.get("brain.toml") ?? new Uint8Array()));
  const kept = Object.fromEntries(["timezone", "limits", "model", "project", "runner_domain", "retention", "cleanup"].flatMap((key) => (brain[key] === undefined ? [] : [[key, brain[key]]])));
  const platform = name === PLATFORM_PACK || content.manifest.requires.some((ref) => ref.startsWith(PLATFORM_PACK));
  const files: Files = new Map([["brain.toml", encode(stringify({ name: `Test of ${name}`, ...(platform ? { platform: "admin" } : {}), packs: [name], healing: { mode: "off" }, ...kept }))]]);
  const loaded = loadWorkspace(files, gov.packsDir, releasedDirOf(gov.dataDir), new Map([[name, content.files]]));
  if (!loaded.manifest) throw new BrainError("INVALID_WORKSPACE", `${name} would not be a valid pack as it is, so it was not tested`, loaded.problems);
  return { snapshotDigest: storeSnapshot(gov, { ...loaded, manifest: loaded.manifest }), commit: head.commit, pack: name, contentDigest: content.digest, manifest: loaded.manifest };
}

/** What an evaluation will run, with the snapshot it runs on stored: everything that reads the folder, before anything is written. */
export async function prepareEvaluation(gov: Gov, workspace: WorkspaceRow, evaluate: NonNullable<CommandInput<"task.create">["evaluate"]>): Promise<Prepared> {
  let on: Omit<Prepared, "cases" | "proofs"> & { manifest: SnapshotManifest };
  let names: readonly string[];
  let proofs: string[] = [];
  if (evaluate.pack !== undefined) {
    if (manifestOf(gov, workspace.snapshotDigest).platform !== "admin") throw new BrainError("FORBIDDEN", "Only the admin workspace tests packs");
    on = await packSnapshot(gov, workspace, evaluate.pack);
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

/** Makes the goal of a run, one goal for each replay of each case, and the check attempts that prove the tools. `plan` queues the planner. */
export function startEvaluation(gov: Gov, actor: Actor, workspaceId: string, prepared: Prepared, plan: (goal: TaskRow) => void): TaskRow {
  const { db } = gov;
  const manifest = manifestOf(gov, prepared.snapshotDigest);
  // A candidate is a snapshot of no commit of its own: what reads a task's commit finds the one it was made on.
  db.prepare("INSERT OR IGNORE INTO snapshots(workspace_id, digest, commit_sha, created_at_ms) VALUES (?,?,?,?)").run(workspaceId, prepared.snapshotDigest, prepared.commit, gov.clock.nowMs());
  const id = newId("t");
  const names = prepared.cases.map((one) => one.name);
  const title = prepared.pack !== undefined ? `Test of the pack ${prepared.pack}` : names.length === 1 ? `Evaluation: ${prepared.cases[0]!.title}` : `Evaluation: ${names.length} cases`;
  const goal = prepared.pack !== undefined ? `Test the pack ${prepared.pack}: ${prepared.proofs.length} tool tests and ${names.length} evaluation cases.` : `Replay ${names.join(", ")}.`;
  const run = insertTask(gov, actor, {
    id, workspaceId, parent: null, snapshotDigest: prepared.snapshotDigest, title: title.slice(0, 200), goal, agent: null, state: "running", createdBy: `eval:${id}`,
    inputs: { evaluation: { ...(prepared.pack !== undefined ? { pack: prepared.pack, contentDigest: prepared.contentDigest as string } : {}), cases: names } },
  });
  low(gov, run, actor);
  append(db, { type: "eval.started", workspaceId, subject: `task:${id}`, payload: { run: id, snapshot: prepared.snapshotDigest, ...(prepared.pack !== undefined ? { pack: prepared.pack, contentDigest: prepared.contentDigest as string } : {}), cases: names, proofs: [...prepared.proofs] }, actor });
  for (const one of prepared.cases) for (let at = 0; at < one.file.repeat; at += 1) startReplay(gov, actor, run, one, plan);
  // A tool's test is a verification that calls no model; it runs as an agent only so that a runner of the right trust domain takes it.
  const prover = manifest.agents["checker"] ? "checker" : Object.keys(manifest.agents)[0];
  for (const tool of prepared.proofs) queueAttempt(gov, { task: run, kind: "check", agent: prover as string, payload: { verify: { items: [{ kind: "proof", name: tool, tool }], files: [] } } });
  return run;
}

function startReplay(gov: Gov, actor: Actor, run: TaskRow, { name, title, file }: Chosen, plan: (goal: TaskRow) => void): void {
  const createdBy = `eval:${run.id}:${name}`;
  const { acceptance, constraints, deliverables } = file.expect;
  const expected = outcomeOf({ acceptance, constraints, deliverables });
  const outcome = isEmptyOutcome(expected) ? undefined : expected;
  const common = { workspaceId: run.workspace_id, snapshotDigest: run.snapshot_digest, title: `Replay: ${title}`.slice(0, 200), createdBy };
  if (file.play !== undefined) {
    low(gov, createFromPlay(gov, actor, { ...common, play: file.play, inputs: file.inputs as Record<string, JsonValue>, outcome }), actor);
    return;
  }
  const goal = insertTask(gov, actor, { ...common, parent: null, goal: file.goal as string, agent: null, state: "running" });
  low(gov, goal, actor);
  if (outcome) writeOutcome(gov, actor, goal, outcome);
  if (file.agent === undefined) return plan(goal);
  // One agent's work is a goal of one task, so that it is checked as a task and then as a goal.
  insertTask(gov, actor, { workspaceId: run.workspace_id, parent: goal, snapshotDigest: run.snapshot_digest, title, goal: file.goal as string, agent: file.agent, state: "waiting", createdBy });
}

/** The case a task of a replay runs, as its snapshot holds it. */
function caseOf(gov: Gov, task: Pick<TaskRow, "created_by" | "snapshot_digest">): EvaluationFile | undefined {
  const name = replayOf(task)?.name;
  return name === undefined ? undefined : caseIn(gov, manifestOf(gov, task.snapshot_digest), name)?.file;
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
 * Brings the replays of a workspace to rest: where a person would only have allowed what comes next (a plan, a sign-off) it goes on, anything
 * else a person would be asked ends the replay as failed, and a run whose replays and tool tests have all ended is scored. True when
 * something changed.
 */
export function settleReplays(gov: Gov, workspaceId: string, stop: (gov: Gov, task: TaskRow, actor: Actor) => number): boolean {
  const { db } = gov;
  let changed = false;
  const waiting = db.prepare("SELECT id FROM tasks INDEXED BY tasks_workspace_state WHERE workspace_id=? AND state='needs_you' AND created_by >= 'eval:' AND created_by < 'eval;' ORDER BY rowid").all(workspaceId) as Array<{ id: string }>;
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
  for (const run of openRuns(db, workspaceId)) {
    if (run.state !== "running" || db.prepare(`SELECT 1 FROM attempts WHERE task_id=? AND state IN ${ACTIVE_ATTEMPT} LIMIT 1`).get(run.id)) continue;
    if (replaysOf(gov, run.id).some((goal) => !TERMINAL.includes(goal.state))) continue;
    finish(gov, run);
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

function scoreOf(gov: Gov, goal: TaskRow, file: EvaluationFile | undefined): { state: "running" | "passed" | "failed"; why?: ReplayFailure; tokens: number; microUsd: number; unmatched: number } {
  const { db } = gov;
  const usage = db.prepare(`SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS tokens, COALESCE(SUM(${COST}), 0) AS micro FROM tasks t JOIN usage u ON u.task_id = t.id WHERE t.root_id=?`).get(goal.id) as { tokens: number; micro: number };
  const recorded = new Set((file?.recorded ?? []).map((one) => `${one.tool} ${domainDigest("brain:tool-input:v1", JSON.parse(one.input) as JsonValue)}`));
  const unmatched = (db.prepare("SELECT c.tool, c.input_digest AS digest FROM tasks t JOIN tool_calls c ON c.task_id = t.id WHERE t.root_id=?").all(goal.id) as Array<{ tool: string; digest: string }>)
    .filter((call) => !REPLAY_LIVE_TOOLS.includes(call.tool) && !recorded.has(`${call.tool} ${call.digest}`)).length;
  const used = { tokens: usage.tokens, microUsd: usage.micro, unmatched };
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

/** The test of each tool of a run: the latest attempt that proves it says how it went. */
function proofsOf(gov: Gov, run: TaskRow): ToolProof[] {
  const latest = new Map<string, AttemptRow>();
  for (const attempt of gov.db.prepare("SELECT * FROM attempts WHERE task_id=? ORDER BY rowid").all(run.id) as AttemptRow[]) {
    const item = payloadOf(attempt).verify?.items[0];
    if (item?.kind === "proof") latest.set(item.tool, attempt);
  }
  return [...latest].map(([tool, attempt]): ToolProof => {
    if (attempt.state === "queued" || attempt.state === "offered" || attempt.state === "running") return { tool, state: "running" };
    const row = json<{ verification?: VerificationRow[] }>(attempt.output_json)?.verification?.[0];
    const tail = row?.tail ?? (attempt.state === "succeeded" ? undefined : json<{ detail?: string }>(attempt.failure_json)?.detail);
    return { tool, state: attempt.state === "succeeded" && row?.pass === true ? "passed" : "failed", ...(tail ? { tail } : {}) };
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
  return { run: run.id, ...(spec.pack !== undefined ? { pack: spec.pack } : {}), state, proofs, cases, passed, failed, tokens: total("tokens"), microUsd: total("microUsd"), unmatched: total("unmatched") };
}

/** Scores a run that came to its end, writes what it came to in the audit log and ends its goal: done when everything passed. */
function finish(gov: Gov, run: TaskRow): void {
  const report = reportOf(gov, run);
  const spec = specOf(run);
  const cases = report.cases.map(({ name, runs, passed, tokens, microUsd, unmatched }) => ({ name, runs, passed, tokens, microUsd, unmatched }));
  append(gov.db, {
    type: "eval.finished", workspaceId: run.workspace_id, subject: `workspace:${run.workspace_id}`,
    payload: { run: run.id, digest: run.snapshot_digest, passed: report.passed, failed: report.failed, tokens: report.tokens, microUsd: report.microUsd, unmatched: report.unmatched, cases }, actor: SYSTEM,
  });
  if (spec.pack !== undefined) {
    append(gov.db, {
      type: "pack.evaluated", workspaceId: run.workspace_id, subject: `pack:${spec.pack}`,
      payload: { pack: spec.pack, contentDigest: spec.contentDigest as string, run: run.id, cases: cases.length, passed: report.passed, failed: report.failed }, actor: SYSTEM,
    });
  }
  const tools = report.proofs.length > 0 ? `Tool tests: ${report.proofs.filter((proof) => proof.state === "passed").length} of ${report.proofs.length} passed.` : "";
  const replayed = cases.length > 0 ? `Cases: ${report.cases.filter((one) => one.runs > 0 && one.passed === one.runs).length} of ${cases.length} passed.` : "";
  setState(gov, run, report.failed === 0 ? "done" : "failed", { result: [tools, replayed].filter(Boolean).join(" ") });
}
