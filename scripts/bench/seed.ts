import { createGovernor } from "../../apps/governor/src/app";
import { tx } from "../../apps/governor/src/db";
import type { Gov } from "../../apps/governor/src/dispatch";
import { SYSTEM } from "../../apps/governor/src/events";
import { attemptOf, takeDue, taskOf, writeNote } from "../../apps/governor/src/tasks/rows";
import { insertTask, queueAttempt, setState } from "../../apps/governor/src/tasks/store";
import { type ApprovalRow, authorizeCall, decideApproval, finishCall } from "../../apps/governor/src/trust/approvals";

/**
 * Fills a workspace with goals for measurements and tests of scale, through the Governor's own writes, so that the audit chain is whole and
 * every row is what real work would leave. Each goal is one root with one task of an agent, with an attempt, its usage, its events and its
 * calls. `scripts/bench/measure.ts` times the Governor on what this writes.
 */
export interface Seed {
  readonly workspaceId: string;
  /** The user the goals are of. */
  readonly person: string;
  /** The agent every task is for; the workspace's snapshot must hold it. */
  readonly agent: string;
  /** Goals that wait for a person's answer, holding no runner. */
  readonly suspended?: number;
  /** Goals that are done. */
  readonly finished?: number;
  /** Goals with one attempt that waits in the queue. */
  readonly queued?: number;
  /** Goals with one attempt that waits in the queue for a time ten days ahead. */
  readonly parked?: number;
  /** Gives every goal of a kind seeded here the same words, so that they count as the same goal. */
  readonly alike?: boolean;
  /** How long four of five waiting goals have waited, so that they are old enough to give way to a newer identical one; 0 leaves all new. */
  readonly waitedHours?: number;
  /** How many events each seeded attempt reported. */
  readonly events?: number;
  /** Goals whose task waits for a person to approve a call. */
  readonly approvals?: number;
  /** Goals that wait for a person to confirm a plan, sign a result off, continue at a checkpoint, decide a failed sub-task or accept a memory entry (in turn). */
  readonly decisions?: number;
  /**
   * Done goals whose call a person approved, spread over the last 29 days: what the standing approvals Brain offers and what it learned are
   * read from (trust/suggest.ts, trust/accept.ts). One in ten is the same short message, so an offer is made; the others are pull requests
   * whose body is `decidedKb` KB.
   */
  readonly decided?: number;
  readonly decidedKb?: number;
}
type Kind = "suspended" | "finished" | "queued" | "parked" | "approvals" | "decisions" | "decided";
export type Seeded = Readonly<Record<Kind, readonly string[]>>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DECISIONS = ["plan", "sign-off", "checkpoint", "failed", "memory"] as const;
const AT_ONCE = 500;

