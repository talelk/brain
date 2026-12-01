import { serve, type ServerType } from "@hono/node-server";
import { addressSetting, portSetting, StartRefusal, startOrRefuse } from "@brain/contracts/startup";
import { statSync } from "node:fs";
import { createGovernor, type Governor } from "./app";
import { log } from "./log";

/** The Governor's process. Its environment variables are listed in docs/environment.md (packages/contracts/src/env.ts). */
async function start(env: NodeJS.ProcessEnv): Promise<{ governor: Governor; servers: ServerType[] }> {
  const port = portSetting(env, "PORT", 3100);
  const hostnames = (env["BRAIN_BIND_HOST"] || "127.0.0.1").split(",").map((entry) => entry.trim()).filter(Boolean);
  const dataDir = env["BRAIN_DATA_DIR"];
  if (!dataDir) throw new StartRefusal("BRAIN_DATA_DIR must name the directory Brain keeps its data in", 'set it, or run "pnpm brain start", which uses ~/.local/share/brain/data.');
  const baseUrl = addressSetting(env, "BRAIN_BASE_URL") ?? `http://localhost:${port}`;
  const gatewayUrl = addressSetting(env, "BRAIN_GATEWAY_URL");
  const storeUrl = addressSetting(env, "BRAIN_STORE_URL");
  const packsDir = env["BRAIN_PACKS_DIR"];
  if (packsDir && !statSync(packsDir, { throwIfNoEntry: false })?.isDirectory()) throw new StartRefusal(`BRAIN_PACKS_DIR names ${packsDir}, which is not a folder`, "name the folder that holds the packs, or leave it unset for those shipped with Brain.");

  const governor = await createGovernor({
    dataDir, baseUrl,
    ...(gatewayUrl ? { gatewayUrl } : {}),
    ...(storeUrl ? { storeUrl } : {}),
    ...(packsDir ? { packsDir } : {}),
    ...(env["BRAIN_LOCAL_RUNNER_TOKEN_FILE"] ? { localRunnerTokenFile: env["BRAIN_LOCAL_RUNNER_TOKEN_FILE"] } : {}),
  });
  // Every address is listened on before timed work begins: one that cannot be is a refusal of the start, not a failure later.
  const servers = await Promise.all(hostnames.map((hostname) => new Promise<ServerType>((listening, refused) => {
    const server: ServerType = serve({ fetch: governor.app.fetch, port, hostname }, () => {
      server.off("error", refused);
      log("info", "governor.listening", { host: hostname, port, node: process.version });
      listening(server);
    });
    server.once("error", refused);
  })));
  return { governor, servers };
}

const { governor, servers } = await startOrRefuse("The Brain Governor", () => start(process.env), { port: "PORT (BRAIN_PORT with pnpm brain start)", host: "BRAIN_BIND_HOST" });
governor.startTimers();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const server of servers) server.close();
    governor.close();
    process.exit(0);
  });
}
