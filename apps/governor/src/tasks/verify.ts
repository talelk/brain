import { deliverableName, keptAs, type JsonValue, type VerificationRow, type VerifyItem, type VerifySpec } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { manifestOf } from "../workspace/store";
import { renderGoal, type Scope } from "./decide";
import { payloadOf, scopeOf, stepOf, type AttemptRow, type TaskRow } from "./store";

/**
 * What Brain proves of a work attempt with code before anyone judges it (docs/model.md, "Verification"): the `verify` of its Play step and,
 * for each project the task's work changed, the project's own commands. A file is looked up here, among what the attempt kept; a command and a
 * read tool are run by a runner, in a check attempt that calls no model.
 */
export interface Verification { readonly files: readonly VerificationRow[]; readonly items: readonly VerifyItem[] }

/** A tool's input with the values of the Play filled into its text. */
const filled = (value: JsonValue, scope: Scope): JsonValue =>
  typeof value === "string" ? renderGoal(value, scope)
    : Array.isArray(value) ? value.map((one) => filled(one as JsonValue, scope))
      : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, filled(one as JsonValue, scope)]))
        : value;

/** The projects the work of a task, for one candidate, has changed: in any of its attempts, and still different from where the goal began. */
function changedProjects(gov: Gov, task: TaskRow, work: AttemptRow): ReadonlySet<string> {
  const held = Object.keys(payloadOf(work).stateCommits ?? {});
  const changed = new Set((gov.db.prepare("SELECT DISTINCT p.value AS project FROM attempts a, json_each(a.payload_json, '$.changed') p WHERE a.task_id=? AND a.kind='work' AND a.candidate IS ?")
    .all(task.id, work.candidate) as Array<{ project: string }>).map((row) => row.project));
  return new Set(held.filter((project) => changed.has(project)));
}

export function verificationOf(gov: Gov, task: TaskRow, work: AttemptRow): Verification {
  const manifest = manifestOf(gov, task.snapshot_digest);
  const declared: readonly VerifySpec[] = stepOf(gov, task)?.verify ?? [];
  const scope = scopeOf(gov.db, task);
  const kept = (gov.db.prepare("SELECT name FROM artifact_links WHERE attempt_id=? AND kind='output'").all(work.id) as Array<{ name: string }>).map((row) => row.name);
  const files: VerificationRow[] = [];
  const items: VerifyItem[] = [];
  const command = (line: string, project: string | undefined): void => {
    const name = project === undefined ? line : `${project}: ${line}`;
    if (!items.some((item) => item.kind === "command" && item.name === name)) items.push({ kind: "command", name, command: line, ...(project === undefined ? {} : { project }) });
  };
  for (const entry of declared) {
    if (entry.file !== undefined) {
      const name = deliverableName(renderGoal(entry.file, scope));
      files.push({ kind: "file", name, pass: keptAs(name, kept) !== undefined });
    } else if (entry.command !== undefined) command(entry.command, entry.project);
    else if (entry.tool !== undefined) items.push({ kind: "tool", name: entry.tool, tool: entry.tool, input: filled(entry.with ?? {}, scope), ...(entry.expect === undefined ? {} : { expect: entry.expect }) });
  }
  const changed = changedProjects(gov, task, work);
  for (const project of manifest.projects) if (changed.has(project.name)) for (const line of project.verify ?? []) command(line, project.name);
  return { files, items };
}
