import { BrainError, conceptText, EVALUATION_TYPE, REPLAY_LIVE_TOOLS, type CaseKind, type JsonValue, type VerifySpec } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { outcomeOfGoal } from "../tasks/outcome";
import { isReplay, json, payloadOf, scopeOf, stepOf, taskOf, TERMINAL, type AttemptRow, type TaskRow } from "../tasks/store";
import { fillInput, renderGoal, SKIPPED } from "../tasks/decide";
import { hiderOf } from "../tools/hider";
import { manifestOf } from "../workspace/store";
import { scrubPrivate, scrubPrivateValue } from "@brain/contracts/private";
import { COST } from "../sql";

/**
 * The draft of an evaluation case, written from the record of an ended task when `work/<task>/evaluation.md` is read
 * (docs/model.md, "Evaluation cases"): what is replayed, the answers its calls got, and a first idea of what must hold, with what looks
 * private taken out. Nothing is stored: a person reviews it and saves it as a memory entry.
 */
const MOST_CALLS = 200;
const MOST_ANSWER = 20_000;
const MOST_GOAL = 19_000;
const MOST_CRITERIA = 12;
const CRITERION = 500;

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 20)} [cut]`);

// --- TOML, written so that each of the lines a person is likely to change is one line ---

const quoted = (text: string): string => JSON.stringify(text.replace(/\p{Surrogate}/gu, "\uFFFD")).replaceAll("\u007f", "\\u007F");
function value(held: JsonValue): string {
  if (typeof held === "string") return quoted(held);
  if (typeof held === "number" || typeof held === "boolean") return String(held);
  if (Array.isArray(held)) return `[${held.filter((item) => item !== null).map((item) => value(item as JsonValue)).join(", ")}]`;
  const entries = Object.entries((held ?? {}) as { readonly [key: string]: JsonValue }).filter(([, item]) => item !== null);
  return entries.length === 0 ? "{}" : `{ ${entries.map(([key, item]) => `${/^[A-Za-z0-9_-]+$/u.test(key) ? key : quoted(key)} = ${value(item)}`).join(", ")} }`;
}
/** A JSON value as text in TOML: on lines of its own where TOML can hold it as it is. */
function jsonText(held: JsonValue): string {
  const pretty = JSON.stringify(held, null, 2);
  return !pretty.includes("'''") && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(pretty) && pretty.includes("\n") ? `'''\n${pretty}'''` : quoted(JSON.stringify(held));
}

interface Call { readonly tool: string; readonly input_json: string; readonly output_json: string | null; readonly outcome: string }
interface Recorded { readonly tool: string; readonly input: JsonValue; readonly output: JsonValue; readonly outcome: "succeeded" | "failed" | "rejected" }

/** A call as a replay is to be answered: a question with the answer it got, a wait as over, and nothing whose end was never known. */
function recordedOf(call: Call): Recorded | undefined {
  const output = json<JsonValue>(call.output_json);
  const held = (output !== null && typeof output === "object" && !Array.isArray(output) ? output : {}) as { readonly [key: string]: JsonValue };
  if (held["unknown"] === true || call.outcome === "pending" || call.outcome === "held") return undefined;
  const input = JSON.parse(call.input_json) as JsonValue;
  // Answered from the record because the work had done it already: what it answered then is the answer.
  if (held["replayed"] !== undefined) return { tool: call.tool, input, output: held["result"] ?? null, outcome: "succeeded" };
  if (held["refused"] !== undefined) return undefined;
  if (call.tool === "task.wait" && held["status"] === "waiting") return { tool: call.tool, input, output: { ...held, status: "over" }, outcome: "succeeded" };
  return { tool: call.tool, input, output, outcome: call.outcome as Recorded["outcome"] };
}

const tree = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";

/** Which of the cases worth keeping a task looks like; a person says otherwise. */
function kindOf(gov: Gov, task: TaskRow, spent: { micro: number; tokens: number }): CaseKind {
  const { db } = gov;
  if (db.prepare(`${tree} SELECT 1 FROM tree CROSS JOIN checks c ON c.task_id = tree.id WHERE c.by_kind='person' AND c.pass=0 UNION ALL SELECT 1 FROM tree CROSS JOIN approvals p ON p.task_id = tree.id WHERE p.state='rejected' LIMIT 1`).get(task.id)) return "rejected";
  if (task.state !== "done") return "failure";
  if (db.prepare(`${tree} SELECT 1 FROM tree CROSS JOIN approvals p ON p.task_id = tree.id LIMIT 1`).get(task.id)) return "security";
  // Costly: more than most goals of its kind that were done, by the same Play or agent.
  const others = db.prepare(`SELECT (SELECT COALESCE(SUM(COALESCE(u.settled_micro_usd, u.metered_micro_usd)), 0) * 1000000 + COALESCE(SUM(u.input_tokens + u.output_tokens), 0) FROM tasks x JOIN usage u ON u.task_id = x.id WHERE x.root_id = t.id) AS cost
    FROM tasks t WHERE t.workspace_id=? AND t.parent_id IS NULL AND t.state='done' AND t.id != ? AND COALESCE(t.play, '') = ? AND COALESCE(t.agent, '') = ? ORDER BY t.created_at_ms DESC LIMIT 20`)
    .all(task.workspace_id, task.root_id, taskOf(db, task.root_id).play ?? "", task.agent ?? "") as Array<{ cost: number }>;
  const sorted = others.map((one) => one.cost).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return median !== undefined && spent.micro * 1_000_000 + spent.tokens > median ? "success-costly" : "success-cheap";
}

/** The draft of `task`, which must have ended. */
export function evaluationDraft(gov: Gov, workspaceId: string, taskId: string): string {
  const { db } = gov;
  const task = db.prepare("SELECT * FROM tasks WHERE id=? AND workspace_id=?").get(taskId, workspaceId) as TaskRow | undefined;
  if (!task) throw new BrainError("NOT_FOUND", `The workspace has no task ${taskId}`);
  if (!TERMINAL.includes(task.state)) throw new BrainError("CONFLICT", "A case is drawn from a task that has ended");
  if (isReplay(task)) throw new BrainError("CONFLICT", "This task replays a case already: open the case itself");
  const root = taskOf(db, task.root_id);
  const hide = hiderOf(gov);
  const hidden = (text: string): string => hide(workspaceId, text);
  const clean = (text: string): string => scrubPrivate(hidden(text));
  const spent = db.prepare(`${tree} SELECT COALESCE(SUM(${COST}), 0) AS micro, COALESCE(SUM(u.input_tokens + u.output_tokens), 0) AS tokens FROM tree CROSS JOIN usage u ON u.task_id = tree.id`).get(task.id) as { micro: number; tokens: number };
  const kind = kindOf(gov, task, spent);
  const calls = (db.prepare(`${tree} SELECT c.tool, c.input_json, c.output_json, c.outcome FROM tool_calls c WHERE c.task_id IN (SELECT id FROM tree) ORDER BY c.rowid`).all(task.id) as Call[])
    .filter((call) => !REPLAY_LIVE_TOOLS.includes(call.tool)).flatMap((call) => recordedOf(call) ?? []);
  // What a question was answered is what a replay is told at once.
  const recorded = calls.slice(0, MOST_CALLS).map((call): Recorded => {
    const output = scrubPrivateValue(call.output, hidden);
    return { ...call, input: scrubPrivateValue(call.input, hidden), output: JSON.stringify(output).length > MOST_ANSWER ? { cut: true, start: cut(JSON.stringify(output), MOST_ANSWER / 2) } : output };
  });

  const play = task.parent_id === null ? task.play : null;
  const agent = play === null ? task.agent : null;
  // One step's work goes on from what the steps before it found: a replay of it alone is told that.
  const before = agent === null || task.parent_id === null ? [] : db.prepare("SELECT t.title, t.result FROM task_deps d JOIN tasks t ON t.id = d.waits_for WHERE d.task_id=? AND t.result IS NOT NULL AND t.result != ? ORDER BY t.rowid").all(task.id, SKIPPED) as Array<{ title: string; result: string }>;
  const goal = [task.goal, ...(before.length > 0 ? [`# What the earlier steps found\n\n${before.map((one) => `## ${one.title}\n${cut(one.result, 2000)}`).join("\n\n")}`] : [])].join("\n\n");

  const contract = task.parent_id === null ? outcomeOfGoal(db, task.id) : outcomeOfGoal(db, root.id);
  // What a person sent the work back for is what the next run is not to do again.
  const rejected = (db.prepare(`${tree} SELECT c.findings FROM tree CROSS JOIN checks c ON c.task_id = tree.id WHERE c.by_kind='person' AND c.pass=0 AND c.findings != '' ORDER BY c.id`).all(task.id) as Array<{ findings: string }>)
    .map((row) => `This was sent back before and holds no more: ${row.findings}`);
  const acceptance = [...(task.parent_id === null ? (contract?.acceptance ?? []).map((criterion) => criterion.text) : []), ...rejected].map((line) => cut(clean(line).replace(/\s+/gu, " ").trim(), CRITERION)).slice(0, MOST_CRITERIA);
  const lines = (list: readonly string[]): string[] => list.map((line) => cut(clean(line), CRITERION));
  // What a step verifies is filled in as it was for this task (tasks/verify.ts): a replay of it alone has none of the Play's values.
  const scope = scopeOf(db, task);
  const verify = agent === null ? [] : (stepOf(gov, task)?.verify ?? []).map((entry) => scrubPrivateValue({
    ...entry, ...(entry.file === undefined ? {} : { file: renderGoal(entry.file, scope) }), ...(entry.with === undefined ? {} : { with: fillInput(entry.with, scope) }),
  } as unknown as JsonValue, hidden) as unknown as VerifySpec);
  // An agent's case names the step it was, so that its replay is reviewed and asked for outputs as that step is.
  const step = agent !== null && root.play !== null && task.step_id !== null ? { play: root.play, id: task.step_id } : undefined;
  // A success may use half as much again; a case drawn from a failure says no limit.
  const done = task.state === "done";
  const maxTokens = done && spent.tokens > 0 ? Math.ceil((spent.tokens * 1.5) / 1000) * 1000 : 0;
  const maxUsd = done && spent.micro > 0 ? Math.ceil((spent.micro * 1.5) / 10_000) / 100 : 0;
  const inputs = scrubPrivateValue((json<JsonValue>(root.inputs_json) ?? {}) as JsonValue, hidden) as { readonly [key: string]: JsonValue };
  const declared = play === null ? {} : (manifestOf(gov, task.snapshot_digest).plays[play]?.inputs ?? {});
  // The commits the task worked on, so a replay of it works on the same code and not on the branch as it has moved on.
  const manifest = manifestOf(gov, task.snapshot_digest);
  const commits: Record<string, string> = {};
  for (const row of db.prepare(`${tree} SELECT a.base_commits_json AS commits FROM tree CROSS JOIN attempts a ON a.task_id = tree.id WHERE a.base_commits_json IS NOT NULL ORDER BY a.rowid`).all(task.id) as Array<{ commits: string }>) {
    for (const [project, commit] of Object.entries(JSON.parse(row.commits) as Record<string, string>)) {
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit) && manifest.projects.some((one) => one.name === project)) commits[project] ??= commit;
    }
  }
  const described = `Drawn from the task "${clean(task.title)}", which ended ${task.state}.`;
  const toml = [
    `description = ${quoted(cut(described, 1900))}`,
    `kind = ${quoted(kind)}`,
    ...(play !== null ? [`play = ${quoted(play)}`] : []),
    ...(agent !== null ? [`agent = ${quoted(agent)}`] : []),
    ...(step ? [`step = ${value(step)}`] : []),
    ...(play === null ? [`goal = ${quoted(cut(clean(goal), MOST_GOAL))}`] : []),
    "repeat = 1",
    ...(Object.keys(commits).length > 0 ? [`commits = ${value(commits)}`] : []),
    // Only what the Play declares: a webhook's delivery and the like are no input a person gives.
    ...(play !== null ? ["", "[inputs]", ...Object.entries(inputs).filter(([name, item]) => name in declared && item !== null).map(([name, item]) => `${name} = ${value(item)}`)] : []),
    "", "# What must hold of a replay. Criteria are judged by the checker; commands and tools are proved by code.",
    "[expect]",
    `acceptance = ${value(acceptance)}`,
    `constraints = ${value(task.parent_id === null ? lines(contract?.constraints ?? []) : [])}`,
    `deliverables = ${value(task.parent_id === null ? lines(contract?.deliverables ?? []) : [])}`,
    `max_tokens = ${maxTokens}`,
    `max_usd = ${maxUsd}`,
    ...verify.flatMap((entry) => ["", "[[expect.verify]]", ...Object.entries(entry).filter(([, item]) => item !== undefined).map(([key, item]) => `${key} = ${value(item as JsonValue)}`)]),
    ...(recorded.length > 0 ? ["", "# The answers the calls got. A replay is given these; nothing is run for real."] : []),
    ...recorded.flatMap((call) => ["", "[[recorded]]", `tool = ${quoted(call.tool)}`, `input = ${jsonText(call.input)}`, `output = ${jsonText(call.output)}`, `outcome = ${quoted(call.outcome)}`]),
    "", "[source]", `task = ${quoted(task.id)}`, `snapshot = ${quoted(task.snapshot_digest)}`, "",
  ].join("\n");
  const attempts = (db.prepare(`${tree} SELECT a.* FROM attempts a WHERE a.task_id IN (SELECT id FROM tree) AND a.failure_json IS NOT NULL ORDER BY a.rowid DESC LIMIT 1`).all(task.id) as AttemptRow[]);
  const failure = attempts[0] && !payloadOf(attempts[0]).verify ? json<{ detail?: string }>(attempts[0].failure_json)?.detail : undefined;
  const body = [
    "A past task kept as a test. A replay is given the goal and the recorded answers, runs nothing for real, and is scored against `[expect]`. No agent is shown this entry.",
    ...(calls.length > MOST_CALLS ? [`Only the first ${MOST_CALLS} of ${calls.length} calls are recorded.`] : []),
    ...(!done && failure ? [`The last failure on record: ${cut(clean(failure), 600).replace(/\s+/gu, " ")}`] : []),
    `\`\`\`toml\n${toml}\`\`\``,
  ].join("\n\n");
  return conceptText({ type: EVALUATION_TYPE, title: cut(clean(task.title), 180), description: cut(described, 190), generated: { by: "brain", at: new Date(gov.clock.nowMs()).toISOString() } }, body);
}
