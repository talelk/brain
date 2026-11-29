import { configFromEnv } from "./config";
import { Runner } from "./runner";
import { stopSignals } from "./signals";

const cfg = configFromEnv();
const stop = stopSignals();
const runner = await Runner.connect(cfg);
console.log(`Brain runner ${cfg.name} (${runner.runnerId}) connected to ${cfg.governorUrl}`);
await runner.run(stop.drain, stop.now);
// The loops have ended or been given their time: leave with success, whatever a request still in flight is waiting for.
process.exit(0);
