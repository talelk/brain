import type { AttemptFailure, AttemptUsage, LimitHit } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { agentRemainder, goalOf, roundUse } from "../tasks/budget";
import { storageOf } from "../tasks/storage";
import { payloadOf, taskOf, type AttemptRow } from "../tasks/store";
import { capOf, spentBesides } from "../trust/usage";
import { activeManifest, manifestOf } from "../workspace/store";
import { COST } from "../sql";

/** The share of a bound at which an attempt that failed is taken to have run into it: the wrap-up and the last call end near it, not on it. */
const NEAR = { tokens: 0.9, microUsd: 0.98, activeMs: 0.9 } as const;

/** What stopped an attempt that failed: the limit, its value and what was used (docs/model.md, Limits), with the cause `budget` for one that waits for room. A failure no limit explains is returned as it came. */
export function withLimit(gov: Gov, attempt: AttemptRow, failure: AttemptFailure, reported: AttemptUsage): AttemptFailure {
  if (failure.reason === "stopped") return failure;
  // A sandbox that ran out of memory says so itself, with what it had.
  if (failure.cause === "memory") return failure;
  // A file the goal had no storage for ended it: the limit is the goal's storage, said in bytes.
  if (failure.limit?.name === "storage") {
    const { bytes, limitBytes } = storageOf(gov, taskOf(gov.db, taskOf(gov.db, attempt.task_id).root_id));
    return { ...failure, limit: { name: "storage", value: limitBytes ?? 0, used: bytes } };
  }
  // A daily cap that is used up explains a refused call however the engine took the refusal: the work waits for room (docs/model.md, "Recovering from a failure").
  const active = activeManifest(gov, attempt.workspace_id);
  const cap = capOf(active);
  const refusedCall = failure.reason === "limit" || failure.reason === "model-refused" || failure.reason === "engine";
  if (refusedCall && cap > 0 && spentBesides(gov, attempt.workspace_id, attempt.id) >= cap) {
    return { ...failure, reason: "limit", cause: "budget", infrastructure: false, limit: { name: "workspace.daily_spend_usd", value: active.limits.daily_spend_usd, used: spentBesides(gov, attempt.workspace_id, attempt.id) / 1_000_000 } };
  }
  if (failure.infrastructure) return failure;
  const { allowance, run, lost } = payloadOf(attempt);
  const task = taskOf(gov.db, attempt.task_id);
  const manifest = manifestOf(gov, task.snapshot_digest);
  const row = gov.db.prepare(`SELECT COALESCE(u.input_tokens + u.output_tokens, 0) AS tokens, COALESCE(${COST}, 0) AS micro FROM usage u WHERE u.attempt_id=?`).get(attempt.id) as { tokens: number; micro: number } | undefined;
  const tokens = Math.max(row?.tokens ?? 0, reported.inputTokens + reported.outputTokens);
  const micro = Math.max(row?.micro ?? 0, reported.microUsd);
  const ran = (lost?.ms ?? 0) + (run?.startedAt === undefined ? 0 : gov.clock.nowMs() - run.startedAt);
  const hit = (limit: LimitHit): AttemptFailure => ({ ...failure, reason: "limit", limit });
  // The money limits explain only a refusal or an end the attempt chose; a failed setup or a lost runner has other causes.
  const refused = refusedCall;
  if (!refused && failure.reason !== "timeout") return failure;
  if (!allowance || !manifest.agents[attempt.agent]) return failure;
  const near = { tokens: allowance.tokens > 0 && tokens >= allowance.tokens * NEAR.tokens, microUsd: allowance.microUsd > 0 && micro >= allowance.microUsd * NEAR.microUsd, activeMs: allowance.activeMs > 0 && ran >= allowance.activeMs * NEAR.activeMs };
  // A bound its goal set ended it: its work goes on once the goal may use more.
  const goal = goalOf(gov, task, gov.clock.nowMs(), new Map());
  const byGoal = (allowance.goal ?? []).find((kind) => near[kind] && (kind === "activeMs" ? failure.reason === "timeout" : refused));
  if (byGoal && goal) {
    const name = byGoal === "tokens" ? "goal.tokens" : byGoal === "microUsd" ? "goal.spend_usd" : "goal.active_time";
    const unit = byGoal === "microUsd" ? 1_000_000 : 1;
    return { ...hit({ name, value: goal.limits[byGoal] / unit, used: goal.used[byGoal] / unit }), cause: "budget" };
  }
  if (!refused) return failure;
  const { limits } = agentRemainder(gov, attempt, manifest);
  const before = roundUse(gov.db, attempt);
  const agent = { agent: attempt.agent };
  if (limits.spend_usd > 0 && near.microUsd) return hit({ name: "agent.spend_usd", value: limits.spend_usd, used: (before.microUsd + micro) / 1_000_000, ...agent });
  // The gateway refuses past the tokens, so there that limit explains a refusal too.
  if (limits.tokens > 0 && allowance.tokens > 0 && (tokens >= allowance.tokens || (failure.reason === "limit" && near.tokens))) return hit({ name: "agent.tokens", value: limits.tokens, used: before.tokens + tokens, ...agent });
  return failure.reason === "limit" && limits.turns > 0 ? hit({ name: "agent.turns", value: limits.turns, used: null, ...agent }) : failure;
}
