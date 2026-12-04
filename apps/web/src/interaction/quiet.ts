/**
 * The chat library announces every message, chunk and tool call to a developer-tools bus, which it takes from `globalThis` when one is set and
 * from `window` when none is, and which nothing of Brain reads. A page that holds the words of an answer, a goal's evidence and a proposed
 * direction does not hand them to any script that listens for it: the bus is a target that takes every announcement and keeps none, so there
 * is nothing on `window`, and nothing on the global either, for a script to listen to. Imported before the library, so it is set first.
 */
const nowhere = { addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => true };
(globalThis as { __TANSTACK_EVENT_TARGET__?: unknown }).__TANSTACK_EVENT_TARGET__ = nowhere;
