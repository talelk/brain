import type { DailyDigest } from "@brain/contracts";
import type { Governor } from "../app";
import { getInstance, setInstance, tx } from "../db";
import type { Gov } from "../dispatch";
import { append, SYSTEM } from "../events";
import { errorFields, log } from "../log";
import { COST, REAL_WORK } from "../sql";
import { utcDay } from "../tasks/store";
import { BY_RULE } from "../trust/approvals";
import { activeManifest } from "../workspace/store";

/**
 * The daily digest (docs/model.md, "The daily digest"): what came of the UTC day before in a workspace, the goals that finished and failed,
 * what Brain accepted by itself and what it cost. A person's heads their Inbox (`inbox` answers it, kept in memory per person and day); a
 * workspace with a Teams channel is sent it as one `workspace.digest` event a day, which the outbox delivers to Teams alone.
 */
const DAY_MS = 86_400_000;
/** The facts of a day, without what waits now. */
type DayFacts = Omit<DailyDigest, "day" | "waiting">;

/** The day before the one `nowMs` is in, and where it starts. */
const yesterday = (nowMs: number): { day: string; from: number } => { const day = utcDay(Date.parse(utcDay(nowMs)) - DAY_MS); return { day, from: Date.parse(day) }; };

/** What came of one UTC day in one workspace, read along indexes: `tasks_finished_roots`, `usage_workspace_day` and `approvals_workspace_state`. */
function dayOf(gov: Gov, workspaceId: string, day: string): DayFacts {
  const from = Date.parse(day);
  const to = from + DAY_MS;
  const ended = gov.db.prepare(`SELECT state, COUNT(*) AS n FROM tasks WHERE workspace_id=? AND parent_id IS NULL AND finished_at_ms IS NOT NULL AND finished_at_ms>=? AND finished_at_ms<? AND ${REAL_WORK("created_by")} GROUP BY state`)
    .all(workspaceId, from, to) as Array<{ state: string; n: number }>;
  const cost = gov.db.prepare(`SELECT COALESCE(SUM(${COST}), 0) AS micro FROM usage u WHERE u.workspace_id=? AND u.day=?`).get(workspaceId, day) as { micro: number };
  // An approval lasts a week at most, so one decided in the day was asked within the eight days before its end.
  const learned = gov.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE workspace_id=? AND state='approved' AND created_at_ms>=? AND tool='workspace.fix' AND decided_by=? AND decided_at_ms>=? AND decided_at_ms<?")
    .get(workspaceId, from - 8 * DAY_MS, BY_RULE, from, to) as { n: number };
  const count = (state: string): number => ended.find((one) => one.state === state)?.n ?? 0;
  return { finished: count("done"), failed: count("failed"), learned: learned.n, microUsd: cost.micro };
}

const sum = (days: readonly DayFacts[]): DayFacts => days.reduce((all, one) => ({ finished: all.finished + one.finished, failed: all.failed + one.failed, learned: all.learned + one.learned, microUsd: all.microUsd + one.microUsd }), { finished: 0, failed: 0, learned: 0, microUsd: 0 });
const empty = (facts: DayFacts): boolean => facts.finished === 0 && facts.failed === 0 && facts.learned === 0 && facts.microUsd === 0;

/** The instance key that says a person turned their digest off. */
export const digestOffKey = (userId: string): string => `digest_off:${userId}`;
export const digestOn = (gov: Gov, userId: string): boolean => getInstance(gov.db, digestOffKey(userId)) === undefined;

/** A person's digest of yesterday, kept per person and day; the facts of a day that ended do not change. */
const kept = new WeakMap<Gov, Map<string, DayFacts>>();
export function personalDigest(gov: Gov, userId: string, workspaceIds: readonly string[], waiting: number): DailyDigest | undefined {
  if (!digestOn(gov, userId) || workspaceIds.length === 0) return undefined;
  const { day } = yesterday(gov.clock.nowMs());
  const mine = kept.get(gov) ?? new Map<string, DayFacts>();
  kept.set(gov, mine);
  const key = `${userId}\u0000${day}\u0000${[...workspaceIds].sort().join(",")}`;
  let facts = mine.get(key);
  if (!facts) {
    // A new day forgets the days before.
    for (const old of mine.keys()) if (!old.includes(`\u0000${day}\u0000`)) mine.delete(old);
    facts = sum(workspaceIds.map((id) => dayOf(gov, id, day)));
    mine.set(key, facts);
  }
  return empty(facts) ? undefined : { day, ...facts, waiting };
}

/** Appends the digest of yesterday for each workspace that has a Teams channel and has not had it: the outbox sends it. */
export function digestWorkspaces(gov: Gov): void {
  const { day } = yesterday(gov.clock.nowMs());
  for (const { id } of gov.db.prepare("SELECT id FROM workspaces WHERE status='active'").all() as Array<{ id: string }>) {
    try {
      tx(gov.db, () => {
        const key = `digest_day:${id}`;
        if (getInstance(gov.db, key) === day) return;
        // Looked at once a day, whatever it finds: a manifest is not read again every minute for a workspace that sends nothing.
        setInstance(gov.db, key, day);
        const teams = activeManifest(gov, id).teams;
        if (!teams || teams.digest === false) return;
        const facts = dayOf(gov, id, day);
        if (empty(facts)) return;
        const waiting = (gov.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE workspace_id=? AND state='needs_you'").get(id) as { n: number }).n;
        append(gov.db, { type: "workspace.digest", workspaceId: id, subject: `workspace:${id}`, payload: { day, ...facts, waiting }, actor: SYSTEM });
      });
    } catch (error) { log("error", "digest.failed", { workspaceId: id, ...errorFields(error) }); }
  }
}

export function registerDigest(governor: Governor): void {
  governor.every("digest.daily", 60_000, () => digestWorkspaces(governor.gov));
}
