/** Something a tool could not do, said in words for the agent that called it. */
export class ToolRefusal extends Error {}
/** A request that left Brain and brought no answer that tells whether it was carried out: the call's outcome is unknown. */
export class UnknownOutcome extends ToolRefusal {}
/** An HTTP answer after which the request may have been carried out: the server timed out or failed on its way. */
export const mayHaveHappened = (status: number): boolean => status === 408 || status >= 500;

/** How a call ended, as the evidence a person or an agent reads names it: unknown, or answered from the record without being made again. */
export const outcomeSaid = (outcome: string, output: string | null): string => {
  if (output === null) return outcome;
  let said: { unknown?: unknown; replayed?: unknown } | null;
  try { said = JSON.parse(output) as typeof said; } catch { return outcome; }
  if (outcome === "failed" && said?.unknown === true) return "unknown (whether it happened is not known)";
  return outcome === "rejected" && said?.replayed !== undefined ? "not made again (answered from the record: an earlier run did it)" : outcome;
};
