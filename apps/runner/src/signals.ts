/**
 * How a runner process is told to stop: the first SIGINT or SIGTERM drains it (it claims nothing more and what runs saves and yields), a
 * second stops it at once.
 */
export function stopSignals(say: (line: string) => void = console.log): { readonly drain: AbortSignal; readonly now: AbortSignal } {
  const drain = new AbortController();
  const now = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (drain.signal.aborted) { say("runner stopping now"); now.abort(); return; }
      say("runner draining: it claims nothing more, and what runs saves its progress and yields; signal again to stop at once");
      drain.abort();
    });
  }
  return { drain: drain.signal, now: now.signal };
}
