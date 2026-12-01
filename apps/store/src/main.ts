import { portSetting, StartRefusal, startOrRefuse } from "@brain/contracts/startup";
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { startStore } from "./store";

/** The git store's process. Its environment variables are listed in docs/environment.md (packages/contracts/src/env.ts). */
const line = (level: "info" | "warn", text: string): void => void process.stdout.write(`ts=${new Date().toISOString()} level=${level} ${text}\n`);

/** Refuses a key file that is there and holds no public key; one that is not there yet is written by the Governor, and said so. */
function checkKey(keyFile: string): void {
  if (!existsSync(keyFile)) return line("warn", `event=store.key_missing file=${JSON.stringify(keyFile)} requests are refused until the Governor writes it`);
  const pem = readFileSync(keyFile, "utf8");
  try {
    createPublicKey(pem);
  } catch (cause) {
    throw new StartRefusal(`${keyFile} holds no public key`, "name the Governor's store.pub with BRAIN_STORE_PUBLIC_KEY_FILE; delete a damaged one and restart the Governor, which writes it again.", { cause });
  }
}

const store = await startOrRefuse("The Brain git store", async () => {
  const root = process.env["BRAIN_STORE_DIR"];
  const keyFile = process.env["BRAIN_STORE_PUBLIC_KEY_FILE"];
  if (!root || !keyFile) throw new StartRefusal("BRAIN_STORE_DIR and BRAIN_STORE_PUBLIC_KEY_FILE must be set", "name the folder the repositories are kept in, and the Governor's public key file (store.pub in its data folder).");
  const port = portSetting(process.env, "PORT", 3110);
  const host = process.env["BRAIN_BIND_HOST"] || "127.0.0.1";
  checkKey(keyFile);
  const started = await startStore({ root, publicKeyPem: () => readFileSync(keyFile, "utf8") }, port, host);
  line("info", `event=store.listening host=${host} port=${started.port}`);
  return started;
}, { port: "PORT (BRAIN_STORE_PORT with pnpm brain start)", host: "BRAIN_BIND_HOST" });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { void store.close().then(() => process.exit(0)); });
