import type { JsonValue } from "@brain/contracts";
import { scrubPrivate, scrubPrivateValue } from "../evaluation/scrub";
import type { Gov } from "../dispatch";
import { hiderOf } from "./hider";
import { COST } from "../trust/usage";
import { callRowId } from "../trust/approvals";
import { REAL_WORK, type AttemptRow } from "../tasks/store";

/**
 * `platform.repeats` (docs/architecture.md section 7): work that was done the same way, found without a model, with what each time cost and,
 * for a few of the times, the calls it made. Pure grouping over plain rows, so a test can feed it jobs; `repeatsOf` reads the rows.
 */
const MIN_REPEATS = 4;
const SIMILAR = 0.6;
const DAY_MS = 86_400_000;
/** The agents that look after Brain itself: what they do is no work to repeat, and none of it is written down as a skill. */
export const BRAINS_OWN: readonly string[] = ["workspace-healer", "distiller", "capitalizer", "syncer"];
/** The calls that are bookkeeping of a task, not what it did. */
export const NOISE: ReadonlySet<string> = new Set(["task.note", "task.ask", "task.create", "memory.search", "memory.propose"]);
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "are", "was", "has", "have", "you", "your", "all", "any", "into", "its", "not", "but", "les", "des", "pour", "avec", "dans", "une", "que", "qui", "est", "sur", "par", "aux", "ces", "ses", "son", "vos", "nos"]);

/** What bounds a trace: the calls shown of one task, the characters of a call, and of all traces of one answer together. */
const TRACES = 3;
const TRACE_CALLS = 15;
const READ_CALLS = 200;
const INPUT_SHOWN = 300;
const OUTPUT_SHOWN = 500;
const TRACE_TOTAL = 48_000;
const VARIED = 30;

/** What one time a job was done used. `firstPass`: done in its first round, with no check failed, nothing waived and no call rejected. */
interface Job {
  readonly id: string; readonly workspace: string; readonly agent: string; readonly tools: readonly string[]; readonly goal: string; readonly at: number;
  readonly tokens: number; readonly micro: number; readonly activeMs: number; readonly model: string | null; readonly engine: string | null; readonly firstPass: boolean;
}
/** An ended task of the same kind of work, as the choice of evaluation cases reads it: what it cost and what became of it. */
interface Ended { readonly id: string; readonly workspace: string; readonly agent: string; readonly goal: string; readonly state: string; readonly micro: number; readonly tokens: number; readonly rejected: boolean; readonly approved: boolean }
type Chosen = { readonly workspace: string; readonly id: string };
/** One call of a task as its record holds it, input and output as they were. */
interface TracedCall { readonly tool: string; readonly native?: true; readonly input: JsonValue; readonly ok?: boolean; readonly output?: string }
interface Reader {
  /** The calls a task's work made, in their order, the engine's own among them while its events are kept. */
  calls(taskId: string): readonly TracedCall[];
  /** A text, or a value, of a workspace as it may be shown. */
  shown(workspace: string, value: JsonValue): JsonValue;
}

/** A goal as its set of words: lower case, no URL, no word with a digit, only letters, three or more of them, no stop word. */
export function wordsOf(goal: string): ReadonlySet<string> {
  const text = goal.toLowerCase().replace(/https?:\/\/\S+/gu, " ");
  return new Set((text.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /^\p{L}{3,}$/u.test(word) && !STOP.has(word)));
}
const similar = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  const shared = [...a].filter((word) => b.has(word)).length;
  const all = a.size + b.size - shared;
  return all === 0 ? true : shared / all >= SIMILAR;
};

interface Group { readonly words: ReadonlySet<string>; readonly jobs: Job[] }

/**
 * The tasks of a kind of work worth keeping as evaluation cases (docs/model.md, "Evaluation cases"), chosen by what the record says of them:
 * the cheapest and the costliest that were done, the latest that failed, that a person rejected and that needed an approval.
 */
