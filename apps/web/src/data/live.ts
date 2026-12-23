/**
 * The one live connection: `GET /v1/events` says "something changed in this workspace" and the mounted queries that may show it read again,
 * together: those that read that workspace alone, and every one that may show something of another. Changes are coalesced, so a busy task
 * costs one round of reads a second at most.
 * While the stream is down a slow pulse keeps screens fresh.
 * `link()` says whether the screen is current (lib/link.ts): the top bar shows it and, offline, nothing is submitted.
 */
import { createMemo, createRoot, createSignal } from "solid-js";
import { linkState, silent, type LinkState, type Signals } from "../lib/link";

/** A mounted query: how it reads again, and the one workspace it reads; undefined when a change anywhere may change its answer. */
interface Listener { readonly read: () => void; readonly of?: () => string | undefined }

const MIN_GAP_MS = 1000;
const COALESCE_MS = 250;
const FALLBACK_MS = 15_000;
const CHECK_MS = 5000;

const [signals, setSignals] = createSignal<Signals>({ online: typeof navigator === "undefined" || navigator.onLine, unreachable: false, open: false, heardAt: Date.now() });
const [clock, setClock] = createSignal(Date.now());
const patch = (change: Partial<Signals>): void => { setSignals((now) => ({ ...now, ...change })); setClock(Date.now()); };

/** Whether the screen is current. */
export const link: () => LinkState = createRoot(() => createMemo(() => linkState(signals(), clock())));
/** Nothing that changes something is sent while this holds: the Governor cannot be reached. */
export const offline = (): boolean => link() === "offline";
/** When a screen last had a fresh answer: what the "updated" indicator of the top bar says. */
export const [updatedAt, markFresh] = createSignal(Date.now());
/** A request says whether it reached the Governor. */
export const reached = (ok: boolean): void => { if (signals().unreachable === ok) patch({ unreachable: !ok }); };

const listeners = new Set<Listener>();
let source: EventSource | undefined;
/** Whether a stream was open before, since someone signed in: the next one follows a gap. */
let opened = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let pulse: ReturnType<typeof setInterval> | undefined;
let check: ReturnType<typeof setInterval> | undefined;
let lastFlush = 0;
/** How often something may have changed so far: an answer asked for before the last time may be older than what it says. */
let changes = 0;
export const changeCount = (): number => changes;
/** What changed since the last round of reads: some workspaces, or anything. */
let changed: Set<string> | "anything" = new Set();

function flush(): void {
  timer = undefined;
  lastFlush = Date.now();
  const what = changed;
  changed = new Set();
  for (const listener of [...listeners]) {
    const workspace = listener.of?.();
    if (what === "anything" || workspace === undefined || what.has(workspace)) listener.read();
  }
}

/**
 * Ask the mounted queries to read again: those a change of `workspaceId` may touch, or all of them. `now` skips the wait (after a command
 * the person just sent).
 */
export function invalidate(now = false, workspaceId?: string): void {
  changes += 1;
  if (workspaceId === undefined) changed = "anything";
  else if (changed !== "anything") changed.add(workspaceId);
  if (now) { clearTimeout(timer); flush(); return; }
  timer ??= setTimeout(flush, Math.max(COALESCE_MS, lastFlush + MIN_GAP_MS - Date.now()));
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Opens the stream once someone is signed in; closes it when they sign out. */
export function connectLive(enabled: boolean): void {
  source?.close();
  source = undefined;
  patch({ open: false });
  clearInterval(pulse);
  clearInterval(check);
  if (!enabled) { opened = false; return; }
  pulse = setInterval(() => { if (source?.readyState !== EventSource.OPEN && document.visibilityState === "visible") invalidate(); }, FALLBACK_MS);
  // A stream can die without a word (a laptop that slept, a proxy that dropped it): silence opens a new one. After a request that did
  // not arrive, a read asks again, so one lost request does not leave the page saying it is offline.
  check = setInterval(() => {
    setClock(Date.now());
    if (silent(signals(), Date.now())) connectLive(true);
    else if (signals().unreachable && document.visibilityState === "visible") invalidate();
  }, CHECK_MS);
  // What changed since the page began to read, while the stream was not open yet, is told first.
  source = new EventSource(`/v1/events?ago=${Math.ceil(performance.now())}`, { withCredentials: true });
  const heard = (): void => patch({ open: true, heardAt: Date.now() });
  source.addEventListener("changed", (event) => { heard(); invalidate(false, (JSON.parse((event as MessageEvent<string>).data) as { workspaceId: string }).workspaceId); });
  source.addEventListener("ping", heard);
  // The Governor ends a stream every few minutes and the browser reconnects by itself; a silent or refused one is opened again above. One read covers the gap.
  source.addEventListener("open", () => { heard(); reached(true); if (opened) invalidate(); opened = true; });
  // A refused connection (a restart behind a proxy) closes the stream for good: open it again after a pause. A read says at once
  // whether the Governor is gone or only the stream.
  const mine = source;
  source.addEventListener("error", () => { patch({ open: false }); invalidate(); if (mine.readyState === EventSource.CLOSED) setTimeout(() => { if (source === mine) connectLive(true); }, 3000); });
}

document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") invalidate(); });
window.addEventListener("offline", () => patch({ online: false, open: false }));
window.addEventListener("online", () => { patch({ online: true, unreachable: false }); if (source) connectLive(true); invalidate(true); });
