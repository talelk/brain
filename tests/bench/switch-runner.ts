import { strictEqual } from "node:assert/strict";
import { tempDir } from "../runner/git-repo";
import { db, record, start, toRest } from "../e2e/world";
import { cuts, dieOnce } from "./measures";
import { inWorld, type Scenario } from "./scenario";

export const switchRunner: Scenario = {
  id: "switch-runner",
  title: "Switch runner",
  required: "Preserve working state",
  method: "The worker that runs a task is killed after it wrote a file, saved a result and made a call with an effect; another worker, with an empty disk, goes on. Pass: the new worker reads the file and keeps the saved result, the effect is not made again, and the engine's session is reopened.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("other");
    await dieOnce("switch runner");
    const lost = db().prepare("SELECT id, runner_id AS runner FROM attempts WHERE kind='work'").get() as { id: string; runner: string | null };
    await toRest("switch runner", { stateDir: tempDir("bench-other") });
    const task = await record(taskId);
    strictEqual(task.state, "done");
    strictEqual(task.result, "kept across runners", "the new runner did not find the file");
    const calls = task.toolCalls.filter((call) => call.tool === "deploy.ping").length;
    strictEqual(calls, 1, "the effect was made again");
    strictEqual(task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name).join(), "notes.md");
    const resumed = (db().prepare("SELECT detail FROM (SELECT json_extract(body_json, '$.detail') AS detail FROM attempt_events WHERE attempt_id=? AND kind='status') WHERE detail LIKE 'going on from%'").all(lost.id) as Array<{ detail: string }>).map((row) => row.detail);
    strictEqual(resumed.some((line) => line.endsWith("the fixture session is reopened")), true, resumed.join("; "));
    return { measures: { "interrupted attempts recovered": `${cuts("switch runner").recovered} of 1`, "files and saved results kept": "2 of 2", "effects run twice": calls - 1, "session": "reopened" } };
  }),
};
