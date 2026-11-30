import type { PlayFile } from "@brain/contracts";

/** A goal typed and not yet sent, kept in this browser for each workspace, so a lost connection or a reload costs no words. */
const KEY = "brain.draft.";
export const readDraft = (workspaceId: string): string => { try { return localStorage.getItem(KEY + workspaceId) ?? ""; } catch { return ""; } };
export function keepDraft(workspaceId: string, text: string): void {
  try { if (text === "") localStorage.removeItem(KEY + workspaceId); else localStorage.setItem(KEY + workspaceId, text); } catch { /* a convenience only */ }
}

/** A Play drafted from a suggestion, kept until its form is saved or the tab closes, so a reload of the form keeps it. */
const PLAY = "brain.play-draft.";
export function keepPlayDraft(workspaceId: string, name: string, play: PlayFile): void {
  try { sessionStorage.setItem(`${PLAY}${workspaceId}.${name}`, JSON.stringify(play)); } catch { /* the form opens empty */ }
}
export function readPlayDraft(workspaceId: string, name: string): PlayFile | undefined {
  try { const kept = sessionStorage.getItem(`${PLAY}${workspaceId}.${name}`); return kept === null ? undefined : (JSON.parse(kept) as PlayFile); } catch { return undefined; }
}

/** The suggestions a person dismissed, remembered by the browser (the last 100). */
const DISMISSED = "brain.suggestions.dismissed";
const dismissedIds = (): string[] => { try { const held = JSON.parse(localStorage.getItem(DISMISSED) ?? "[]") as unknown; return Array.isArray(held) ? held.filter((one): one is string => typeof one === "string") : []; } catch { return []; } };
export const isDismissed = (id: string): boolean => dismissedIds().includes(id);
export function dismiss(id: string): void {
  try { localStorage.setItem(DISMISSED, JSON.stringify([...dismissedIds().filter((one) => one !== id), id].slice(-100))); } catch { /* it comes back next time */ }
}
