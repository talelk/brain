import { type Digest, signStoreGrant, type SnapshotManifest } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { pinsOf } from "../evaluation/run";
import { repoPath } from "../integrations/github";
import { type AttemptRow, json, taskOf, type TaskRow } from "../tasks/rows";
import { manifestOf } from "../workspace/store";

/** What of its projects' code an attempt starts from (docs/architecture.md section 6): the commits, the changes of earlier work, and the grants that reach them. */

/** The secret that fetches and pushes a project: its own `credential`, or the workspace's `[github]` one when it names none (docs/model.md). */
export const credentialOf = (manifest: SnapshotManifest, project: SnapshotManifest["projects"][number]): SnapshotManifest["projects"][number]["credential"] => project.credential ?? manifest.github?.credential;

/**
 * How long a git store token lasts at least, and the step its expiry moves in: a token lasts 30 to 60 minutes, and every renewal of a lease
 * within one step answers the same token. An attempt whose lease is renewed always holds one that lasts; one that is lost holds nothing
 * that lasts past the hour.
 */
const STORE_TOKEN_STEP_SECONDS = 30 * 60;

/** The grant an attempt fetches states from the git store and pushes its own with, as its offer and each renewal of its lease give it. */
export const storeTokenOf = (privateKeyPem: string, grant: { readonly workspaceId: string; readonly goalId: string; readonly attemptId: string }, nowMs: number): string =>
  signStoreGrant({ ...grant, expiresAt: (Math.floor(nowMs / 1000 / STORE_TOKEN_STEP_SECONDS) + 2) * STORE_TOKEN_STEP_SECONDS }, privateKeyPem);

/**
 * The tasks a task starts from: every task it waits for, directly or through another, oldest first. A check of a whole goal (`whole`) starts
 * from every task under it.
 */
function inheritedTasks(db: Db, task: TaskRow, whole: boolean): string[] {
  const seen = new Map<string, number>();
  const walk = (taskId: string): void => {
    const next = db.prepare(`SELECT t.id, t.rowid AS at FROM tasks t WHERE t.id IN (SELECT waits_for FROM task_deps WHERE task_id=?)
      OR (t.parent_id=? AND (SELECT agent FROM tasks WHERE id=?) IS NULL)`).all(taskId, taskId, taskId) as Array<{ id: string; at: number }>;
    for (const row of next) {
      if (seen.has(row.id)) continue;
      seen.set(row.id, row.at);
      walk(row.id);
    }
  };
  if (whole) walk(task.id);
  for (const { waits_for: id } of db.prepare("SELECT waits_for FROM task_deps WHERE task_id=?").all(task.id) as Array<{ waits_for: string }>) {
    if (!seen.has(id)) {
      seen.set(id, (db.prepare("SELECT rowid AS at FROM tasks WHERE id=?").get(id) as { at: number }).at);
      walk(id);
    }
  }
  return [...seen].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

const pushedBy = (payload: string): Record<string, string> | undefined => (JSON.parse(payload) as { stateCommits?: Record<string, string> }).stateCommits;
/** The state commits of an attempt, when it left a change. */
export const stateOf = (payload: string): Record<string, string> | undefined => { const commits = pushedBy(payload); return commits && Object.keys(commits).length > 0 ? commits : undefined; };

/**
 * What the task's work last pushed, which the next run goes on from: the attempt's own when it is offered again, else that of the newest
 * earlier attempt of the task that pushed, or that ended with no change (then nothing, whatever an older one pushed).
 */
export function earlierState(db: Db, task: TaskRow, attempt: AttemptRow): { attemptId: string; commits: Record<string, string> } | undefined {
  const earlier = attempt.kind === "work" && pushedBy(attempt.payload_json) ? { id: attempt.id, payload: attempt.payload_json }
    : db.prepare("SELECT id, payload_json AS payload FROM attempts WHERE task_id=? AND kind='work' AND candidate IS ? AND id != ? AND json_type(payload_json, '$.stateCommits') IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(task.id, attempt.candidate, attempt.id) as { id: string; payload: string } | undefined;
  const commits = earlier && stateOf(earlier.payload);
  return earlier && commits ? { attemptId: earlier.id, commits } : undefined;
}

/** The state commits a task starts from: those of the attempts whose changes were accepted, oldest first, each once. */
export function inheritedStates(db: Db, task: TaskRow, whole: boolean): Array<{ attemptId: string; commits: Record<string, string> }> {
  const states: Array<{ attemptId: string; commits: Record<string, string> }> = [];
  for (const id of inheritedTasks(db, task, whole)) {
    // What a dropped (or skipped) task changed is handed to nobody.
    const attempt = db.prepare("SELECT a.id, a.working_copy AS patch, a.payload_json AS payload FROM checks c JOIN attempts a ON a.id = c.attempt_id JOIN tasks t ON t.id = c.task_id WHERE c.task_id=? AND c.pass=1 AND t.result IS NOT 'skipped' ORDER BY c.id DESC LIMIT 1").get(id) as { id: string; patch: Digest | null; payload: string } | undefined;
    const commits = attempt?.patch ? stateOf(attempt.payload) : undefined;
    if (attempt && commits && !states.some((state) => state.attemptId === attempt.id)) states.push({ attemptId: attempt.id, commits });
  }
  return states;
}

/** The commit each project is worked on at: the head of the pull request that started the goal, else the commit the goal's first attempt found. */
export function baseCommits(gov: Gov, root: TaskRow, manifest: SnapshotManifest): Record<string, string> {
  const { db } = gov;
  // The commits a case pins its replay to come first: a replay does not move with the branch.
  const commits: Record<string, string> = Object.fromEntries(Object.entries(pinsOf(gov, root)).filter(([project]) => manifest.projects.some((one) => one.name === project)));
  const delivery = json<{ delivery?: { repository?: { full_name?: unknown }; pull_request?: { head?: { sha?: unknown } } } }>(root.inputs_json)?.delivery;
  const head = delivery?.pull_request?.head?.sha;
  if (typeof head === "string" && typeof delivery?.repository?.full_name === "string") {
    for (const project of manifest.projects) if (repoPath(project.repo) === delivery.repository.full_name.toLowerCase()) commits[project.name] = head;
  }
  for (const row of db.prepare("SELECT a.base_commits_json AS commits FROM attempts a JOIN tasks t ON t.id = a.task_id WHERE t.root_id=? AND a.base_commits_json IS NOT NULL ORDER BY a.rowid").all(root.id) as Array<{ commits: string }>) {
    for (const [project, commit] of Object.entries(JSON.parse(row.commits) as Record<string, string>)) commits[project] ??= commit;
  }
  return commits;
}
export const baseCommitOf = (gov: Gov, task: TaskRow, project: string): string | undefined => baseCommits(gov, taskOf(gov.db, task.root_id), manifestOf(gov, task.snapshot_digest))[project];
