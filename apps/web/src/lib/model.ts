import { SET_UP_PLAY } from "@brain/contracts/setup";
import type { FailureBucket, InsightDays, Role, Task, TaskNeed, TaskState } from "@brain/contracts";
import { BUNDLED_ENGINES } from "@brain/contracts/engines";

/**
 * The few values of the model the screens enumerate. They are written here, typed by the contract, because importing values from
 * `@brain/contracts` would pull its hashing code (node:crypto) into the browser bundle.
 */
/** The states in the order a person is served: what waits for them, what failed, what is under way, what ended. */
export const TASK_STATES = ["needs_you", "failed", "running", "ready", "waiting", "stopped", "done"] as const satisfies readonly TaskState[];
export const ROLES = ["viewer", "member", "admin"] as const satisfies readonly Role[];
export const roleAtLeast = (have: Role, need: Role): boolean => ROLES.indexOf(have) >= ROLES.indexOf(need);
export const INSIGHT_DAYS = [7, 30, 90] as const satisfies readonly InsightDays[];
export const FAILURE_BUCKETS = ["limits", "stalled", "setup", "engine", "checks", "other"] as const satisfies readonly FailureBucket[];
export const NATIVE_LEVELS = ["none", "read", "all"] as const;
export const ENGINES = BUNDLED_ENGINES;
export { isSlug, slugify, slugifyTool } from "@brain/contracts/slug";

/** A model as it is named everywhere: the entry of `brain.toml` and, when it says more, what the entry calls. */
export const modelLabel = (entry: { readonly name: string; readonly model: string }): string => (entry.model === "" || entry.model === entry.name ? entry.name : `${entry.name} (${entry.model})`);

/** The role it takes to direct a task (steer, answer, change, retry it): a set-up writes the workspace's files, so it is an admin's. */
export const directingRole = (task: { readonly play: string | null }): "admin" | "member" => (task.play === SET_UP_PLAY ? "admin" : "member");

/** Whether a person with this role takes this decision: a viewer none, and a change of the workspace's files, or anything of a set-up, only an admin. */
export const mayDecide = (role: Role, need: TaskNeed, record: Task | undefined): boolean =>
  roleAtLeast(role, need.kind === "approval" && record?.approvals.find((entry) => entry.id === need.approvalId)?.tool === "workspace.fix" ? "admin" : record ? directingRole(record) : "member");

/** Whether what waits is the check of a whole goal against what done means. */
export const ofGoal = (need: TaskNeed, task: Task): boolean => need.kind === "check" && task.parentId === null && task.outcome !== null;
