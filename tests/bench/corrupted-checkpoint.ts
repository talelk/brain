import { ok, strictEqual } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { readArtifact } from "../../apps/governor/src/trust/artifacts";
import { manifestOf } from "../../apps/governor/src/workspace/store";
import { tempDir } from "../runner/git-repo";
import { db, harness, record, savepoint, start, startRunner, toRest, workspaceId } from "../e2e/world";
import { dieOnce, pathOf } from "./measures";
import { inWorld, type Scenario } from "./scenario";

const flip = (digest: string): void => { const path = pathOf(digest); const bytes = readFileSync(path); bytes[0] = (bytes[0] ?? 0) ^ 1; writeFileSync(path, bytes); };

export const corruptedCheckpoint: Scenario = {
  id: "corrupted-checkpoint",
  title: "Corrupted checkpoint",
  required: "Detect corruption and refuse unsafe resume",
  method: "One byte of the saved engine session of an interrupted task is flipped in the store, and later one byte of a saved result and of an agent's instructions. Pass: the damaged session is never reopened (the work goes on from the record and says so), a damaged file is refused on read, and no agent runs on damaged instructions.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("corrupt");
    await dieOnce("corrupt");
    const lost = (db().prepare("SELECT id FROM attempts WHERE kind='work'").get() as { id: string }).id;
    flip(savepoint(lost).session?.digest ?? "");
    await toRest("corrupt", { stateDir: tempDir("bench-corrupt") });
    const task = await record(taskId);
    strictEqual(task.state, "done");
    const said = (db().prepare("SELECT detail FROM (SELECT json_extract(body_json, '$.detail') AS detail FROM attempt_events WHERE attempt_id=? AND kind='status') WHERE detail LIKE 'going on from%'").all(lost) as Array<{ detail: string }>).map((row) => row.detail);
    ok(said.some((line) => line.includes("the saved session is damaged")), said.join("; "));

    const reported = await start("report");
    await toRest("corrupt");
    const digest = (await record(reported)).artifacts.find((one) => one.name === "report.md")?.digest ?? "";
    flip(digest);
    let read = "read";
    try { readArtifact(harness.governor.gov, digest as `sha256:${string}`); } catch { read = "refused"; }
    strictEqual(read, "refused");
    strictEqual((await harness.admin.fetch(`/v1/artifacts/${digest}`)).status, 404);
    const { snapshot } = db().prepare("SELECT active_snapshot AS snapshot FROM workspaces WHERE id=?").get(workspaceId) as { snapshot: string };
    flip(manifestOf(harness.governor.gov, snapshot as never).agents["plain"]?.prompt.digest ?? "");
    const next = await start("plain");
    const empty = await startRunner({ stateDir: tempDir("bench-empty") });
    await empty.run();
    empty.kill();
    const failed = (await record(next)).attempts[0];
    strictEqual(failed?.state, "failed");
    ok(failed.failure?.detail.includes("blob"), failed.failure?.detail);
    return { measures: { "damaged things": "session, saved result, agent instructions", "reopened": 0, "refused": 3 } };
  }),
};
