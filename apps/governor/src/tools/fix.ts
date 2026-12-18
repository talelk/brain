import { packContents, canonicalJsonBytes, FIX_LOCKED, MAX_FILE_BYTES, OPTIMIZE_PLAY, OPTIMIZER_AGENT, PACK_NAMESPACE, pathProblem, SET_UP_AGENT, SET_UP_PLAY, SET_UP_REVISIONS, type ApprovalSubject, type Digest, type JsonSchema, type JsonValue, type SnapshotManifest } from "@brain/contracts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Gov } from "../dispatch";
import { reviveTask, settle } from "../tasks/orchestrator";
import { healedBy } from "../tasks/heal";
import { learnedBy, learnerOf } from "../tasks/learn";
import { decidedOf, isSetUp, mayPropose } from "../tasks/setup";
import { checkOptimization, checkRevert, optimizes, replacedBy, revertedBy, startWatch } from "../tasks/optimize";
import { hasSecret } from "../trust/secrets";
import { isSafeChange, ownFiles } from "../trust/accept";
import { hiderOf } from "./hider";
import { parse as parseToml } from "smol-toml";
import { previewOf, type Preview } from "./preview";
import { FIX_APPLIED, taskOf, type AttemptRow, type TaskRow } from "../tasks/store";
import { append } from "../events";
import { judgesChanged, packProposal, workspaceProposal, type ProposalPlan } from "../evaluation/proposal";
import { linkArtifact, putArtifact } from "../trust/artifacts";
import { classifyPath, readPack, releasedDirOf } from "../workspace/files";
import { platformOf } from "../workspace/platform";
import { activate, checkFolder, commitFolder, committedWith, commitOf, getWorkspace, manifestOf, workspaceDir, type Committed } from "../workspace/store";
import { UNREAD } from "../workspace/git";
import { ToolRefusal } from "./schema";
import { isCase, isCaseFile } from "../evaluation/case";
import { schemaProblem } from "@brain/contracts/validate";

/**
 * `workspace.fix` (docs/model.md, "When a task fails", "When a goal succeeds" and "Setting up in plain words"): a heal task's agent proposes a
 * change of the workspace's files for the task it heals, a learning task a skill for the goal it learns from, a set-up goal an admin's request
 * in plain words, a platform task a change of its pack sources. The change is checked, stored as a diff, said as a preview (preview.ts) and
 * tried on past work (evaluation/proposal.ts) before an admin decides, and committed only once they approved exactly it; a healed task then
 * runs again, and how it ends is recorded on the approval.
 */
const MAX_FILES = 20;
/** Proposals one platform task may make, each with its own approval. */
const MAX_PROPOSALS = 10;
const WRITABLE = /^(?:brain\.toml|(?:agents|tools|plays|memory|docs)\/.+)$/u;
/** What a task of the platform workspace that is not a heal task may change: the pack sources it keeps. */
const PLATFORM_WRITABLE = /^packs\/[a-z][a-z0-9-]*\/.+$/u;
/** What a goal of the optimizer, or a revert of one, may write. */
const TUNABLE = /^(?:agents\/[^/]+\/agent\.toml|plays\/[^/]+\.toml)$/u;
/** The tool a path is a file of, where a workspace holds it or a pack's sources do (`packs/<pack>/<namespace>/tools/<name>/<file>`). */
function toolFileOf(path: string): { readonly tool: string; readonly dir: string; readonly file: string } | undefined {
  const parts = path.split("/");
  const outer = parts[0] === "packs" ? (parts[2] === PACK_NAMESPACE ? 3 : parts.length) : 0;
  const inside = parts.slice(outer);
  return inside.length >= 3 && inside[0] === "tools" ? { tool: inside[1] as string, dir: parts.slice(0, outer + 2).join("/"), file: inside.slice(2).join("/") } : undefined;
}
/**
 * What of a `tool.toml` a script is given and must answer: its inputs and outputs, without the words read about them. A tool's hosts,
 * secrets and effect are in the preview an admin reads, and no test, offline and with no secret, could prove them.
 */
