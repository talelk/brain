import type { RunnerConfig } from "../../apps/runner/src/config";
import { Runner } from "../../apps/runner/src/runner";

/**
 * The real runner as a process of its own, for a test that kills it (crash.test.ts). Its settings come in `BRAIN_TEST_RUNNER`; each `run`
 * message has it claim and run one attempt, and it answers when that is over. There is no launcher: tool scripts run directly on this host
 * through the test-only path that `main.ts` cannot set.
 */
const runner = await Runner.connect({ ...(JSON.parse(process.env["BRAIN_TEST_RUNNER"] ?? "") as RunnerConfig), unsandboxedForTests: true });
process.on("message", () => {
  void runner.runOnce().then((worked) => process.send?.({ worked }), (error: unknown) => process.send?.({ failed: error instanceof Error ? error.message : String(error) }));
});
// The test that started this process is gone: so is this runner.
process.on("disconnect", () => process.exit(0));
process.send?.({ ready: true });