function casesOf(similarOnes: readonly Ended[]): { readonly [kind in "cheapest" | "costliest" | "failed" | "rejected" | "approval"]?: Chosen } {
  const done = similarOnes.filter((one) => one.state === "done" && !one.rejected).sort((a, b) => a.micro - b.micro || a.tokens - b.tokens || a.id.localeCompare(b.id));
  const chosen = {
    cheapest: done[0], costliest: done.length > 1 ? done.at(-1) : undefined,
    failed: similarOnes.findLast((one) => one.state === "failed"), rejected: similarOnes.findLast((one) => one.rejected), approval: similarOnes.findLast((one) => one.approved),
  };
  return Object.fromEntries(Object.entries(chosen).flatMap(([kind, one]) => (one ? [[kind, { workspace: one.workspace, id: one.id }]] : [])));
}

/** The value at place ceil(n / 2) of the sorted values. */
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? 0;
const dollars = (micro: number): number => Math.round(micro) / 1_000_000;

const jobSaid = (job: Job): { readonly [name: string]: JsonValue } => ({
  workspace: job.workspace, id: job.id, tokens: job.tokens, usd: dollars(job.micro), active_s: Math.round(job.activeMs / 1000), model: job.model, engine: job.engine, first_pass: job.firstPass,
});

/**
 * What the jobs of a group cost. Money where every one of them has a price, else tokens; `spread` is the dearest over the cheapest, `wasted`
 * the tokens all of them used beyond what each would have used at the cheapest.
 */
function costOf(jobs: readonly Job[]) {
  const unit = jobs.every((job) => job.micro > 0) ? "usd" as const : "tokens" as const;
  const value = (job: Job): number => (unit === "usd" ? job.micro : job.tokens);
  const byCost = [...jobs].sort((a, b) => value(a) - value(b) || a.tokens - b.tokens || a.at - b.at);
  const values = byCost.map(value);
  const [min, max] = [values[0] as number, values.at(-1) as number];
  const said = (held: number): number => (unit === "usd" ? dollars(held) : held);
  const tokens = jobs.map((job) => job.tokens);
  return {
    unit, byCost, wasted: tokens.reduce((sum, one) => sum + one, 0) - jobs.length * Math.min(...tokens),
    cost: { unit, median: said(median(values)), min: said(min), max: said(max) },
    // Where the cheapest used nothing the record can tell, no ratio says anything.
    spread: min > 0 ? Math.round((max / min) * 100) / 100 : undefined,
    best: byCost.find((job) => job.firstPass), worst: byCost.at(-1) as Job,
  };
}

