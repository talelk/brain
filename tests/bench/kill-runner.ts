import { strictEqual } from "node:assert/strict";
import { readArtifact } from "../../apps/governor/src/trust/artifacts";
import { harness, record, start, toRest, eventNumbers, counting } from "../e2e/world";
import { cuts, duplicates } from "./measures";
import { inWorld, type Scenario } from "./scenario";

const STEPS = ["one", "two", "three", "four", "five"];

export const killRunner: Scenario = {
  id: "kill-runner",
  title: "Kill runner five times",
  required: "Recover acknowledged progress",
  method: "A task of five steps, each writing a file, saving a result and calling an external tool with an effect; the worker process is killed (SIGKILL) during each call, after the control process holds its progress. Pass: the task completes, every acknowledged event, file and saved result is there, and no effect is carried out twice.",
  deterministic: true,
  run: (bench) => inWorld(bench, async () => {
    const taskId = await start("steps");
    const killed = await toRest("kill five");
    strictEqual(killed, 5);
    const task = await record(taskId);
    strictEqual(task.state, "done");
    const [work] = task.attempts;
    const numbers = eventNumbers(work?.id ?? "");
    strictEqual(JSON.stringify(numbers), JSON.stringify(counting(numbers.length)), "an acknowledged event is missing");
    const kept = task.artifacts.filter((artifact) => artifact.kind === "output").map((artifact) => artifact.name).sort();
    strictEqual(kept.join(), [1, 2, 3, 4, 5].map((n) => `step${n}.md`).join(), "a saved result was lost");
    const patch = task.artifacts.filter((artifact) => artifact.kind === "patch").at(-1);
    const diff = new TextDecoder().decode(readArtifact(harness.governor.gov, patch?.digest as `sha256:${string}`));
    const files = [1, 2, 3, 4, 5].filter((n) => diff.includes(`b/shop/step${n}.txt`)).length;
    strictEqual(files, 5, "a written file was lost");
    const twice = duplicates(...STEPS.map((word) => `step.${word}`));
    strictEqual(twice, 0, "an effect was carried out twice");
    const lost = cuts("kill five");
    return { measures: { "runner kills": killed, "interrupted attempts recovered": `${lost.recovered} of ${lost.attempts}`, "acknowledged files and results kept": "10 of 10", "model tokens of the lost runs": lost.lostTokens, "effects run twice": twice } };
  }),
};
