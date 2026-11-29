import { MAX_SLICES, type LimitHit } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { microUsd } from "../trust/usage";
import { manifestOf } from "../workspace/store";
import { agentRemainder, gaveUp, roundUse } from "./budget";
import { latestNote, sinceOf } from "./checkpoint";
import { failureOf, payloadOf, taskOf, type AttemptRow, type TaskRow } from "./store";

/**
 * The work of a task cut into slices (docs/model.md, "Long work"): whether a slice moved the work on, when it has stopped moving, and when a
 * round has used all its agent may. A slice moved the work on when its runner found the working copy or `/out` changed, or when a call
 * succeeded in it that the slice before had not made.
 */

const workOf = "task_id=? AND kind='work' AND candidate IS ? AND round=?";
/** The slice of the same work that came before one, and how many there were up to it, since the work was last given up. */
function slices(db: Db, attempt: AttemptRow): { before: AttemptRow | undefined; count: number } {
  const rows = db.prepare(`SELECT * FROM attempts WHERE ${workOf} AND rowid <= (SELECT rowid FROM attempts WHERE id=?) ORDER BY rowid DESC`)
    .all(attempt.task_id, attempt.candidate, attempt.round, attempt.id) as AttemptRow[];
  const given = rows.findIndex((row) => gaveUp(failureOf(row), payloadOf(row).retried === true));
  const cut = (given < 0 ? rows : rows.slice(0, given)).filter((row) => payloadOf(row).yield?.reason === "slice");
  return { before: cut[1], count: cut.length };
}

/** The calls that succeeded in an attempt, the engine's own and the workspace's, each as its name and input. */
function callsOf(db: Db, attemptId: string): Set<string> {
  const calls = new Set((db.prepare("SELECT tool, input_digest AS input FROM tool_calls WHERE attempt_id=? AND outcome='succeeded'").all(attemptId) as Array<{ tool: string; input: string }>).map((call) => `${call.tool}\n${call.input}`));
  const open = new Map<string, string>();
  for (const { body } of db.prepare("SELECT body_json AS body FROM attempt_events WHERE attempt_id=? AND kind IN ('native.call','native.result') ORDER BY seq").iterate(attemptId) as IterableIterator<{ body: string }>) {
    const event = JSON.parse(body) as { kind: string; callId: string; name?: string; input?: unknown; ok?: boolean };
    if (event.kind === "native.call") open.set(event.callId, `${event.name}\n${JSON.stringify(event.input)}`);
    else if (event.ok === true) { const call = open.get(event.callId); if (call !== undefined) calls.add(call); }
  }
  return calls;
}

const sliceLimit = (used: number): LimitHit => ({ name: "slices", value: MAX_SLICES, used });
/** The cap on the slices of a round, when the one that has just ended was the last it allows; null for any other attempt. */
export function slicesSpent(gov: Gov, attempt: AttemptRow): LimitHit | null {
  if (payloadOf(attempt).yield?.reason !== "slice") return null;
  const { count } = slices(gov.db, attempt);
  return count >= MAX_SLICES ? sliceLimit(count) : null;
}

/**
 * What follows a slice that has just ended, noting on it whether it moved the work on: `stalled` when neither it nor the slice before did
 * (since a person last let the goal continue), `capped` when the round has been cut as often as it may; null when the work goes on.
 */
export function judgeSlice(gov: Gov, task: TaskRow, attempt: AttemptRow): { next: "stalled"; summary: string } | { next: "capped"; limit: LimitHit } | null {
  const { db } = gov;
  const { before, count } = slices(db, attempt);
  const earlier = before ? callsOf(db, before.id) : new Set<string>();
  const progress = payloadOf(attempt).yield?.changed === true || [...callsOf(db, attempt.id)].some((call) => !earlier.has(call));
  db.prepare("UPDATE attempts SET payload_json=json_set(payload_json, '$.progress', json(?)) WHERE id=?").run(String(progress), attempt.id);
  if (count >= MAX_SLICES) return { next: "capped", limit: sliceLimit(count) };
  if (progress || !before || payloadOf(before).progress !== false) return null;
  const root = taskOf(db, task.root_id);
  if (before.created_at_ms < sinceOf(gov, root).at) return null;
  return { next: "stalled", summary: `The last two slices of "${task.title}" left no file changed and made no call that had not been made: the work does not seem to move on. Continue to give it more time, change the goal, or stop it.${latestNote(gov, root)}` };
}

/** The limit of its agent that the work of a round has used up by the end of an attempt, or null while some is left of each. */
export function roundSpent(gov: Gov, task: TaskRow, attempt: AttemptRow): LimitHit | null {
  const manifest = manifestOf(gov, task.snapshot_digest);
  if (!manifest.agents[attempt.agent]) return null;
  const { limits } = agentRemainder(gov, attempt, manifest);
  const used = roundUse(gov.db, attempt, true);
  const agent = attempt.agent;
  if (limits.tokens > 0 && used.tokens >= limits.tokens) return { name: "agent.tokens", value: limits.tokens, used: used.tokens, agent };
  if (limits.turns > 0 && used.turns >= limits.turns) return { name: "agent.turns", value: limits.turns, used: used.turns, agent };
  return limits.spend_usd > 0 && used.microUsd >= microUsd(limits.spend_usd) ? { name: "agent.spend_usd", value: limits.spend_usd, used: used.microUsd / 1_000_000, agent } : null;
}
