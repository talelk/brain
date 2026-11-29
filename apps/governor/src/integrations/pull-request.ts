import { secretName, signStoreGrant, type Digest, type JsonValue, type SnapshotManifest, gitAuthorization } from "@brain/contracts";
import git, { type HttpClient } from "isomorphic-git";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseCommitOf, credentialOf } from "../attempts/offer";
import { tx } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";
import { attemptOf, type AttemptRow, type TaskRow } from "../tasks/store";
import type { PullRequestChange } from "../trust/approvals";
import { linkArtifact, putArtifact, readArtifact } from "../trust/artifacts";
import { readSecret } from "../trust/secrets";
import { mayHaveHappened, ToolRefusal, UnknownOutcome } from "../tools/schema";
import { manifestOf } from "../workspace/store";
import { repoPath } from "./github";

/**
 * `git.open-pr` (docs/architecture.md section 8): code changes leave a task only here. The Governor clones the project at the commit the
 * task worked on, fetches the state commit the approval was given for from the git store, makes one commit of its tree on the project's commit,
 * pushes `brain/<task id>` with the project's credential and opens the pull request through the GitHub API. Nothing merges.
 */

/** The part of a diff that concerns one project: the file sections (each starts at a `diff --git` line) whose paths start with `<project>/`. */
function projectDiff(diff: Uint8Array, project: string): Buffer {
  const buffer = Buffer.from(diff);
  const starts: number[] = [];
  for (let at = buffer.indexOf("diff --git "); at >= 0; at = buffer.indexOf("diff --git ", at + 1)) if (at === 0 || buffer[at - 1] === 0x0a) starts.push(at);
  const mine = starts.flatMap((start, index) => {
    const line = buffer.subarray(start, buffer.indexOf("\n", start)).toString("latin1");
    return line.startsWith(`diff --git a/${project}/`) || line.startsWith(`diff --git "a/${project}/`) ? [buffer.subarray(start, starts[index + 1] ?? buffer.length)] : [];
  });
  return Buffer.concat(mine);
}

/**
 * What a pull request of this attempt would carry: the diff of the project the approver reads (stored as an artifact), the state commit that was
 * pushed to the store (the one the attempt's runner said with the call, else what the attempt or the task's earlier attempt last pushed), and the
 * commit the change is made on: the one the attempt's working copy stands on, as its runner said with the call (`commits`), else the one the goal
 * already works on. A goal's first attempt has reported none before it ends, so only its runner knows it.
 */
export function pullRequestChange(gov: Gov, attempt: AttemptRow, task: TaskRow, projectName: string, commits: Readonly<Record<string, string>> = {}, states: Readonly<Record<string, string>> = {}): PullRequestChange {
  const { db } = gov;
  // What can be told before anyone is asked is told now: the project must be one this workspace may change.
  const project = writable(gov, task, projectName);
  const earlier = db.prepare("SELECT working_copy AS diff, payload_json AS payload FROM attempts WHERE task_id=? AND kind='work' AND working_copy IS NOT NULL AND candidate IS ? ORDER BY rowid DESC LIMIT 1").get(task.id, attempt.candidate) as { diff: Digest; payload: string } | undefined;
  const own = (db.prepare("SELECT digest FROM artifact_links WHERE attempt_id=? AND kind='patch' ORDER BY id DESC LIMIT 1").get(attempt.id) as { digest: Digest } | undefined)?.digest ?? earlier?.diff;
  const stateCommit = states[project.name] ?? (JSON.parse(attempt.payload_json) as { stateCommits?: Record<string, string> }).stateCommits?.[project.name] ?? (earlier ? (JSON.parse(earlier.payload) as { stateCommits?: Record<string, string> }).stateCommits?.[project.name] : undefined);
  const shown = own ? projectDiff(readArtifact(gov, own), project.name) : Buffer.alloc(0);
  if (stateCommit === undefined || shown.length === 0) throw new ToolRefusal(`The working copy has no changes in ${project.name}, so there is nothing to open a pull request from`);
  const digest = putArtifact(gov, shown);
  linkArtifact(db, { digest, workspaceId: task.workspace_id, taskId: task.id, attemptId: attempt.id, name: "pull-request.patch", kind: "pull-request", mediaType: "text/x-diff" }, gov.clock.nowMs());
  const baseCommit = commits[project.name] ?? baseCommitOf(gov, task, project.name);
  return { patchDigest: digest, stateCommit, ...(baseCommit !== undefined ? { baseCommit } : {}) };
}

