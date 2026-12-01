import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { installedVersion } from "./package-version";
import type { EngineProbe } from "./port";

/**
 * An engine's own library, where the engine is one (Pi, Claude). Whether it is there is looked up without loading it, as either holds tens
 * of MB of a runner's memory, and it is loaded at the first attempt that needs it. One that does not load leaves its engine unavailable,
 * with the reason, until the runner starts again: a process keeps what a failed import made.
 */

/** What the failure of an attempt starts with when its engine's library did not load: the runner's fault, never the task's. */
export const LIBRARY_FAILURE = "engine library did not load";

/** Why each library that failed to load did. */
const broken = new Map<string, string>();

/** How many libraries failed to load in this process: a runner that sees it grow says at once which engines it still has. */
export const brokenLibraries = (): number => broken.size;

function present(name: string): boolean {
  try { return existsSync(fileURLToPath(import.meta.resolve(name))); } catch { return false; }
}

/** What a runner says of an engine that is the library `name`: its version, and whether an attempt could load it, without loading it. */
export function probeLibrary(engine: string, name: string): EngineProbe {
  const version = installedVersion(name);
  const why = broken.get(name) ?? (present(name) ? undefined : `${name} is not installed`);
  return { id: engine, ...(version ? { version } : {}), ready: why === undefined, ...(why ? { why } : {}) };
}

/** Loads the library, for an attempt that is about to use it. */
export async function loadLibrary<T>(name: string): Promise<T> {
  try {
    return (await import(name)) as T;
  } catch (error) {
    const said = error instanceof Error ? (error.cause instanceof Error ? `${error.message} ${error.cause.message}` : error.message) : String(error);
    const why = `${LIBRARY_FAILURE}: ${name}: ${said.replace(/\s+/gu, " ").trim().slice(0, 300)}`;
    broken.set(name, why);
    throw new Error(why, { cause: error });
  }
}
