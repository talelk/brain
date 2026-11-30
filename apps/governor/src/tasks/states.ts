import { GOAL_LIMITS } from "@brain/contracts";

/**
 * The attempts under way, as a condition on a `state` column. It stands alone: statements built when their module loads use it, and the
 * work modules import one another.
 */
export const ACTIVE_ATTEMPT = "('queued','offered','running')";
/**
 * A condition on a task's `needs_json`: a checkpoint a used-up limit of its goal opened. One that a cap on sub-tasks opened holds only the
 * task that met it.
 */
export const SPENT = `json_extract(needs_json, '$.reason')='budget' AND json_extract(needs_json, '$.limit') IN (${GOAL_LIMITS.map((name) => `'${name}'`).join(",")})`;
