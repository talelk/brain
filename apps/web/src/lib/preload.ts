import { pageOf } from "./first";

/**
 * The code of each page, downloaded when it is first needed. The page an address opens starts coming with the first request; Inbox and a
 * goal's page, where a person most often goes next, come once the browser is idle; every other comes when a link to it is pointed at or
 * focused, so that following it rarely waits.
 */
export const pages = {
  home: () => import("../screens/Home"),
  work: () => import("../screens/Work"),
  inbox: () => import("../screens/Inbox"),
  task: () => import("../screens/Task"),
  knowledge: () => import("../screens/Knowledge"),
  settings: () => import("../screens/Settings"),
  newWorkspace: () => import("../screens/NewWorkspace"),
  users: () => import("../screens/Users"),
  profile: () => import("../screens/Profile"),
  insights: () => import("../screens/Insights"),
  live: () => import("../screens/Live"),
};
export type PageName = keyof typeof pages;

/** The page an address opens. */
export const pageAt = (pathname: string): PageName => pageOf(pathname) as PageName;

/** Downloads ahead of use whose failure is nobody's yet. */
let ahead = 0;
/** Downloads a page's code ahead of its use; a failure is left for the page's own load to report. */
export const preload = (name: PageName): void => { ahead += 1; void pages[name]().then(() => { ahead -= 1; }, () => undefined); };
/** Whether code that did not arrive was only asked for ahead of its use: the page a person is on, and what they typed there, then stays. */
export const onlyAhead = (): boolean => { if (ahead === 0) return false; ahead -= 1; return true; };

/** The page a link of this app leads to, preloaded as the person reaches for it: pointing, touching or moving the keyboard there. */
function reached(event: Event): void {
  const link = (event.target as Element | null)?.closest?.("a[href^='/']");
  if (link) preload(pageAt(new URL((link as HTMLAnchorElement).href).pathname));
}

/** How long after the first page's code the two pages a person most often goes to next are asked for. */
const LATER_MS = 3000;

/** Starts both: the current page's code now, and the rest when they are reached for. */
export function preloadPages(): void {
  for (const type of ["pointerover", "focusin", "touchstart"]) document.addEventListener(type, reached, { passive: true });
  const idle = (work: () => void): void => { if ("requestIdleCallback" in window) window.requestIdleCallback(work); else setTimeout(work, 100); };
  // Only once the page itself has had its code and its first answers, so that nothing ahead of time competes with what is shown.
  void pages[pageAt(location.pathname)]().catch(() => undefined).finally(() => setTimeout(() => idle(() => { preload("inbox"); preload("task"); }), LATER_MS));
}