export function seed(gov: Gov, input: Seed): Seeded {
  const { db } = gov;
  const { digest } = db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(input.workspaceId) as { digest: `sha256:${string}` };
  const waitedHours = input.waitedHours ?? 30;
  const reports = input.events ?? 10;
  const from = (db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL AND workspace_id=?").get(input.workspaceId) as { n: number }).n;
  const made: Record<Kind, string[]> = { suspended: [], finished: [], queued: [], parked: [], approvals: [], decisions: [], decided: [] };
  const long = "Seeded words of a long message, as a file or a pull request would hold. ".repeat(Math.ceil(((input.decidedKb ?? 100) * 1024) / 72));

  const goal = (at: number, kind: Kind): void => {
    const waits = kind === "queued" || kind === "parked";
    const common = { workspaceId: input.workspaceId, snapshotDigest: digest, createdBy: input.person };
    const root = insertTask(gov, SYSTEM, { ...common, parent: null, title: `Seeded goal ${at}, ${kind}`, goal: `Look into seeded item ${input.alike ? "" : at} (${kind}).`, agent: null, state: "running" });
    made[kind].push(root.id);
    const task = insertTask(gov, SYSTEM, { ...common, parent: root, title: `Step ${at}`, goal: `Do seeded item ${at}.`, agent: input.agent, state: waits ? "ready" : "waiting" });
    const attempt = queueAttempt(gov, { task, kind: "work", agent: input.agent, delayMs: kind === "parked" ? 240 * HOUR_MS : 0 });
    if (waits) return;
    if (kind === "decisions") {
      const way = DECISIONS[(at - from) % DECISIONS.length] as (typeof DECISIONS)[number];
      db.prepare("UPDATE attempts SET state='succeeded', result='Done.', engine='fixture', started_at_ms=?, finished_at_ms=? WHERE id=?").run(gov.clock.nowMs() - 60_000, gov.clock.nowMs() - 30_000, attempt);
      if (way === "plan") {
        setState(gov, taskOf(db, root.id), "needs_you", { need: { kind: "confirm-plan" } });
      } else if (way === "failed") {
        const broken = insertTask(gov, SYSTEM, { ...common, parent: task, title: `Broken step ${at}`, goal: `Fail at item ${at}.`, agent: input.agent, state: "failed" });
        setState(gov, task, "needs_you", { need: { kind: "failed-subtask", taskId: broken.id } });
      } else if (way === "memory") {
        db.prepare("INSERT INTO memory_proposals(id, workspace_id, name, title, body, task_id, attempt_id, proposed_by, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(`mp_seed${at}`, input.workspaceId, `seeded-${at}`, `Seeded entry ${at}`, `What was learned of item ${at}.\n\nKeep it short.`, task.id, attempt, input.agent, gov.clock.nowMs());
        setState(gov, task, "done", { result: "Seeded result." });
        setState(gov, taskOf(db, root.id), "done", { result: "Seeded result." });
      } else if (way === "sign-off") {
        setState(gov, task, "needs_you", { need: { kind: "sign-off" }, result: `Seeded result for item ${at}.` });
      } else {
        setState(gov, task, "needs_you", { need: { kind: "checkpoint", reason: "scheduled", summary: `Seeded goal ${at} has run for a while.`, until: gov.clock.nowMs() + 48 * HOUR_MS } });
      }
      return;
    }
    if (kind === "decided") {
      db.prepare("UPDATE attempts SET state='running', engine='fixture', started_at_ms=? WHERE id=?").run(gov.clock.nowMs(), attempt);
      setState(gov, task, "running");
      const short = (at - from) % 10 === 0;
      const call = short ? { tool: "message.send", input: { text: "The daily note is ready." } } : { tool: "git.open-pr", input: { project: "app", title: `Seeded change ${at}`, body: long } };
      const asked = authorizeCall(gov, attemptOf(db, attempt), { callId: "send", effect: "write", ...call });
      db.prepare("UPDATE attempts SET state='succeeded', result='Done.', finished_at_ms=? WHERE id=?").run(gov.clock.nowMs(), attempt);
      decideApproval(gov, db.prepare("SELECT * FROM approvals WHERE id=?").get(asked.approvalId) as ApprovalRow, { state: "approved", actor: { kind: "person", id: input.person }, reason: "", said: {} });
      finishCall(gov, asked.rowId, "succeeded", { sent: true });
      const when = gov.clock.nowMs() - ((at - from) % 29) * DAY_MS - 60_000;
      db.prepare("UPDATE approvals SET created_at_ms=?, decided_at_ms=? WHERE id=?").run(when, when + 30_000, asked.approvalId);
      setState(gov, taskOf(db, task.id), "done", { result: "Sent." });
      setState(gov, taskOf(db, root.id), "done", { result: "Sent." });
      return;
    }
    if (kind === "approvals") {
      db.prepare("UPDATE attempts SET state='running', engine='fixture', started_at_ms=? WHERE id=?").run(gov.clock.nowMs(), attempt);
      setState(gov, task, "running");
      authorizeCall(gov, attemptOf(db, attempt), { callId: "send", tool: "message.send", effect: "write", input: { text: `Seeded message ${at}` } });
      // The run gave up waiting, as one does: its call is decided later and holds no runner meanwhile.
      db.prepare("UPDATE attempts SET state='held', finished_at_ms=? WHERE id=?").run(gov.clock.nowMs(), attempt);
      return;
    }
    const began = gov.clock.nowMs() - 3_000_000;
    db.prepare("UPDATE attempts SET state='succeeded', result='Done.', engine='fixture', started_at_ms=?, finished_at_ms=? WHERE id=?").run(began, began + 60_000, attempt);
    db.prepare("INSERT INTO usage(attempt_id, workspace_id, task_id, agent, model, day, metered_micro_usd, settled_micro_usd, input_tokens, output_tokens, created_at_ms) VALUES (?,?,?,?,'main',?,1000,1000,5000,500,?)")
      .run(attempt, input.workspaceId, task.id, input.agent, new Date(began).toISOString().slice(0, 10), began);
    const report = db.prepare("INSERT INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,'text',?)");
    const said = JSON.stringify({ kind: "text", channel: "assistant", text: "Seeded words of an attempt event. ".repeat(8) });
    for (let n = 1; n <= reports; n += 1) report.run(attempt, n, began + n, said);
    db.prepare("INSERT INTO tool_calls(id, workspace_id, task_id, attempt_id, tool, effect, input_json, input_digest, output_json, outcome, created_at_ms, finished_at_ms) VALUES (?,?,?,?,?,'read',?,?,?,'succeeded',?,?)")
      .run(`${attempt}:q`, input.workspaceId, task.id, attempt, kind === "suspended" ? "task.ask" : "task.note", JSON.stringify({ question: "Which one?" }), "sha256:seed", JSON.stringify({ status: "waiting" }), began, began);
    if (kind === "suspended") {
      setState(gov, task, "needs_you", { need: { kind: "answer", question: `Which one for item ${at}?` } });
      // Four in five have waited long enough to give way to a newer identical goal.
      if (at % 5 !== 0 && waitedHours > 0) db.prepare("UPDATE tasks SET updated_at_ms=? WHERE id IN (?,?)").run(gov.clock.nowMs() - waitedHours * HOUR_MS, task.id, root.id);
    } else {
      setState(gov, task, "done", { result: "Seeded result. ".repeat(40) });
      setState(gov, taskOf(db, root.id), "done", { result: "Seeded result. ".repeat(40) });
    }
  };

  const kinds: readonly Kind[] = ["suspended", "finished", "queued", "parked", "approvals", "decisions", "decided"];
  let at = from;
  for (const kind of kinds) {
    for (let left = input[kind] ?? 0; left > 0; left -= AT_ONCE) {
      tx(db, () => { for (let n = 0; n < Math.min(left, AT_ONCE); n += 1) goal(at++, kind); }, "seed");
    }
  }
  return made;
}

/**
 * One goal that ran for a long time: a task of `agent` with this many runs behind it, each with its usage, ten events, three calls, a note,
 * a check, a kept file and the evidence it counted. Returns the goal.
 */
export function seedLongGoal(gov: Gov, input: Pick<Seed, "workspaceId" | "person" | "agent">, runs: number): string {
  const { db } = gov;
  const { digest } = db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(input.workspaceId) as { digest: `sha256:${string}` };
  const stored = `sha256:${"5".repeat(64)}`;
  return tx(db, () => {
    const common = { workspaceId: input.workspaceId, snapshotDigest: digest, createdBy: input.person };
    const root = insertTask(gov, SYSTEM, { ...common, parent: null, title: "Seeded long goal", goal: "Work through a long list.", agent: null, state: "running" });
    const task = insertTask(gov, SYSTEM, { ...common, parent: root, title: "The long step", goal: "Work through the list.", agent: input.agent, state: "waiting" });
    db.prepare("INSERT OR IGNORE INTO artifacts(digest, bytes, created_at_ms) VALUES (?, 1000, 0)").run(stored);
    const report = db.prepare("INSERT INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,'text',?)");
    const said = JSON.stringify({ kind: "text", channel: "assistant", text: "Seeded words of an attempt event. ".repeat(8) });
    for (let at = 0; at < runs; at += 1) {
      const attempt = queueAttempt(gov, { task, kind: "work", agent: input.agent });
      const began = gov.clock.nowMs() - (runs - at) * 60_000;
      const found = Array.from({ length: 20 }, (_, n) => `call:${at}-${n}`);
      db.prepare("UPDATE attempts SET state='succeeded', result=?, engine='fixture', started_at_ms=?, finished_at_ms=?, payload_json=json_set(payload_json, '$.progress', json(?)) WHERE id=?")
        .run("Done with one more. ".repeat(20), began, began + 50_000, JSON.stringify({ set: found, new: found.length, since: 0, counted: 0 }), attempt);
      db.prepare("INSERT INTO usage(attempt_id, workspace_id, task_id, agent, model, day, metered_micro_usd, settled_micro_usd, input_tokens, output_tokens, created_at_ms) VALUES (?,?,?,?,'main',?,1000,1000,5000,500,?)")
        .run(attempt, input.workspaceId, task.id, input.agent, new Date(began).toISOString().slice(0, 10), began);
      for (let n = 1; n <= 10; n += 1) report.run(attempt, n, began + n, said);
      for (let n = 0; n < 3; n += 1) {
        db.prepare("INSERT INTO tool_calls(id, workspace_id, task_id, attempt_id, tool, effect, input_json, input_digest, output_json, outcome, created_at_ms, finished_at_ms) VALUES (?,?,?,?,'web.fetch','read',?,?,?,'succeeded',?,?)")
          .run(`${attempt}:${n}`, input.workspaceId, task.id, attempt, JSON.stringify({ url: `https://example.com/${at}/${n}` }), "sha256:seed", JSON.stringify({ text: "A seeded answer. ".repeat(30) }), began, began);
      }
      writeNote(gov, task, input.agent, attempt, `Seeded note ${at}.`);
      db.prepare("INSERT INTO checks(task_id, round, by_kind, by_id, attempt_id, pass, findings, created_at_ms) VALUES (?, 1, 'agent', 'checker', ?, 0, 'Not yet.', ?)").run(task.id, attempt, began);
      db.prepare("INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms) VALUES (?,?,?,?,?,'output','text/plain',?)").run(stored, input.workspaceId, task.id, attempt, `part-${at}.txt`, began);
    }
    setState(gov, task, "needs_you", { need: { kind: "answer", question: "Go on?" } });
    return root.id;
  }, "seed");
}

/**
 * One goal with this many steps, each after the one before it, for the goal page at scale: every step has its run (usage, events, calls with
 * inputs and outputs, a note, a kept file) and, but for the last few, a passed check. Of the last steps one failed, one waits for a person's answer
 * and the rest wait their turn. Returns the goal.
 */
export function seedSteps(gov: Gov, input: Pick<Seed, "workspaceId" | "person" | "agent">, steps: number, calls = 6): string {
  const { db } = gov;
  const { digest } = db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(input.workspaceId) as { digest: `sha256:${string}` };
  const stored = `sha256:${"6".repeat(64)}`;
  return tx(db, () => {
    const common = { workspaceId: input.workspaceId, snapshotDigest: digest, createdBy: input.person };
    const root = insertTask(gov, SYSTEM, { ...common, parent: null, title: `Seeded goal of ${steps} steps`, goal: `Work through ${steps} steps.`, agent: null, state: "running" });
    db.prepare("INSERT OR IGNORE INTO artifacts(digest, bytes, created_at_ms) VALUES (?, 1000, 0)").run(stored);
    const report = db.prepare("INSERT INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,'text',?)");
    const said = JSON.stringify({ kind: "text", channel: "assistant", text: "Seeded words of an attempt event. ".repeat(8) });
    const open = Math.min(5, Math.floor(steps / 4));
    let before: string[] = [];
    for (let at = 0; at < steps; at += 1) {
      const late = at - (steps - open);
      const task = insertTask(gov, SYSTEM, { ...common, parent: root, title: `Step ${at + 1} of ${steps}`, goal: `Do step ${at + 1}.`, agent: input.agent, state: "waiting", after: before });
      before = [task.id];
      if (late > 0) continue;
      const attempt = queueAttempt(gov, { task, kind: "work", agent: input.agent });
      const began = gov.clock.nowMs() - (steps - at) * 90_000;
      db.prepare("UPDATE attempts SET state=?, result=?, engine='fixture', started_at_ms=?, finished_at_ms=? WHERE id=?").run(late === 0 ? "failed" : "succeeded", `Step ${at + 1} is done. `.repeat(6), began, began + 60_000, attempt);
      db.prepare("INSERT INTO usage(attempt_id, workspace_id, task_id, agent, model, day, metered_micro_usd, settled_micro_usd, input_tokens, output_tokens, created_at_ms) VALUES (?,?,?,?,'main',?,1000,1000,5000,500,?)")
        .run(attempt, input.workspaceId, task.id, input.agent, new Date(began).toISOString().slice(0, 10), began);
      for (let n = 1; n <= 10; n += 1) report.run(attempt, n, began + n, said);
      for (let n = 0; n < calls; n += 1) {
        db.prepare("INSERT INTO tool_calls(id, workspace_id, task_id, attempt_id, tool, effect, input_json, input_digest, output_json, outcome, created_at_ms, finished_at_ms) VALUES (?,?,?,?,'web.fetch','read',?,?,?,'succeeded',?,?)")
          .run(`${attempt}:${n}`, input.workspaceId, task.id, attempt, JSON.stringify({ url: `https://example.com/${at}/${n}` }), "sha256:seed", JSON.stringify({ text: "A seeded answer. ".repeat(30) }), began + n, began + n);
      }
      writeNote(gov, task, input.agent, attempt, `Seeded note of step ${at + 1}.`);
      db.prepare("INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms) VALUES (?,?,?,?,?,'output','text/plain',?)").run(stored, input.workspaceId, task.id, attempt, `part-${at}.txt`, began);
      if (late === 0) { setState(gov, task, "failed"); continue; }
      if (late === -1 && open > 1) { setState(gov, task, "needs_you", { need: { kind: "answer", question: `Which way for step ${at + 1}?` } }); continue; }
      db.prepare("INSERT INTO checks(task_id, round, by_kind, by_id, attempt_id, pass, findings, created_at_ms) VALUES (?, 1, 'agent', 'checker', ?, 1, 'Fine.', ?)").run(task.id, attempt, began + 61_000);
      setState(gov, task, "done", { result: `Step ${at + 1} is done.` });
    }
    return root.id;
  }, "seed");
}

/**
 * This many questions put to a goal, answered: each a goal of the Play ask with its one step and run, written in the days before, so that the
 * thread of the goal is long.
 */
export function seedAsks(gov: Gov, input: Pick<Seed, "workspaceId" | "person" | "agent">, about: string, turns: number): void {
  const { db } = gov;
  const { digest } = db.prepare("SELECT active_snapshot AS digest FROM workspaces WHERE id=?").get(input.workspaceId) as { digest: `sha256:${string}` };
  tx(db, () => {
    const common = { workspaceId: input.workspaceId, snapshotDigest: digest, createdBy: input.person };
    const report = db.prepare("INSERT INTO attempt_events(attempt_id, seq, at_ms, kind, body_json) VALUES (?,?,?,'text',?)");
    for (let at = 0; at < turns; at += 1) {
      const question = `Question ${at + 1}: how is it going?`;
      const root = insertTask(gov, SYSTEM, { ...common, parent: null, title: question, goal: question, agent: null, state: "running", play: "ask", inputs: { question, about } });
      const task = insertTask(gov, SYSTEM, { ...common, parent: root, title: "Answer", goal: question, agent: "answerer", state: "waiting" });
      const attempt = queueAttempt(gov, { task, kind: "work", agent: "answerer" });
      const began = gov.clock.nowMs() - (turns - at) * 60_000;
      const answer = `Answer ${at + 1}: the work goes on as the record says. `.repeat(3);
      db.prepare("UPDATE attempts SET state='succeeded', result=?, engine='fixture', started_at_ms=?, finished_at_ms=? WHERE id=?").run(answer, began, began + 5000, attempt);
      report.run(attempt, 1, began + 1, JSON.stringify({ kind: "text", channel: "assistant", text: answer }));
      db.prepare("UPDATE tasks SET created_at_ms=? WHERE id IN (?,?)").run(began, root.id, task.id);
      setState(gov, task, "done", { result: answer });
      setState(gov, taskOf(db, root.id), "done", { result: answer });
    }
  }, "seed");
}

/** Seeds a data folder whose Governor is stopped, as its first account, and leaves nothing of it running. */
export async function seedInto(dataDir: string, workspaceId: string, what: Omit<Seed, "workspaceId" | "person" | "agent">, baseUrl = "http://127.0.0.1:3100"): Promise<void> {
  // No model is asked anything while the goals are written.
  const governor = await createGovernor({ dataDir, baseUrl, fetch: (async () => Response.json({ data: [] })) as typeof fetch });
  try {
    const { id } = governor.gov.db.prepare('SELECT id FROM "user" ORDER BY rowid LIMIT 1').get() as { id: string };
    seed(governor.gov, { ...what, workspaceId, person: id, agent: "worker" });
    takeDue(governor.gov.db);
  } finally {
    governor.close();
  }
}
