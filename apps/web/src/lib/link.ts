/** What an invitation or a reset link carries in the address: `#invite=<token>` or `#reset=<token>`. The fragment never reaches a server log. */
export function linkFromAddress(): { kind: "invite" | "reset"; token: string } | undefined {
  const found = /^#(invite|reset)=([\w-]{20,200})$/u.exec(location.hash);
  return found ? { kind: found[1] as "invite" | "reset", token: found[2] ?? "" } : undefined;
}

/**
 * Whether what is on screen is current, from what the browser and the live stream say. Pure, so it is tested without a browser.
 */
export type LinkState = "live" | "connecting" | "offline";

/** The Governor says something at least every 15 seconds on the stream; after this long without a word the stream is taken for dead. */
export const SILENT_MS = 40_000;

export interface Signals {
  /** `navigator.onLine`: false is certain, true only means a network exists. */
  readonly online: boolean;
  /** The last request did not reach the Governor. */
  readonly unreachable: boolean;
  /** The stream of changes is open. */
  readonly open: boolean;
  /** When the stream last said anything. */
  readonly heardAt: number;
}

export function linkState(signals: Signals, now: number): LinkState {
  if (!signals.online || signals.unreachable) return "offline";
  return signals.open && !silent(signals, now) ? "live" : "connecting";
}

/** An open stream that has said nothing for too long: it is opened again. */
export const silent = (signals: Pick<Signals, "open" | "heardAt">, now: number): boolean => signals.open && now - signals.heardAt > SILENT_MS;