function writable(gov: Gov, task: TaskRow, name: string): SnapshotManifest["projects"][number] {
  const { projects } = manifestOf(gov, task.snapshot_digest);
  const project = projects.find((candidate) => candidate.name === name);
  if (!project) throw new ToolRefusal(`There is no project "${name}". The projects are: ${projects.map((candidate) => candidate.name).join(", ") || "none"}`);
  if (project.access !== "write") throw new ToolRefusal(`The project ${project.name} is read-only for this workspace (access = "read"), so no pull request can be opened on it`);
  return project;
}

/**
 * What pushing a branch of a project takes, as it stands now: a project this workspace may change, its credential and the git store. Refuses
 * in plain words, so it is asked before a person is and again when the approved call is made.
 */
export function pushable(gov: Gov, task: TaskRow, name: string): { readonly project: SnapshotManifest["projects"][number]; readonly token: string } {
  const project = writable(gov, task, name);
  const credential = credentialOf(manifestOf(gov, task.snapshot_digest), project);
  const token = credential ? readSecret(gov, task.workspace_id, secretName(credential)) : undefined;
  if (!token) throw new ToolRefusal(`The project ${project.name} has no credential set, so its branch cannot be pushed`);
  if (!gov.store) throw new ToolRefusal("This Governor has no git store (BRAIN_STORE_URL), so the state of the change cannot be read");
  return { project, token };
}

/** isomorphic-git's HTTP client over the Governor's own `fetch`. */
export const httpOver = (send: typeof fetch): HttpClient => ({
  async request({ url, method = "GET", headers = {}, body }) {
    const chunks: Uint8Array[] = [];
    if (body) for await (const chunk of body) chunks.push(chunk);
    const response = await send(url, { method, headers, ...(body ? { body: Buffer.concat(chunks) } : {}) });
    const answered: Record<string, string> = {};
    response.headers.forEach((value, name) => { answered[name] = value; });
    return { url: response.url || url, method, statusCode: response.status, statusMessage: response.statusText, headers: answered, body: [new Uint8Array(await response.arrayBuffer())] as unknown as AsyncIterableIterator<Uint8Array> };
  },
});

interface OpenedPullRequest { readonly url: string; readonly number: number; readonly branch: string }
interface GithubPull { readonly number?: unknown; readonly html_url?: unknown; readonly state?: unknown }

const knownPullRequest = (gov: Gov, task: TaskRow, project: string): { url: string; number: number } | undefined =>
  gov.db.prepare("SELECT url, number FROM pull_requests WHERE task_id=? AND project=? ORDER BY id DESC LIMIT 1").get(task.id, project) as { url: string; number: number } | undefined;

/** The GitHub API of a project's repository, signed with its credential. */
function github(project: SnapshotManifest["projects"][number], token: string): { api: string; headers: Record<string, string> } {
  const origin = new URL(project.repo).origin;
  const root = origin === "https://github.com" ? "https://api.github.com" : `${origin}/api/v3`;
  return { api: `${root}/repos/${repoPath(project.repo)}`, headers: { accept: "application/vnd.github+json", "user-agent": "Brain", authorization: `Bearer ${token.slice(token.indexOf(":") + 1)}` } };
}