const cutTo = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)} [cut: ${text.length - max} more characters]`);
const asText = (value: JsonValue): string => (typeof value === "string" ? value : JSON.stringify(value));
const fieldsOf = (input: JsonValue): { readonly [name: string]: JsonValue } => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as { readonly [name: string]: JsonValue }) : { input });

/**
 * Which input fields changed from one time to another: calls are matched by their tool and how often the task had called it by then, so the
 * second `bash` of one trace is compared with the second `bash` of the others. Only the names of the fields are said.
 */
function variedOf(traces: ReadonlyArray<readonly TracedCall[]>): Array<{ tool: string; nth: number; fields: string[] }> {
  const slots = new Map<string, { tool: string; nth: number; inputs: JsonValue[] }>();
  for (const calls of traces) {
    const seen = new Map<string, number>();
    for (const call of calls) {
      const nth = (seen.get(call.tool) ?? 0) + 1;
      seen.set(call.tool, nth);
      const key = `${call.tool}\n${nth}`;
      const slot = slots.get(key) ?? { tool: call.tool, nth, inputs: [] };
      slot.inputs.push(call.input);
      slots.set(key, slot);
    }
  }
  return [...slots.values()].flatMap(({ tool, nth, inputs }) => {
    if (inputs.length < 2) return [];
    const held = inputs.map(fieldsOf);
    const fields = [...new Set(held.flatMap((input) => Object.keys(input)))].filter((field) => new Set(held.map((input) => JSON.stringify(input[field] ?? null))).size > 1);
    return fields.length > 0 ? [{ tool, nth, fields }] : [];
  }).slice(0, VARIED);
}

/** The traces of a group: its best time, its dearest and the latest of the others, as far as what is left of the answer's room goes. */
function tracesOf(group: Group, cost: ReturnType<typeof costOf>, reader: Reader, room: { left: number }): { traces: JsonValue[]; varies: JsonValue[] } {
  const latest = [...group.jobs].reverse();
  const chosen = [...new Set([cost.best, cost.worst, ...latest.filter((job) => job.firstPass), ...latest].filter((job): job is Job => job !== undefined))].slice(0, TRACES);
  const read = chosen.map((job) => ({ job, calls: reader.calls(job.id) }));
  const traces: JsonValue[] = [];
  for (const { job, calls } of read) {
    const trace = {
      workspace: job.workspace, id: job.id,
      // Shown whole, then cut: a secret across the cut would otherwise show its start.
      calls: calls.slice(0, TRACE_CALLS).map((call) => ({
        tool: call.tool, ...(call.native ? { native: true } : {}), input: cutTo(asText(reader.shown(job.workspace, call.input)), INPUT_SHOWN),
        ...(call.ok === undefined ? {} : { ok: call.ok }), ...(call.output === undefined ? {} : { output: cutTo(asText(reader.shown(job.workspace, call.output)), OUTPUT_SHOWN) }),
      })),
      ...(calls.length > TRACE_CALLS ? { more_calls: calls.length - TRACE_CALLS } : {}),
    };
    const size = JSON.stringify(trace).length;
    if (size > room.left) break;
    room.left -= size;
    traces.push(trace as unknown as JsonValue);
  }
  // Which fields changed is found on the inputs as they were; a field's name is shown as any text of its workspace is.
  const named = (field: string): string => Object.keys(fieldsOf(reader.shown((chosen[0] as Job).workspace, { [field]: 0 })))[0] as string;
  return { traces, varies: variedOf(read.map((one) => one.calls)).map((one) => ({ ...one, fields: one.fields.map(named) })) };
}

/** Groups of `min` or more jobs of the same agent with the same tools and similar goals, the most wasteful first. */
function groupRepeats(jobs: readonly Job[], ended: readonly Ended[], reader: Reader, min = MIN_REPEATS): JsonValue[] {
  const byKind = new Map<string, Group[]>();
  for (const job of [...jobs].sort((a, b) => a.at - b.at)) {
    const kind = `${job.agent}\n${job.tools.join(">")}`;
    const groups = byKind.get(kind) ?? [];
    const words = wordsOf(job.goal);
    const group = groups.find((candidate) => similar(candidate.words, words));
    if (group) group.jobs.push(job);
    else groups.push({ words, jobs: [job] });
    byKind.set(kind, groups);
  }
  const room = { left: TRACE_TOTAL };
  return [...byKind.values()].flat().filter((group) => group.jobs.length >= min).map((group) => ({ group, cost: costOf(group.jobs) }))
    .sort((a, b) => b.cost.wasted - a.cost.wasted || b.group.jobs.length - a.group.jobs.length || (a.group.jobs[0] as Job).agent.localeCompare((b.group.jobs[0] as Job).agent)).slice(0, 20)
    .map(({ group, cost }) => {
      const first = group.jobs[0] as Job;
      const counts = new Map<string, number>();
      for (const job of group.jobs) counts.set(job.workspace, (counts.get(job.workspace) ?? 0) + 1);
      return {
        agent: first.agent, tools: [...first.tools], count: group.jobs.length,
        workspaces: [...counts].map(([slug, count]) => ({ slug, count })),
        goals: group.jobs.slice(0, 3).map((job) => job.goal.slice(0, 300)),
        cost: cost.cost, ...(cost.spread === undefined ? {} : { spread: cost.spread }), wasted_tokens: cost.wasted,
        ...(cost.best ? { best: jobSaid(cost.best) } : {}), worst: jobSaid(cost.worst),
        tasks: group.jobs.slice(0, 8).map(jobSaid),
        // Of the same agent on a similar goal, whatever it called and however it ended.
        cases: casesOf(ended.filter((one) => one.agent === first.agent && similar(group.words, wordsOf(one.goal)))),
        ...tracesOf(group, cost, reader, room),
        first: new Date(first.at).toISOString(), last: new Date((group.jobs.at(-1) as Job).at).toISOString(),
      };
    });
}

/** The calls of a task's work attempts in order: the engine's own from the attempt's events, a workspace tool's with the answer of its row. */
function callsOf(gov: Gov, taskId: string): TracedCall[] {
  const { db } = gov;
  const found: TracedCall[] = [];
  const events = db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND kind IN ('native.call','native.result','tool.call') ORDER BY seq LIMIT ?");
  type Row = { readonly id: string; readonly tool: string; readonly input_json: string; readonly output_json: string | null; readonly outcome: string };
  const recorded = (row: Row): TracedCall => ({ tool: row.tool, input: JSON.parse(row.input_json) as JsonValue, ok: row.outcome === "succeeded", ...(row.output_json === null ? {} : { output: row.output_json }) });
  for (const attempt of db.prepare("SELECT * FROM attempts WHERE task_id=? AND kind='work' ORDER BY rowid").all(taskId) as AttemptRow[]) {
    const rows = new Map((db.prepare("SELECT id, tool, input_json, output_json, outcome FROM tool_calls WHERE attempt_id=? ORDER BY rowid LIMIT ?").all(attempt.id, READ_CALLS) as Row[]).map((row) => [row.id, row] as const));
    const open = new Map<string, number>();
    for (const { body } of events.all(attempt.id, READ_CALLS * 2) as Array<{ body: string }>) {
      const event = JSON.parse(body) as { kind: string; callId: string; name?: string; input?: JsonValue; ok?: boolean; output?: string };
      if (event.kind === "native.call") open.set(event.callId, found.push({ tool: event.name ?? "", native: true, input: event.input ?? null }) - 1);
      else if (event.kind === "native.result") {
        const at = open.get(event.callId);
        if (at !== undefined) found[at] = { ...(found[at] as TracedCall), ok: event.ok === true, output: event.output ?? "" };
      } else {
        const id = callRowId(attempt, event.callId);
        const row = rows.get(id);
        if (row) { found.push(recorded(row)); rows.delete(id); }
      }
    }
    // A call no kept event names: the events were forgotten, as retention says, or Brain made the call itself.
    for (const row of rows.values()) found.push(recorded(row));
  }
  return found.filter((call) => !NOISE.has(call.tool)).slice(0, READ_CALLS);
}

/** The done jobs of every workspace in the last `days` days, with the tools each called and its goal with its workspace's secrets hidden. Healing, learning and the platform's own agents are not work to repeat. */
export function repeatsOf(gov: Gov, days: number, hidden = hiderOf(gov)): JsonValue {
  const since = gov.clock.nowMs() - days * DAY_MS;
  const worked = `FROM tasks t JOIN workspaces w ON w.id = t.workspace_id WHERE t.agent IS NOT NULL AND t.agent NOT IN (${BRAINS_OWN.map((agent) => `'${agent}'`).join(",")}) AND t.created_at_ms >= ? AND ${REAL_WORK("t.created_by")}
    AND (SELECT created_by FROM tasks r WHERE r.id = t.root_id) NOT LIKE 'heal:%' AND EXISTS (SELECT 1 FROM attempts a WHERE a.task_id = t.id AND a.kind = 'work')`;
  const eligible = `${worked} AND t.state='done'`;
  const used = `(SELECT COALESCE(SUM(${COST}), 0) FROM usage u WHERE u.task_id = t.id) AS micro, (SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0) FROM usage u WHERE u.task_id = t.id) AS tokens`;
  /** Of the latest work attempt of a task: the one its result came from. */
  const latest = (column: string): string => `(SELECT ${column} FROM attempts a LEFT JOIN usage u ON u.attempt_id = a.id WHERE a.task_id = t.id AND a.kind = 'work' ORDER BY a.rowid DESC LIMIT 1)`;
  type Found = Omit<Job, "tools" | "firstPass"> & { readonly workspaceId: string; readonly firstPass: number };
  const tasks = gov.db.prepare(`SELECT t.id, t.workspace_id AS workspaceId, w.slug AS workspace, t.agent, t.goal, t.created_at_ms AS at, ${used},
      (SELECT COALESCE(SUM(a.finished_at_ms - a.started_at_ms), 0) FROM attempts a WHERE a.task_id = t.id) AS activeMs, ${latest("u.model")} AS model, ${latest("a.engine")} AS engine,
      (t.round = 1 AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.pass = 0) AND NOT EXISTS (SELECT 1 FROM approvals p WHERE p.task_id = t.id AND p.state = 'rejected')
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.subject = 'task:' || t.id AND e.type = 'task.waived')) AS firstPass ${eligible} ORDER BY t.created_at_ms, t.rowid`).all(since) as Found[];
  const calls = new Map<string, string[]>();
  // Of the round that was accepted: a job sent back and done again is the same job, however much more it cost.
  for (const row of gov.db.prepare(`SELECT c.task_id AS id, c.tool FROM tool_calls c JOIN attempts a ON a.id = c.attempt_id JOIN tasks x ON x.id = c.task_id AND x.round = a.round
      WHERE c.outcome='succeeded' AND c.task_id IN (SELECT t.id ${eligible}) ORDER BY c.rowid`).all(since) as Array<{ id: string; tool: string }>) {
    if (!NOISE.has(row.tool)) calls.set(row.id, [...(calls.get(row.id) ?? []), row.tool]);
  }
  const ended = (gov.db.prepare(`SELECT t.id, t.workspace_id AS workspaceId, w.slug AS workspace, t.agent, t.goal, t.state, ${used},
      (EXISTS (SELECT 1 FROM checks c WHERE c.task_id = t.id AND c.by_kind='person' AND c.pass=0) OR EXISTS (SELECT 1 FROM approvals p WHERE p.task_id = t.id AND p.state='rejected')) AS rejected,
      EXISTS (SELECT 1 FROM approvals p WHERE p.task_id = t.id) AS approved ${worked} AND t.state IN ('done','failed') ORDER BY t.created_at_ms, t.rowid`).all(since) as Array<Omit<Ended, "rejected" | "approved"> & { workspaceId: string; rejected: number; approved: number }>)
    .map(({ workspaceId, rejected, approved, ...task }): Ended => ({ ...task, goal: hidden(workspaceId, task.goal), rejected: rejected === 1, approved: approved === 1 }));
  const ids = new Map(tasks.map((task) => [task.workspace, task.workspaceId] as const));
  const reader: Reader = {
    calls: (taskId) => callsOf(gov, taskId),
    // The workspace's secrets, then what looks secret although Brain does not know it as one: a command line may hold either.
    shown: (workspace, value) => {
      const hide = (text: string): string => hidden(ids.get(workspace) as string, text);
      if (typeof value !== "string") return scrubPrivateValue(value, hide);
      // A tool's answer is JSON kept as text: it is read as a value, so that a secret in it is hidden however it was escaped.
      try { return JSON.stringify(scrubPrivateValue(JSON.parse(value) as JsonValue, hide)); } catch { return scrubPrivate(hide(value)); }
    },
  };
  // Hidden before the jobs are grouped, so before a goal is cut.
  return { days, min: MIN_REPEATS, candidates: groupRepeats(tasks.map(({ workspaceId, firstPass, ...task }) => ({ ...task, firstPass: firstPass === 1, goal: hidden(workspaceId, task.goal), tools: calls.get(task.id) ?? [] })), ended, reader) };
}