function contractOf(toml: string): JsonValue {
  const without = (value: unknown): JsonValue => (Array.isArray(value) ? value.map(without) : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !["description", "title", "translations"].includes(key)).map(([key, one]) => [key, without(one)])) : ((value ?? null) as JsonValue));
  try { const file = parseToml(toml); return without({ inputs: file["inputs"], outputs: file["outputs"] }); } catch { return toml; }
}
/** What a learning task may write, besides the list of skills of the agent it learned from: skills. */
const SKILL_FILE = /^skills\/([^/]+)\/.+$/u;
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);

interface FixInput { readonly task?: string | undefined; readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>; readonly message: string; readonly why: string }
/** What a proposal is bound to, the diff the approver reads and the commit it was made on, and what it is tried on before they decide. */
export interface FixPlan extends Preview, Pick<ApprovalSubject, "expected" | "replaces" | "safe" | "before"> { readonly patchDigest: Digest; readonly baseCommit: string; readonly proposal: ProposalPlan }

function inputOf(input: JsonValue): FixInput {
  const value = input as { readonly [name: string]: JsonValue };
  const files = value["files"] as JsonValue[];
  if (files.length === 0 || files.length > MAX_FILES) throw new ToolRefusal(`Change between 1 and ${MAX_FILES} files in one fix`);
  const named = files.map((file) => {
    const entry = file as { readonly [name: string]: JsonValue } | null;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || typeof entry["path"] !== "string" || typeof entry["content"] !== "string" || Object.keys(entry).length !== 2) {
      throw new ToolRefusal('Every item of "files" must be {"path": string, "content": string}, the whole new content of the file');
    }
    return { path: entry["path"], content: entry["content"] };
  });
  return { task: value["task"] as string | undefined, files: named, message: (value["message"] as string).trim(), why: value["why"] as string };
}

/** The text of a file as the workspace has it now: its own folder first, then the packs it uses, the last pack first. */
export function currentText(gov: Gov, slug: string, manifest: SnapshotManifest, path: string): string | undefined {
  if (pathProblem(path) !== undefined) return undefined;
  const own = join(workspaceDir(gov, slug), path);
  if (existsSync(own)) return text(new Uint8Array(readFileSync(own)));
  for (const pack of [...manifest.packs].reverse()) {
    const held = readPack(gov.packsDir, pack, manifest.pins?.[pack], releasedDirOf(gov.dataDir));
    const found = held && packContents(held).files.get(path);
    if (found) return text(found);
  }
  return undefined;
}

// --- the diff an approver reads ---

