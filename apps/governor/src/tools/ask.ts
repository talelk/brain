import { mayReceive, type AttemptFailure, type DataLevel, type JsonValue } from "@brain/contracts";
import { accessOf } from "../access";
import { levelOf } from "../attempts/cleared";
import type { Gov } from "../dispatch";
import { REAL_WORK } from "../sql";
import { isReplay, taskOf, type AttemptRow, type TaskRow } from "../tasks/store";
import { isTokenId } from "../auth/tokens";
import { activeManifest, getWorkspace } from "../workspace/store";
import { clearanceOf, cut, dollars } from "./platform";
import { hiderOf } from "./hider";
import { outcomeSaid, ToolRefusal } from "./schema";

/**
 * The read-only tools of the Play `ask` (docs/model.md, "Asking about work"; inputs and outputs in packs/README.md): the goals of the
 * calling task's own workspace, what they came to, how they were checked and what their calls did. Nothing here writes, a goal of another
 * workspace is never reached (every statement names the calling task's workspace), and what is shown is hidden of secrets whole and then
 * cut. A goal that holds more than the models answering the attempt may be sent is left out and counted, as the platform's reads do.
 */
type Input = { readonly [name: string]: JsonValue };
const DAY_MS = 86_400_000;
/** The newest goals looked at for words, however many days were asked for. */
const SCANNED = 300;
const LISTED = 50;
/** The most of a text that is hidden of secrets and searched; a text longer than what is shown is looked at by its start only. */
const LOOKED = 8000;
/** What a cut text gives up at its end, so that the start of a secret the cut split is never shown or searched. */
const MARGIN = 256;
const head = (text: string): string => (text.length > LOOKED ? text.slice(0, LOOKED - MARGIN) : text);

/** Whether the person who asked is still someone who may cause work here: a member or an admin now, or a token or a schedule (which were checked when they were made). */
function mayAsk(gov: Gov, root: TaskRow): boolean {
  const by = root.created_by;
  if (isTokenId(by)) return (accessOf(gov, by, root.workspace_id)?.role ?? "viewer") !== "viewer";
  // A person's id holds no colon: `trigger:`, `heal:`, `learn:` and `eval:` name what else starts goals.
  if (by.includes(":")) return !isReplay(root);
  if (gov.db.prepare('SELECT 1 FROM deactivated_users WHERE user_id=?').get(by)) return false;
  const role = accessOf(gov, by, root.workspace_id)?.role;
  return role === "member" || role === "admin";
}

