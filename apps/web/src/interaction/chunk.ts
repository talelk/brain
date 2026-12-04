/**
 * The chat library's chunk, as the pages ask for it (docs/architecture.md, "The interaction layer"): one lazy entry for every surface that
 * draws with the library, requested once, on browser idle after a surface is drawn and never in the way of it. Light code (the pages) imports
 * only this file; the library and the kit are in `entry.ts`. A chunk that cannot be had stays absent, and every surface goes on without it.
 */
type Entry = typeof import("./entry");
let held: Entry | undefined;
let asked: Promise<Entry | undefined> | undefined;

/** The chunk, once it has come. */
export const library = (): Entry | undefined => held;
/** Asks for the chunk (once), and answers it, or nothing when it could not be had. */
export const fetchLibrary = (): Promise<Entry | undefined> => (asked ??= import("./entry").then((loaded) => (held = loaded), () => undefined));

type Idle = { requestIdleCallback?: (run: () => void, options: { timeout: number }) => number; cancelIdleCallback?: (handle: number) => void };
/** Runs `run` when the browser is idle (soon after, at most `timeout` ms), and answers how to take it back. */
export function whenIdle(run: () => void, timeout = 1500): () => void {
  const idle = window as Idle;
  const handle = idle.requestIdleCallback ? idle.requestIdleCallback(run, { timeout }) : window.setTimeout(run, 300);
  return () => { if (idle.requestIdleCallback) idle.cancelIdleCallback?.(handle); else clearTimeout(handle); };
}
