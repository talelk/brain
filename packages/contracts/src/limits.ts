/** The limits of docs/model.md ("Limits"): their defaults, and what a notice says when one stops or delays work. */

/** Generous on purpose: no money cap, no cap on tasks at once (runner slots set the pace), and room for a long answer. */
export const LIMIT_DEFAULTS = {
  daily_spend_usd: 0,
  running_tasks: 0,
  healing_per_day: 5,
  learning_per_day: 1,
  turns: 100,
  tokens: 2_000_000,
  spend_usd: 0,
  max_rounds: 3,
  /** The limits of a whole goal; 0 is none. */
  goal_spend_usd: 0,
  goal_tokens: 0,
  goal_active_time: "0",
  goal_elapsed_time: "0",
  max_subtasks: 50,
  max_depth: 4,
  /** Tokens a goal may use without finding anything new before a person is asked; 0 never asks. */
  stagnation_tokens: 300_000,
  /** The bytes a goal's files may take, in MB; 0 is no limit. */
  goal_storage_mb: 2048,
  /** Days with nothing happening after which an unfinished goal is archived; 0 never. */
  archive_after_days: 90,
} as const;
/** What `[routing]` of an agent asks of a cheaper model before it is used, where the file says nothing. */
export const ROUTING_DEFAULTS = { min_acceptance: 0.8, min_samples: 10 } as const;

/** How many days Brain keeps what is large of an ended goal, and then its proof (`brain.toml [retention]`); 0 keeps for good. */
export const RETENTION_DEFAULTS = { bytes_days: 7, proof_days: 365 } as const;
export const MEGABYTE = 1_048_576;
/** One attempt that gets the same answer to the same call this often is told so, and at the second number it ends as stalled. */
export const REPEAT_WARN = 4;
export const REPEAT_STOP = 8;
/** A time a limit holds: minutes, hours or days (`90m`, `4h`, `7d`), or `0` for none. */
export const DURATION = /^(?:0|[1-9]\d{0,4}[mhd])$/u;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export const durationMs = (text: string): number => (text === "0" ? 0 : Number(text.slice(0, -1)) * UNIT_MS[text.slice(-1) as keyof typeof UNIT_MS]);
/** What bounds the tokens where a model nothing puts a price on may be called: money cannot bound them, so a token limit always does. */
export const UNPRICED_BOUNDS = { agentTokens: 2_000_000, goalTokens: 5_000_000 } as const;
/** The least of a goal's limit an attempt is started with: a goal with less left, or less than the whole of a smaller limit, has used it up. */
export const GOAL_FLOORS = { microUsd: 50_000, tokens: 20_000, activeMs: 60_000, elapsedMs: 60_000 } as const;
/** The most slices the work of one round is cut into. */
export const MAX_SLICES = 100;
/** How long a retry waits after an infrastructure failure, by the number of the retry: 5 s, 20 s, 80 s, 5, 15 and 30 minutes, then an hour (about six hours in all). */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 20_000, 80_000, 300_000, 900_000, 1_800_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000];
/** An attempt that failed for an infrastructure reason is tried again until it has been tried this many times in all. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A model's context window, and the share of it at which a long conversation is compacted, when `[[model]]` says nothing. */
export const MODEL_DEFAULTS = { context_tokens: 200_000, compact_at: 0.7 } as const;
/** The share of its allowance an attempt may use before it is to write its answer: engines refuse further tool calls, and the gateway refuses the calls of an agent's commands. */
export const WRAP_UP_SHARE = 0.8;
/**
 * Progressive tool discovery (docs/model.md, "An agent"): a session lists every tool of an agent with no more than this many; above it, the
 * ones its task names, the board's, memory's and the best `DISCOVERY_MATCHES` by words, and the model finds the others, at most
 * `DISCOVERY_FOUND` at a search.
 */
export const DISCOVERY_ABOVE = 20;
export const DISCOVERY_MATCHES = 12;
export const DISCOVERY_FOUND = 8;
export const TOOL_DISCOVERY = ["auto", "all"] as const;
export type ToolDiscovery = (typeof TOOL_DISCOVERY)[number];
/** The names whose engine form a session's two tools of discovery take, so no tool of a workspace may have them. */
export const DISCOVERY_NAMES: readonly string[] = ["tools.find", "tools.call"];
/** The longest the answer of a `read` tool may be reused (`tool.toml` `cache`). */
export const MAX_CACHE_MS = 7 * 86_400_000;
/** The longest reply a model may write in one call, unless the agent's `tokens` is smaller. */
export const MAX_REPLY_TOKENS = 32_768;

/** The limits of a whole goal that its work consumes. */
export const GOAL_LIMITS = ["goal.spend_usd", "goal.tokens", "goal.active_time", "goal.elapsed_time"] as const;
export type GoalLimitName = (typeof GOAL_LIMITS)[number];
export const LIMIT_NAMES = ["agent.turns", "agent.tokens", "agent.spend_usd", "agent.memory_mb", "workspace.daily_spend_usd", "workspace.running_tasks", ...GOAL_LIMITS, "goal.max_subtasks", "goal.max_depth", "storage", "step.max_rounds", "slices", "attempts"] as const;
export type LimitName = (typeof LIMIT_NAMES)[number];
/** What stopped an attempt: the limit, its value, what was used (null when not known) and, for an agent's limit, the agent. Money is in dollars, time in milliseconds, storage in bytes and a sandbox's memory in MB. */
export interface LimitHit { readonly name: LimitName; readonly value: number; readonly used: number | null; readonly agent?: string | undefined }

export const PRIORITIES = ["low", "normal", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];
