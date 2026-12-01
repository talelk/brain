import { startOrRefuse } from "@brain/contracts/startup";
import { configFromEnv } from "./config";
import { readCredential } from "./keys";
import { connectRefusal, Runner } from "./runner";
import { stopSignals } from "./signals";

const stop = stopSignals();
const { cfg, runner } = await startOrRefuse("The Brain runner", async () => {
  const cfg = configFromEnv();
  const enrolled = readCredential(cfg.stateDir) !== undefined;
  const runner = await Runner.connect(cfg).catch((error: unknown) => { throw connectRefusal(cfg, enrolled, error); });
  return { cfg, runner };
});
console.log(`Brain runner ${cfg.name} (${runner.runnerId}) connected to ${cfg.governorUrl}`);
await runner.run(stop.drain, stop.now);
// The loops have ended or been given their time: leave with success, whatever a request still in flight is waiting for.
process.exit(0);
