/**
 * The chat library announces every message, chunk and tool call to a developer-tools bus on `window`, which nothing of Brain reads. A page
 * that holds the words of an answer, a goal's evidence and a proposed direction does not hand them to any script that listens for it: the
 * library is given an event target of its own instead, and its announcements stay inside it. Imported before the library, so it is set first.
 */
(globalThis as { __TANSTACK_EVENT_TARGET__?: EventTarget }).__TANSTACK_EVENT_TARGET__ = new EventTarget();