/** Keeps a pull request GitHub says is open for the task, inside the caller's transaction. */
function recordPullRequest(gov: Gov, attempt: AttemptRow, task: TaskRow, project: string, answer: GithubPull, change: { readonly commit?: string; readonly stateCommit?: string | undefined; readonly patchDigest?: Digest | undefined }): OpenedPullRequest {
  const opened = { url: answer.html_url as string, number: answer.number as number, branch: `brain/${task.id}` };
  gov.db.prepare("INSERT INTO pull_requests(workspace_id, task_id, attempt_id, project, branch, url, number, state, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(task.workspace_id, task.id, attempt.id, project, opened.branch, opened.url, opened.number, typeof answer.state === "string" ? answer.state : "open", gov.clock.nowMs());
  append(gov.db, { type: "pullRequest.opened", workspaceId: task.workspace_id, subject: `task:${task.id}`, payload: { ...opened, project, ...change } as unknown as JsonValue, actor: { kind: "agent", id: attempt.agent, attemptId: attempt.id } });
  return opened;
}

/** The tree of the state commit an approval was given for, fetched into `dir` from the git store with a token of this Governor's own: it is the change. */
async function stateTree(gov: Gov, task: TaskRow, attemptId: string, project: string, dir: string, stateCommit: string): Promise<string> {
  if (!gov.store) throw new ToolRefusal("This Governor has no git store (BRAIN_STORE_URL), so the state of the change cannot be read");
  const at = `refs/brain/${task.root_id}/${stateCommit}`;
  const grant = signStoreGrant({ workspaceId: task.workspace_id, goalId: task.root_id, attemptId, expiresAt: Math.floor(gov.clock.nowMs() / 1000) + 600 }, gov.store.privateKeyPem);
  const url = `${gov.store.url}/${task.workspace_id}/${project}.git`;
  await git.addRemote({ fs, dir, remote: "store", url, force: true });
  await git.fetch({ fs, http: httpOver(gov.fetch), dir, remote: "store", url, ref: at, remoteRef: at, singleBranch: true, tags: false, headers: { authorization: gitAuthorization(grant) } })
    .catch((e: unknown) => { throw new ToolRefusal(`The state ${stateCommit.slice(0, 12)} of the change could not be read from the git store: ${e instanceof Error ? e.message : "it did not answer"}`); });
  // A commit is named by its content: the one that arrived under that name is the state the approval was given for.
  const { commit } = await git.readCommit({ fs, dir, oid: stateCommit }).catch(() => { throw new ToolRefusal(`The git store does not hold the state ${stateCommit.slice(0, 12)} the approval was given for`); });
  return commit.tree;
}

/** Whether the head of the task's branch holds the change of a state commit: what a push of it leaves. */
async function branchHolds(gov: Gov, task: TaskRow, attemptId: string, project: SnapshotManifest["projects"][number], token: string, stateCommit: string): Promise<boolean> {
  const dir = fs.mkdtempSync(join(tmpdir(), "brain-pr-"));
  try {
    await git.init({ fs, dir });
    const ref = `refs/heads/brain/${task.id}`;
    await git.addRemote({ fs, dir, remote: "origin", url: project.repo });
    const { fetchHead } = await git.fetch({ fs, http: httpOver(gov.fetch), dir, remote: "origin", url: project.repo, ref, remoteRef: ref, singleBranch: true, depth: 1, tags: false, headers: { authorization: gitAuthorization(token) } });
    if (fetchHead === null) return false;
    const { commit: head } = await git.readCommit({ fs, dir, oid: fetchHead });
    return head.tree === await stateTree(gov, task, attemptId, project.name, dir, stateCommit);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Whether an unknown `git.open-pr` call happened. A task that has no pull request yet: GitHub is asked for the one of the task's branch, and
 * it is kept when there is one. A task that already had its own: the call only moves the branch, so the branch is asked whether it holds the
 * change of `stateCommit`. Throws when the other side does not answer.
 */
export async function findPullRequest(gov: Gov, task: TaskRow, projectName: string, stateCommit: string | undefined): Promise<{ happened: true; pull: () => OpenedPullRequest } | { happened: false; why: string }> {
  const project = manifestOf(gov, task.snapshot_digest).projects.find((candidate) => candidate.name === projectName);
  const credential = project && credentialOf(manifestOf(gov, task.snapshot_digest), project);
  const token = credential ? readSecret(gov, task.workspace_id, secretName(credential)) : undefined;
  if (!project || !token) throw new ToolRefusal(`The project ${projectName} or its credential is gone, so GitHub cannot be asked`);
  const branch = `brain/${task.id}`;
  const attemptId = (gov.db.prepare("SELECT attempt_id AS id FROM tool_calls WHERE task_id=? AND tool='git.open-pr' ORDER BY rowid DESC LIMIT 1").get(task.id) as { id: string }).id;
  const had = knownPullRequest(gov, task, projectName);
  if (had) {
    if (stateCommit === undefined) throw new ToolRefusal(`The approval of the call names no state, so the branch ${branch} cannot be compared with it`);
    return await branchHolds(gov, task, attemptId, project, token, stateCommit)
      ? { happened: true, pull: () => ({ ...had, branch }) }
      : { happened: false, why: `The branch ${branch} of the pull request does not hold this change.` };
  }
  const { api, headers } = github(project, token);
  const response = await gov.fetch(`${api}/pulls?state=all&head=${encodeURIComponent(`${repoPath(project.repo)?.split("/")[0]}:${branch}`)}`, { headers, signal: AbortSignal.timeout(20_000), redirect: "error" });
  if (!response.ok) throw new ToolRefusal(`GitHub answered ${response.status} when asked for the pull request of ${branch}`);
  const [found] = (await response.json()) as GithubPull[];
  if (typeof found?.number !== "number" || typeof found.html_url !== "string") return { happened: false, why: `GitHub has no pull request of the branch ${branch}.` };
  return { happened: true, pull: () => { const kept = knownPullRequest(gov, task, projectName); return kept ? { ...kept, branch } : recordPullRequest(gov, attemptOf(gov.db, attemptId), task, projectName, found, {}); } };
}

/** Opens the pull request an approval was given for: `change` is the diff that was shown, the state commit and the commit of the approved subject. */
export async function openPullRequest(gov: Gov, attempt: AttemptRow, task: TaskRow, input: { project: string; title: string; body: string }, change: PullRequestChange & { patchDigest: Digest; stateCommit: string }): Promise<OpenedPullRequest> {
  const { patchDigest, stateCommit, baseCommit: base } = change;
  const { project, token } = pushable(gov, task, input.project);

  const branch = `brain/${task.id}`;
  const http = httpOver(gov.fetch);
  // The credential goes with every request to the repository, as a header; it is never part of an address.
  const headers = { authorization: gitAuthorization(token) };
  const dir = fs.mkdtempSync(join(tmpdir(), "brain-pr-"));
  try {
    await git.clone({ fs, http, dir, url: project.repo, ref: project.branch, singleBranch: true, noTags: true, depth: 1, headers });
    // The clone holds only the branch head; a task that worked on an older commit deepens it step by step until that commit is there
    // (isomorphic-git cannot fetch a commit by its id alone).
    const present = (): Promise<boolean> => git.readCommit({ fs, dir, oid: base! }).then(() => true, () => false);
    if (base !== undefined) for (const depth of [50, 500, 5000]) {
      if (await present()) break;
      await git.fetch({ fs, http, dir, url: project.repo, ref: project.branch, singleBranch: true, depth, tags: false, headers }).catch(() => undefined);
    }
    if (base !== undefined && !(await present())) throw new ToolRefusal(`The commit ${base} this task worked on is not on the branch ${project.branch} of ${project.name}`);
    const parent = base ?? await git.resolveRef({ fs, dir, ref: project.branch });

    const tree = await stateTree(gov, task, attempt.id, project.name, dir, stateCommit);
    const now = Math.floor(gov.clock.nowMs() / 1000);
    const who = { name: "Brain", email: "brain@localhost", timestamp: now, timezoneOffset: 0 };
    const commit = await git.writeCommit({ fs, dir, commit: { message: `${input.title}\n\n${input.body}\n`, tree, parent: [parent], author: who, committer: who } });
    await git.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: commit, force: true });
    // Once the push itself is on its way, a failure that is no refusal may have come after the server moved the branch.
    let sent = false;
    const pushing = httpOver((url, init) => { sent ||= String(url).endsWith("/git-receive-pack"); return gov.fetch(url, init); });
    const pushed = await git.push({ fs, http: pushing, dir, url: project.repo, ref: branch, remoteRef: `refs/heads/${branch}`, force: true, headers }).catch((e: unknown) => {
      const status = (e as { data?: { statusCode?: number } }).data?.statusCode;
      if (!sent || e instanceof git.Errors.GitPushError || (status !== undefined && !mayHaveHappened(status))) throw new ToolRefusal(`The branch ${branch} could not be pushed to ${project.name}: ${e instanceof Error ? e.message : "no answer"}`);
      throw new UnknownOutcome(`The push of the branch ${branch} to ${project.name} had no answer (${e instanceof Error ? e.message : "no answer"}), so whether it moved is not known`);
    });
    if (!pushed.ok) throw new ToolRefusal(`The branch ${branch} could not be pushed to ${project.name}: ${pushed.error ?? "the server refused it"}`);

    // A task that opens its pull request again (after findings) has moved the branch; the pull request it already has follows the branch.
    const known = knownPullRequest(gov, task, project.name);
    if (known) return { ...known, branch };
    const { api, headers: signed } = github(project, token);
    const response = await gov.fetch(`${api}/pulls`, {
      method: "POST", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", ...signed },
      body: JSON.stringify({ title: input.title, head: branch, base: project.branch, body: input.body }),
    }).catch((e: unknown) => { throw new UnknownOutcome(`GitHub did not answer (${e instanceof Error ? e.message : "no answer"}), so whether the pull request was opened is not known; the branch ${branch} was pushed`); });
    if (mayHaveHappened(response.status)) throw new UnknownOutcome(`GitHub answered ${response.status}, so whether the pull request was opened is not known; the branch ${branch} was pushed`);
    const answer = (response.ok ? await response.json().catch(() => ({})) : {}) as GithubPull;
    if (response.ok && (typeof answer.number !== "number" || typeof answer.html_url !== "string")) throw new UnknownOutcome(`GitHub answered ${response.status} without naming the pull request; the branch ${branch} was pushed`);
    if (typeof answer.number !== "number" || typeof answer.html_url !== "string") throw new ToolRefusal(`GitHub did not open the pull request (it answered ${response.status}); the branch ${branch} was pushed`);
    return tx(gov.db, () => recordPullRequest(gov, attempt, task, project.name, answer, { commit, stateCommit, patchDigest }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