export function runGoals(gov: Gov, attempt: AttemptRow, task: TaskRow, tool: string, input: Input): JsonValue {
  const { db } = gov;
  const own = taskOf(db, task.root_id);
  if (!mayAsk(gov, own)) throw new ToolRefusal("The person who asked may no longer cause work in this workspace, so nothing of its goals is read for them");
  const workspace = getWorkspace(db, task.workspace_id);
  const clearance = clearanceOf(gov, attempt, task);
  const active = activeManifest(gov, task.workspace_id);
  const levels = new Map<string, DataLevel>();
  /** In a platform workspace a goal's level also depends on what its root read of other workspaces, as the platform tools key it. */
  const keyOf = (goal: Pick<TaskRow, "root_id" | "snapshot_digest">): string => `${goal.snapshot_digest} ${active.platform === undefined ? "" : goal.root_id}`;
  const withheld = new Set<string>();
  /** Whether the models answering this attempt may be sent the goal; what they may not is counted and said. */
  const readable = (goal: Pick<TaskRow, "id" | "workspace_id" | "root_id" | "snapshot_digest">): boolean => {
    const key = keyOf(goal);
    const level = levels.get(key) ?? levels.set(key, levelOf(gov, goal, active)).get(key)!;
    if (mayReceive(clearance, level)) return true;
    withheld.add(goal.id);
    return false;
  };
  const left = (): { readonly withheld?: number } => (withheld.size === 0 ? {} : { withheld: withheld.size });
  const hidden = hiderOf(gov);
  const shown = (text: string | null, max: number): string => cut(text === null ? null : hidden(workspace.id, head(text)), max);
  const link = (id: string): string => `/w/${workspace.slug}/tasks/${id}`;
  const said = (row: { failure_json: string | null }): string => {
    const failure = row.failure_json ? (JSON.parse(row.failure_json) as AttemptFailure) : undefined;
    return failure ? `${failure.reason}${failure.infrastructure ? " (infrastructure)" : ""}: ${shown(failure.detail, 400)}` : "";
  };
  const cost = (ids: readonly string[]): number =>
    dollars((db.prepare(`SELECT COALESCE(SUM(COALESCE(settled_micro_usd, metered_micro_usd)), 0) AS micro FROM usage WHERE task_id IN (${ids.map(() => "?").join(",")})`).get(...ids) as { micro: number }).micro);

  if (tool === "goal.list") {
    const days = Math.min(90, Math.max(1, (input["days"] as number | undefined) ?? 7));
    const limit = Math.min(LISTED, Math.max(1, (input["limit"] as number | undefined) ?? 20));
    const state = (input["state"] as string | undefined) ?? null;
    const wanted = ((input["query"] as string | undefined) ?? "").toLowerCase().split(/\s+/u).filter((word) => word.length > 1);
    const rows = db.prepare(`SELECT id, workspace_id, root_id, snapshot_digest, substr(title, 1, ${LOOKED}) AS title, substr(goal, 1, ${LOOKED}) AS goal, state, play, substr(result, 1, ${LOOKED}) AS result, created_at_ms AS at FROM tasks
      WHERE workspace_id=? AND parent_id IS NULL AND created_at_ms>=? AND (? IS NULL OR state=?) AND id != ? AND ${REAL_WORK("created_by")}
      ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`).all(task.workspace_id, gov.clock.nowMs() - days * DAY_MS, state, state, own.id, SCANNED) as Array<Pick<TaskRow, "id" | "workspace_id" | "root_id" | "snapshot_digest" | "title" | "goal" | "state" | "play" | "result"> & { at: number }>;
    // What a person may not be sent is left out before the words are looked for, so that the words say nothing of it. A search is answered
    // only by what can be shown: otherwise asking for a part of a secret would say whether it is there.
    const found = rows.filter(readable).map((row) => ({ ...row, title: hidden(workspace.id, head(row.title)), goal: hidden(workspace.id, head(row.goal)), result: row.result === null ? null : hidden(workspace.id, head(row.result)) }))
      .filter((row) => wanted.every((word) => `${row.title} ${row.goal} ${row.result ?? ""}`.toLowerCase().includes(word)))
      .slice(0, limit);
    // The scan stops at SCANNED goals: the answer says how far back it looked, so that the words can be tried on a shorter period or a state.
    const stopped = rows.length === SCANNED ? { cut: true, back_to: new Date(rows[rows.length - 1]!.at).toISOString() } : {};
    const ids = found.map((row) => row.id);
    // One look for the costs of the listed goals: a goal's cost is that of the tasks under it.
    const spent = new Map<string, number>();
    if (ids.length > 0) {
      for (const row of db.prepare(`SELECT t.root_id AS root, COALESCE(SUM(COALESCE(u.settled_micro_usd, u.metered_micro_usd)), 0) AS micro FROM tasks t JOIN usage u ON u.task_id = t.id WHERE t.root_id IN (${ids.map(() => "?").join(",")}) GROUP BY t.root_id`).all(...ids) as Array<{ root: string; micro: number }>) spent.set(row.root, dollars(row.micro));
    }
    return {
      ...left(),
      ...stopped,
      goals: found.map((row) => ({ id: row.id, title: cut(row.title, 200), state: row.state, play: row.play, created: new Date(row.at).toISOString(), goal: cut(row.goal, 300), result: cut(row.result, 400), cost_usd: spent.get(row.id) ?? 0, link: link(row.id) })),
    };
  }

  // goal.get
  const row = db.prepare("SELECT * FROM tasks WHERE id=? AND workspace_id=?").get(input["id"] as string, task.workspace_id) as TaskRow | undefined;
  // Another workspace's goal and a goal that does not exist are refused in the same words: whether it exists is not told.
  const missing = (): ToolRefusal => new ToolRefusal(`This workspace has no goal ${input["id"] as string}; goal.list lists them, with the full id`);
  if (!row || isReplay(row) || row.id === own.id) throw missing();
  if (row.parent_id !== null) throw new ToolRefusal(`${row.id} is a step of the goal ${row.root_id}: read that goal`);
  if (!readable(row)) throw new ToolRefusal(`Brain does not show ${row.id}: it holds more sensitive data than the models that may answer this attempt may be sent`);
  const tree = "WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)";
  const ids = (db.prepare(`${tree} SELECT id FROM tree LIMIT 200`).all(row.id) as Array<{ id: string }>).map((one) => one.id);
  const marks = ids.map(() => "?").join(",");
  return {
    id: row.id, title: shown(row.title, 200), state: row.state, play: row.play, created: new Date(row.created_at_ms).toISOString(), ...(row.finished_at_ms === null ? {} : { finished: new Date(row.finished_at_ms).toISOString() }),
    goal: shown(row.goal, 2000), result: shown(row.result, 3000), cost_usd: cost(ids), link: link(row.id),
    steps: (db.prepare(`SELECT id, title, agent, state, result FROM tasks WHERE id IN (${marks}) AND id != ? ORDER BY rowid LIMIT 30`).all(...ids, row.id) as Array<{ id: string; title: string; agent: string | null; state: string; result: string | null }>)
      .map((one) => ({ id: one.id, title: shown(one.title, 200), agent: one.agent, state: one.state, result: shown(one.result, 400) })),
    checks: (db.prepare(`SELECT round, by_id, pass, findings FROM checks WHERE task_id IN (${marks}) ORDER BY id DESC LIMIT 10`).all(...ids) as Array<{ round: number; by_id: string; pass: number; findings: string }>)
      .map((one) => ({ round: one.round, by: one.by_id, pass: one.pass === 1, findings: shown(one.findings, 600) })),
    failures: (db.prepare(`SELECT task_id, agent, failure_json FROM attempts WHERE task_id IN (${marks}) AND failure_json IS NOT NULL ORDER BY rowid DESC LIMIT 10`).all(...ids) as Array<{ task_id: string; agent: string; failure_json: string | null }>)
      .map((one) => ({ task: one.task_id, agent: one.agent, said: said(one) })),
    evidence: (db.prepare(`SELECT task_id, tool, effect, outcome, output_json FROM tool_calls WHERE task_id IN (${marks}) ORDER BY rowid LIMIT 20`).all(...ids) as Array<{ task_id: string; tool: string; effect: string; outcome: string; output_json: string | null }>)
      .map((one) => ({ task: one.task_id, tool: one.tool, effect: one.effect, outcome: outcomeSaid(one.outcome, one.output_json), output: shown(one.output_json, 300) })),
    ...left(),
  };
}
