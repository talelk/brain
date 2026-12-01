import { approvalNextDay } from "./approval-next-day";
import { changeObjective } from "./change-objective";
import { corruptedCheckpoint } from "./corrupted-checkpoint";
import { deployDuringExecution } from "./deploy";
import { exhaustBudget } from "./exhaust-budget";
import { externalAction } from "./external-action";
import { interruptModel } from "./interrupt-model";
import { killGovernor } from "./kill-governor";
import { killRunner } from "./kill-runner";
import { longObjective } from "./long-objective";
import { longTask } from "./long-task";
import { maliciousTool } from "./malicious-tool";
import { replayTask } from "./replay";
import type { Scenario } from "./scenario";
import { switchEngine } from "./switch-engine";
import { switchRunner } from "./switch-runner";

/** The scenarios of the benchmark, in the order of its table. */
export const SCENARIOS: readonly Scenario[] = [
  longTask, longObjective, killRunner, killGovernor, switchRunner, switchEngine, interruptModel, externalAction, approvalNextDay, changeObjective, exhaustBudget, replayTask, maliciousTool,
  corruptedCheckpoint, deployDuringExecution,
];
