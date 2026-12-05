import { Worker } from "node:worker_threads";
import type { Clock } from "@brain/contracts";
import type { Answered, Asked, Ended, Ending, Jobs } from "./worker";

/**
 * The Governor's side of the reading worker (worker.ts). The thread is started by the first job and ended once nothing was asked of it for a
 * while, so an idle Brain holds none; what it had verified of the audit log it hands to the next one. A thread that dies fails the jobs it
 * was given, and the next job starts another, which verifies anew.
 */
export interface Reader {
  run<K extends keyof Jobs>(job: K, input: Parameters<Jobs[K]>[0]): Promise<Awaited<ReturnType<Jobs[K]>>>;
  close(): void;
}

/** A thread holds 15 to 30 MB once it has read the whole log, which the system gets back only when the thread ends: it ends four seconds after the last read. */
const IDLE_MS = 4_000;

export function createReader(dataDir: string, clock: Clock): Reader {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let closed = false;
  let next = 0;
  /** What the thread that ended last had verified of the audit log: the next one goes on from there. */
  let carried: Ended["carried"];
  /** Threads asked to end, until they have handed over. */
  const ending = new Map<Worker, Promise<void>>();
  const waiting = new Map<number, { readonly done: (output: unknown) => void; readonly fail: (error: Error) => void }>();

  /** Drops the thread that failed, with the jobs it had. */
  const fail = (reason: string): void => {
    clearTimeout(idle);
    const gone = worker;
    worker = undefined;
    for (const one of waiting.values()) one.fail(new Error(reason));
    waiting.clear();
    void gone?.terminate();
  };
  /** Ends an idle thread once it has handed over what it holds. */
  const retire = (): void => {
    const gone = worker;
    worker = undefined;
    if (!gone) return;
    ending.set(gone, new Promise<void>((over) => {
      gone.on("message", (ended: Ended) => { carried = ended.carried; ending.delete(gone); void gone.terminate(); over(); });
      gone.on("exit", () => { ending.delete(gone); over(); });
    }));
    gone.postMessage({ end: true } satisfies Ending);
  };
  const settled = (): void => {
    if (waiting.size > 0) return;
    // A thread with nothing to do keeps no process alive.
    worker?.unref();
    clearTimeout(idle);
    idle = setTimeout(retire, IDLE_MS);
    idle.unref();
  };
  const start = (): Worker => {
    const made = new Worker(new URL("./boot.mjs", import.meta.url), { workerData: { dataDir, carried }, execArgv: [] });
    made.on("message", (answered: Answered | Ended) => {
      if (!("id" in answered)) return;
      const one = waiting.get(answered.id);
      waiting.delete(answered.id);
      if (one) { if ("error" in answered) one.fail(new Error(answered.error)); else one.done(answered.output); }
      settled();
    });
    made.on("error", (error) => { if (made === worker) fail(`the reading thread failed: ${error.message}`); });
    made.on("exit", (code) => { ending.delete(made); if (made === worker) fail(`the reading thread ended with code ${code}`); });
    return made;
  };

  return {
    run: async (job, input) => {
      // A thread that is handing over what it verified has not set `carried` yet: the next one starts from it, not from the beginning.
      while (ending.size > 0 && !closed) await Promise.all(ending.values());
      return new Promise<never>((done, refuse) => {
      if (closed) { refuse(new Error("the Governor is closing")); return; }
      clearTimeout(idle);
      worker ??= start();
      worker.ref();
      const id = ++next;
      waiting.set(id, { done: done as (output: unknown) => void, fail: refuse });
      worker.postMessage({ id, job, input, now: clock.nowMs() } satisfies Asked);
      });
    },
    close() {
      closed = true;
      for (const one of ending.keys()) void one.terminate();
      fail("the Governor is closing");
    },
  };
}