/** Lines changed between two texts, as a unified diff with three lines of context. Texts too long for the comparison are shown as replaced whole. */
function unifiedDiff(path: string, before: string | undefined, after: string): string {
  const old = before === undefined || before === "" ? [] : before.replace(/\n$/u, "").split("\n");
  const now = after === "" ? [] : after.replace(/\n$/u, "").split("\n");
  type Edit = { readonly kind: " " | "-" | "+"; readonly line: string };
  const edits: Edit[] = [];
  if (old.length * now.length > 4_000_000) {
    for (const line of old) edits.push({ kind: "-", line });
    for (const line of now) edits.push({ kind: "+", line });
  } else {
    const table = Array.from({ length: old.length + 1 }, () => new Array<number>(now.length + 1).fill(0));
    for (let i = old.length - 1; i >= 0; i -= 1) for (let j = now.length - 1; j >= 0; j -= 1) table[i]![j] = old[i] === now[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < old.length || j < now.length) {
      if (i < old.length && j < now.length && old[i] === now[j]) { edits.push({ kind: " ", line: old[i] as string }); i += 1; j += 1; }
      else if (j < now.length && (i === old.length || table[i]![j + 1]! >= table[i + 1]![j]!)) { edits.push({ kind: "+", line: now[j] as string }); j += 1; }
      else { edits.push({ kind: "-", line: old[i] as string }); i += 1; }
    }
  }
  const head = [`diff --git a/${path} b/${path}`, ...(before === undefined ? ["new file mode 100644"] : []), `--- ${before === undefined ? "/dev/null" : `a/${path}`}`, `+++ b/${path}`];
  const changed = edits.flatMap((edit, at) => (edit.kind === " " ? [] : [at]));
  const out: string[] = [];
  let from = 0;
  while (from < changed.length) {
    let to = from;
    while (to + 1 < changed.length && (changed[to + 1] as number) - (changed[to] as number) <= 7) to += 1;
    const start = Math.max(0, (changed[from] as number) - 3);
    const end = Math.min(edits.length, (changed[to] as number) + 4);
    const slice = edits.slice(start, end);
    const oldStart = edits.slice(0, start).filter((edit) => edit.kind !== "+").length + 1;
    const newStart = edits.slice(0, start).filter((edit) => edit.kind !== "-").length + 1;
    out.push(`@@ -${oldStart},${slice.filter((edit) => edit.kind !== "+").length} +${newStart},${slice.filter((edit) => edit.kind !== "-").length} @@`, ...slice.map((edit) => `${edit.kind}${edit.line}`));
    from = to + 1;
  }
  return [...head, ...out].join("\n");
}

// --- asking ---

/** What a Play says proves its work: a fix that could change it could make any failure pass, or run a command of its own. */
const proofOf = (play: SnapshotManifest["plays"][string] | undefined): JsonValue => (play ? { outcome: play.outcome ?? null, verify: Object.fromEntries(play.step.filter((step) => step.verify?.length).map((step) => [step.id, step.verify])) } as unknown as JsonValue : { outcome: null, verify: {} });
/** Who judges a Play's steps and how strictly: who reviews and picks, the score to reach, and the person's sign-off. */
const judgingOf = (play: SnapshotManifest["plays"][string] | undefined): JsonValue => Object.fromEntries((play?.step ?? []).flatMap(({ id, review_by, judge, target_score, approve, sample }) =>
  (review_by === undefined && judge === undefined && target_score === undefined && sample === undefined && !approve ? [] : [[id, { review_by: review_by ?? null, judge: judge ?? null, target_score: target_score ?? null, sample: sample ?? null, approve: approve === true }]])));

/**
 * Checks a proposal before a person is asked: who may propose it, one proposal at a time, only files they may change, and the workspace stays
 * valid. Returns the diff to show (stored under its digest), the commit the diff was made on and what the change adds, changes and removes;
 * refuses in words the proposer can act on.
 */
