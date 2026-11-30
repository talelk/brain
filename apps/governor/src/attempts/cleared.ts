import { dataOf, DEFAULT_DATA, highestData, lowestData, mayReceive, type DataLevel, type SnapshotManifest } from "@brain/contracts";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import type { TaskRow } from "../tasks/store";
import { modelsOf } from "../workspace/platform";
import { activeManifest, manifestOf } from "../workspace/store";

/**
 * Which models may be sent what a goal holds (docs/model.md, "What a model may receive"). A goal holds the highest level of its workspace
 * and projects, in the files it runs on and in those of now, and whatever a platform goal has read of another workspace. Every place that
 * chooses a model asks here, so that no attempt, no fallback of the gateway and no read of another workspace sends a model more than it
 * may receive.
 */
type Model = SnapshotManifest["models"][number];
/** A model as it may be used: `data` is what it may be sent. */
export type ClearedModel = Model & { readonly data: DataLevel };
export type LeveledTask = Pick<TaskRow, "workspace_id" | "root_id" | "snapshot_digest">;

/**
 * What the platform's reads of these goals brought in: the highest level an attempt of them read of another workspace. A goal that heals or
 * learns from another is given that one's record, so it holds what that one read too. Read along `tasks_root` and `attempts_task`.
 */
function readInto(db: Db, rootId: string): DataLevel | undefined {
  const root = db.prepare("SELECT created_by FROM tasks WHERE id=?").get(rootId) as { created_by: string } | undefined;
  const source = /^(?:heal|learn):(.+)$/u.exec(root?.created_by ?? "")?.[1];
  const from = source === undefined ? undefined : (db.prepare("SELECT root_id FROM tasks WHERE id=?").get(source) as { root_id: string } | undefined)?.root_id;
  const levels = db.prepare("SELECT DISTINCT json_extract(a.payload_json, '$.read') AS level FROM json_each(?) j CROSS JOIN tasks t ON t.root_id = j.value CROSS JOIN attempts a ON a.task_id = t.id WHERE json_type(a.payload_json, '$.read') IS NOT NULL")
    .all(JSON.stringify(from === undefined ? [rootId] : [rootId, from])) as Array<{ level: DataLevel }>;
  return levels.length === 0 ? undefined : highestData(...levels.map((one) => one.level));
}

/** What a goal holds: the level a model must be cleared for to be sent any of it. `active` is the workspace as it is now. */
export function levelOf(gov: Gov, task: LeveledTask, active = activeManifest(gov, task.workspace_id)): DataLevel {
  return highestData(dataOf(manifestOf(gov, task.snapshot_digest)), dataOf(active), active.platform === undefined ? undefined : readInto(gov.db, task.root_id));
}

/**
 * The models a workspace calls, split by whether they may be sent content of `level`. What a model may receive is what the files say, and for
 * one the holder's files of now name too, the lower of the two: a tightening holds for work already queued. `active` is the workspace as it
 * is now, where the caller has read it.
 */
export function modelsAt(gov: Gov, workspaceId: string, manifest: SnapshotManifest, level: DataLevel, active?: SnapshotManifest): { readonly allowed: readonly ClearedModel[]; readonly withheld: readonly ClearedModel[]; readonly from: ReturnType<typeof modelsOf>["from"] } {
  const { models, from } = modelsOf(gov, workspaceId, manifest);
  // Inherited models are read from the admin workspace as it is now already.
  const now = from ? [] : (active ?? activeManifest(gov, workspaceId)).models;
  const cleared = models.map((model): ClearedModel => {
    const current = now.find((one) => one.name === model.name);
    return { ...model, data: current ? lowestData(model.data ?? DEFAULT_DATA, current.data ?? DEFAULT_DATA) : (model.data ?? DEFAULT_DATA) };
  });
  return { allowed: cleared.filter((model) => mayReceive(model.data, level)), withheld: cleared.filter((model) => !mayReceive(model.data, level)), from };
}
