import type { RunnerConfig } from "../../apps/runner/src/config";
import { LauncherClient } from "../../apps/runner/src/launcher-client";
import { Runner } from "../../apps/runner/src/runner";
import { stopSignals } from "../../apps/runner/src/signals";

/**
 * The real runner as a process of its own, for a test that kills it (crash.test.ts). Its settings come in `BRAIN_TEST_RUNNER`; each `run`
 * message has it claim and run one attempt, and it answers when that is over. A `serve` message has it run as `main.ts` does, taking the
 * signals a runner takes, and leave when it has stopped. Without a launcher, tool scripts run directly on this host through the test-only
 * path that `main.ts` cannot set; `launcherSocket` connects a real launcher, for its host commands.
 */
const { launcherSocket, ...cfg } = JSON.parse(process.env["BRAIN_TEST_RUNNER"] ?? "") as RunnerConfig & { launcherSocket?: string };
const runner = await Runner.connect({ ...cfg, unsandboxedForTests: true, ...(launcherSocket ? { launcher: new LauncherClient(launcherSocket, {}) } : {}) });
process.on("message", (message) => {
  if (message === "serve") {
    const stop = stopSignals(() => undefined);
    void runner.run(stop.drain, stop.now).then(() => process.exit(0));
    return;
  }
  void runner.runOnce().then((worked) => process.send?.({ worked }), (error: unknown) => process.send?.({ failed: error instanceof Error ? error.message : String(error) }));
});
// The test that started this process is gone: so is this runner.
process.on("disconnect", () => process.exit(0));
process.send?.({ ready: true });