export async function planFix(gov: Gov, attempt: AttemptRow, task: TaskRow, rowId: string, schema: JsonSchema, rawInput: JsonValue): Promise<FixPlan> {
  const { db } = gov;
  const problem = schemaProblem(schema, rawInput);
  if (problem) throw new ToolRefusal(`The input of workspace.fix is not valid: ${problem}`);
  const input = inputOf(rawInput);
  const root = taskOf(db, task.root_id);
  // A set-up's rejected proposal may be made again, changed, when the person asked for changes; every other one stands for the task.
  const earlier = db.prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE task_id=? AND tool='workspace.fix' AND id != ? AND outcome IN ('pending','held','succeeded'${root.play === SET_UP_PLAY ? "" : ",'rejected'"})`).get(task.id, rowId) as { n: number };
  let failed: TaskRow | undefined;
  let learning: { readonly source: TaskRow; readonly agent: string } | undefined;
  const healed = healedBy(root);
  const learned = learnedBy(root);
  const setup = root.play === SET_UP_PLAY;
  const optimizing = optimizes(root, task, attempt.agent);
  const reverting = revertedBy(root);
  if (root.play === OPTIMIZE_PLAY || reverting !== undefined) {
    if (!optimizing && !(reverting !== undefined && attempt.agent === OPTIMIZER_AGENT && task.id === root.id)) throw new ToolRefusal(`In this goal only the agent ${OPTIMIZER_AGENT} may call workspace.fix`);
    if (input.task !== undefined) throw new ToolRefusal('"task" is only for the task that heals a failed task: leave it out');
    if (earlier.n > 0) throw new ToolRefusal("One change was already proposed in this goal; make no other");
  } else if (setup) {
    if (!mayPropose(gov, attempt.agent, task)) throw new ToolRefusal(`In a goal of the Play ${SET_UP_PLAY} only its agent ${SET_UP_AGENT} may call workspace.fix, and only when an admin of the workspace started the goal`);
    if (input.task !== undefined) throw new ToolRefusal('"task" is only for the task that heals a failed task: leave it out');
    if (earlier.n > 0) throw new ToolRefusal("A change was already proposed and not refused: propose no other");
    const said = decidedOf(db, task.id);
    if (said.refused > 0) throw new ToolRefusal("A person rejected the change: propose no other");
    if (said.asked > SET_UP_REVISIONS) throw new ToolRefusal(`The change was revised ${SET_UP_REVISIONS} times: propose no other, and say what you proposed and what is still asked`);
  } else if (healed !== undefined) {
    if (root.id !== task.id) throw new ToolRefusal("workspace.fix is only for the task that heals a failed task");
    if (input.task !== undefined && input.task !== healed) throw new ToolRefusal(`Your task heals ${healed}; "task" must be that id`);
    failed = taskOf(db, healed);
    if (failed.state !== "failed") throw new ToolRefusal(`The task ${healed} is ${failed.state}, not failed: nothing is left to fix`);
    if (earlier.n > 0) throw new ToolRefusal("One fix was already proposed for this task; make no other");
  } else if (learned !== undefined) {
    if (root.id !== task.id) throw new ToolRefusal("workspace.fix is only for the task that learns from a goal");
    if (input.task !== undefined) throw new ToolRefusal('"task" is only for the task that heals a failed task: leave it out');
    if (earlier.n > 0) throw new ToolRefusal("One skill was already proposed for this goal; make no other");
    learning = { source: taskOf(db, learned), agent: learnerOf(root) };
  } else {
    if (platformOf(gov, task.workspace_id)?.kind !== "admin") throw new ToolRefusal("workspace.fix is only for the task that heals a failed task, the task that learns from a goal, or a task of the admin workspace");
    if (input.task !== undefined) throw new ToolRefusal('"task" is only for the task that heals a failed task: leave it out');
    if (earlier.n >= MAX_PROPOSALS) throw new ToolRefusal(`A task makes at most ${MAX_PROPOSALS} proposals`);
  }
  const own = learning && `agents/${learning.agent}/agent.toml`;
  /** The goals that change how work is done: they write agents' settings and Plays, never brain.toml. */
  const tuning = optimizing || reverting !== undefined;
  const mayWrite = (path: string): boolean => (tuning ? TUNABLE.test(path) : failed || setup ? WRITABLE.test(path) : learning ? SKILL_FILE.test(path) || path === own : PLATFORM_WRITABLE.test(path));
  const allowedSaid = tuning ? "only agents/<name>/agent.toml and plays/<name>.toml" : failed || setup ? "only brain.toml and files under agents/, tools/, plays/, memory/ and docs/" : learning ? `only files under skills/<name>/, and ${own} to list the new skill` : "only the pack sources under packs/<pack>/";
  const seen = new Set<string>();
  for (const { path } of input.files) {
    if (!mayWrite(path) || !classifyPath(path) || pathProblem(path) !== undefined) throw new ToolRefusal(`${path} is not a file you may change: ${allowedSaid}`);
    if (seen.has(path)) throw new ToolRefusal(`${path} is written twice`);
    seen.add(path);
  }
  const skills = [...new Set([...seen].flatMap((path) => SKILL_FILE.exec(path)?.[1] ?? []))];
  if (learning && skills.length === 0) throw new ToolRefusal("A learning task proposes a skill: write skills/<name>/SKILL.md");
  const workspace = getWorkspace(db, task.workspace_id);
  const active = manifestOf(gov, workspace.snapshotDigest);
  // A file sent as it is changes nothing and is not written: written, a pack's file would become the workspace's own, unseen by anyone.
  const write = changedFiles(gov, workspace.slug, active, input);
  for (const [path, content] of write) if (content.length > MAX_FILE_BYTES) throw new ToolRefusal(`${path} is too large`);
  if (write.size === 0) throw new ToolRefusal("The files you sent are the files the workspace already has; there is nothing to fix");
  let checked;
  try {
    checked = await checkFolder(gov, workspace.slug, { write, remove: [] });
  } catch (e) {
    const problems = (e as { problems?: ReadonlyArray<{ path: string; message: string }> }).problems;
    throw new ToolRefusal(`The workspace would not be valid with this change: ${(problems ?? []).map((one) => `${one.path}: ${one.message}`).join("; ") || (e as Error).message}`);
  }
  const { manifest } = checked;
  const differs = (one: unknown, other: unknown): boolean => Buffer.compare(canonicalJsonBytes((one ?? null) as JsonValue), canonicalJsonBytes((other ?? null) as JsonValue)) !== 0;
  const held = (of: SnapshotManifest, key: string): unknown => key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown> | null | undefined)?.[part], of);
  for (const key of FIX_LOCKED) {
    if (differs(held(manifest, key), held(active, key))) throw new ToolRefusal(`A fix does not change "${key}" of brain.toml: that is decided by an admin in the settings`);
  }
  for (const name of new Set([...Object.keys(manifest.plays), ...Object.keys(active.plays)])) {
    if (differs(manifest.plays[name]?.budget, active.plays[name]?.budget)) throw new ToolRefusal(`A fix does not change what a goal may use: the [budget] of the Play ${name} is decided by an admin`);
    if (differs(proofOf(manifest.plays[name]), proofOf(active.plays[name]))) throw new ToolRefusal(`A fix does not change what proves a goal done: the [outcome] and the verify of the steps of the Play ${name} are decided by an admin`);
  }
  // A tool a Play asks to verify its work is part of what proves it: neither its definition nor its files, whoever wrote them.
  const verifying = new Set(Object.values(active.plays).flatMap((play) => play.step.flatMap((step) => (step.verify ?? []).flatMap((entry) => (entry.tool === undefined ? [] : [entry.tool])))));
  for (const name of verifying) {
    if (differs(manifest.tools[name], active.tools[name]) || [...write.keys()].some((path) => path.startsWith(`tools/${name}/`))) throw new ToolRefusal(`A fix does not change the tool ${name}: Plays ask it to verify their work, so an admin decides what it does`);
  }
  // Nor does one that looks into a task, learns, optimizes or sets the workspace up change who judges work, a trial of its own change included.
  if (failed || learning || setup || optimizing) {
    const [judge] = judgesChanged(active, manifest);
    if (judge !== undefined) throw new ToolRefusal(`A fix does not change the agent ${judge}, which judges work: an admin decides what it does`);
    const started = Object.keys(active.agents).find((name) => manifest.agents[name] && differs((manifest.agents[name]?.started_by ?? null) as JsonValue, (active.agents[name]?.started_by ?? null) as JsonValue));
    if (started !== undefined) throw new ToolRefusal(`A fix does not change who may start the agent ${started} (started_by): an admin decides`);
    for (const name of Object.keys(active.plays)) {
      if (manifest.plays[name] && differs(judgingOf(manifest.plays[name]), judgingOf(active.plays[name]))) throw new ToolRefusal(`A fix does not change who judges the steps of the Play ${name}: their review_by, judge, target_score, sample and approve are decided by an admin`);
    }
  }
  if (failed?.agent && !manifest.agents[failed.agent]) throw new ToolRefusal(`The change removes the agent ${failed.agent}, which the failed task needs`);
  if (learning && own !== undefined && seen.has(own)) onlyListsSkills(active, manifest, learning.agent, skills);
  // An evaluation case is what judges a change, a fix included: none is changed or removed by one, whether the workspace or a pack holds it.
  const kept = new Map(manifest.memory.map((entry) => [entry.name, entry.digest]));
  const lost = active.memory.find((entry) => isCase(entry) && kept.get(entry.name) !== entry.digest);
  if (lost) throw new ToolRefusal(`A fix does not change or remove the evaluation case ${lost.name}: an admin decides what a replay expects`);
  // Nor does one that looks into a task, or sets the workspace up, add a case: it would write what judges it.
  if (failed || learning || setup || tuning) {
    const held = new Set(active.memory.filter(isCase).map((entry) => entry.name));
    const added = manifest.memory.find((entry) => isCase(entry) && !held.has(entry.name))?.name;
    if (added !== undefined) throw new ToolRefusal(`A fix does not add the evaluation case ${added}: an admin decides what a replay expects`);
  }
  // The optimizer changes only what Brain's findings back, and what it is expected to do is Brain's to say; a revert only writes back.
  if (reverting !== undefined) checkRevert(gov, root, input.files);
  const expected = optimizing ? checkOptimization(gov, task.workspace_id, manifest, [...write.keys()]) : undefined;
  const replaces = optimizing ? replacedBy(gov, task.workspace_id, [...write.keys()]) : undefined;
  const parts: string[] = [];
  const altered = [...write.keys()];
  const heldNow = (path: string): string | undefined => {
    const before = checked.before.get(path);
    return before && before !== UNREAD ? text(before) : currentText(gov, workspace.slug, active, path);
  };
  const after = (path: string): string | undefined => (write.has(path) ? text(write.get(path) as Uint8Array) : heldNow(path));
  const hidden = hiderOf(gov);
  const secrets = (value: string): number => hidden(task.workspace_id, value).split("[secret]").length - 1;
  /** The script tools whose files the change adds or alters, each proved by its test before the change can be approved. */
  const mustProve = new Set<string>();
  const retested = new Set<string>();
  for (const [path, content] of write) {
    const before = heldNow(path);
    if (before !== undefined && isCaseFile(path, before)) throw new ToolRefusal(`A fix does not change the evaluation case ${path}: an admin decides what a replay expects`);
    if (secrets(text(content)) > secrets(before ?? "")) throw new ToolRefusal(`${path} would hold the value of a secret: name it as secret:<name> where a file may, and never write the value`);
    const inTool = toolFileOf(path);
    if (inTool && after(`${inTool.dir}/run.sh`) !== undefined) {
      const test = `${inTool.dir}/test.sh`;
      if (inTool.file === "test.sh") {
        if ((before ?? "").trim() !== "") retested.add(inTool.tool);
      } else if (inTool.file !== "tool.toml" || (before !== undefined && differs(contractOf(before), contractOf(text(content))))) {
        const proof = after(test);
        const script = `${inTool.dir}/run.sh`;
        if (proof === undefined || proof.trim() === "") throw new ToolRefusal(`${write.has(script) ? script : path} has no test: a change of any file of a script tool is approved only once its test.sh passed. Send ${test} too, which runs the script with no network on inputs and answers you stub from the record, and prints "${inTool.tool}: ok"`);
        mustProve.add(inTool.tool);
      }
    }
    parts.push(unifiedDiff(path, before, text(content)));
  }
  const tools = { mustProve: [...mustProve].sort(), retested: [...retested].sort() };
  const proposal = failed ? await workspaceProposal(gov, workspace.id, { task: failed, kind: "failed", agent: failed.agent }, write, tools)
    : learning ? await workspaceProposal(gov, workspace.id, { task: learning.source, kind: "succeeded", agent: learning.agent }, write)
    : setup || tuning ? await workspaceProposal(gov, workspace.id, undefined, write, tools)
    : await packProposal(gov, task.workspace_id, write, tools);
  const unproved = proposal.spec.invalid === undefined && proposal.spec.unreadable === undefined ? [...tools.mustProve, ...tools.retested].find((tool) => !proposal.proofs.includes(tool)) : undefined;
  if (unproved !== undefined) throw new ToolRefusal(`The test of ${unproved} cannot be run: no agent runs where the tool is. A pack with tools requires a pack with an agent, such as "base"`);
  const patchDigest = putArtifact(gov, bytes(`${parts.join("\n")}\n`));
  linkArtifact(db, { digest: patchDigest, workspaceId: task.workspace_id, taskId: task.id, attemptId: attempt.id, name: "workspace-fix.patch", kind: "patch", mediaType: "text/x-diff" }, gov.clock.nowMs());
  // What it adds, changes and removes: of the workspace's own files, or of the pack sources it touches, as they load before and after.
  const packs = !failed && !learning && !setup && !tuning;
  const broken = packs && (proposal.spec.invalid !== undefined || proposal.spec.unreadable !== undefined);
  const said = previewOf({
    before: packs ? (proposal.spec.base === undefined ? undefined : manifestOf(gov, proposal.spec.base)) : active,
    after: broken ? undefined : packs ? manifestOf(gov, proposal.snapshotDigest) : manifest,
    written: altered, nowMs: gov.clock.nowMs(), ...(packs ? {} : { secretSet: (name: string) => hasSecret(gov, workspace.id, name) }),
  });
  // A heal's or a learning task's change that Brain may accept by itself where the workspace allows it, with the folder's files as they were for Undo.
  const accepting = failed || learning ? { safe: isSafeChange(active, manifest, altered), before: ownFiles(gov, workspace.slug, altered) } : undefined;
  return { patchDigest, baseCommit: commitOf(db, workspace.id, workspace.snapshotDigest), proposal, ...said, ...(expected ? { expected, replaces: replaces! } : {}), ...(accepting ? { ...(accepting.safe ? { safe: true as const } : {}), before: accepting.before } : {}) };
}

/** A learning task changes one thing of an agent: the skills it lists, adding ones it writes and dropping none. */
function onlyListsSkills(active: SnapshotManifest, after: SnapshotManifest, agent: string, written: readonly string[]): void {
  const without = (manifest: SnapshotManifest): JsonValue => {
    const { skills: _skills, source: _source, overridden: _overridden, replaces: _replaces, ...rest } = (manifest.agents[agent] ?? {}) as SnapshotManifest["agents"][string] & { replaces?: string };
    return rest as unknown as JsonValue;
  };
  const before = active.agents[agent]?.skills ?? [];
  const now = after.agents[agent]?.skills ?? [];
  if (Buffer.compare(canonicalJsonBytes(without(after)), canonicalJsonBytes(without(active))) !== 0 || before.some((skill) => !now.includes(skill)) || now.some((skill) => !before.includes(skill) && !written.includes(skill))) {
    throw new ToolRefusal(`Of agents/${agent}/agent.toml a learning task changes only "skills", adding the skills it writes: keep every other line as it is`);
  }
}

// --- carrying it out ---

/** The refusal of a proposal whose workspace moved on after it was made. */
export class WorkspaceChanged extends ToolRefusal {}

/** The files of a proposal that differ from what the workspace has, its packs' included: what is shown, tried and written. */
function changedFiles(gov: Gov, slug: string, manifest: SnapshotManifest, input: FixInput): Map<string, Uint8Array> {
  return new Map(input.files.filter((file) => currentText(gov, slug, manifest, file.path) !== file.content).map((file) => [file.path, bytes(file.content)] as const));
}

/** The message of a proposal's commit, by which Brain finds it again. */
const messageOf = (db: Gov["db"], task: TaskRow, input: FixInput): string => {
  const healed = healedBy(task);
  const learned = learnedBy(task);
  const root = taskOf(db, task.root_id);
  const why = healed !== undefined ? `Heals task ${healed}` : learned !== undefined ? `Learned from task ${learned}` : isSetUp(db, task) ? `Sets up the workspace for task ${task.root_id}`
    : root.play === OPTIMIZE_PLAY ? `Optimizes how work is done, for task ${task.root_id}` : revertedBy(root) !== undefined ? `Takes back a change, for task ${task.root_id}` : `Proposed by platform task ${task.id}`;
  return `${input.message.slice(0, 160)}\n\n${why}`;
};

/** The folder with the commit of a proposal in it, when that was made: how a `workspace.fix` call whose end is unknown is settled. */
export function findFix(gov: Gov, task: TaskRow, rawInput: JsonValue, baseCommit: string): Promise<Committed | undefined> {
  return committedWith(gov, getWorkspace(gov.db, task.workspace_id).slug, baseCommit, messageOf(gov.db, task, inputOf(rawInput)));
}

/** Commits an approved proposal, as `file.write` does. Refused when the workspace changed since the proposal was made. */
export async function commitFix(gov: Gov, task: TaskRow, rawInput: JsonValue, baseCommit: string | undefined): Promise<Committed> {
  const input = inputOf(rawInput);
  const workspace = getWorkspace(gov.db, task.workspace_id);
  const changed = new WorkspaceChanged("The workspace changed after this fix was proposed, so the approval no longer fits it. Propose the fix again from the new files");
  if (baseCommit !== commitOf(gov.db, workspace.id, workspace.snapshotDigest)) throw changed;
  return commitFolder(gov, workspace.slug, {
    // As planned: the commit the approval is bound to is the one these are compared with.
    write: changedFiles(gov, workspace.slug, manifestOf(gov, workspace.snapshotDigest), input), remove: [], instanceAdmin: false,
    // Checked again when the folder's turn comes, so a change made between the check above and the commit is not overwritten.
    onlyAtCommit: { commit: baseCommit, refusal: changed },
    message: messageOf(gov.db, task, input),
    author: { name: task.agent ?? "workspace-healer", email: "brain@localhost" },
  });
}

/**
 * In the transaction that records the call: the committed folder becomes the active snapshot. For a heal, the failed task, with the sub-tasks that failed under it,
 * is moved onto it and queued again (a task a person already retried or stopped is left as it is), and how it ends is recorded on `approvalId`.
 * A skill or a platform task's change revives nothing.
 */
export function applyFix(gov: Gov, attempt: AttemptRow, task: TaskRow, committed: Committed, approvalId: string): JsonValue {
  const actor = { kind: "agent" as const, id: attempt.agent, attemptId: attempt.id };
  // What the change is expected to do is watched from now on, against the goals before it (tasks/optimize.ts).
  if (taskOf(gov.db, task.root_id).play === OPTIMIZE_PLAY) startWatch(gov, task, approvalId, committed.commit);
  activate(gov, gov.db, task.workspace_id, committed, actor, "workspace.changed");
  const healed = healedBy(task);
  if (healed === undefined) return { commit: committed.commit, requeued: false };
  const failed = taskOf(gov.db, healed);
  const requeued = failed.state === "failed";
  if (requeued) {
    gov.db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT t.id FROM tree CROSS JOIN tasks t ON t.parent_id = tree.id)
      UPDATE tasks SET snapshot_digest=? WHERE id IN (SELECT id FROM tree) AND state IN ('failed','stopped')`).run(failed.id, committed.snapshotDigest);
    append(gov.db, { type: FIX_APPLIED, workspaceId: failed.workspace_id, subject: `task:${failed.id}`, payload: { approvalId, heal: task.id, commit: committed.commit }, actor });
    reviveTask(gov, taskOf(gov.db, failed.id), actor);
    settle(gov, failed.root_id);
  }
  return { commit: committed.commit, requeued };
}
