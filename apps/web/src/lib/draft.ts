/** A goal typed and not yet sent, kept in this browser for each workspace, so a lost connection or a reload costs no words. */
const KEY = "brain.draft.";
export const readDraft = (workspaceId: string): string => { try { return localStorage.getItem(KEY + workspaceId) ?? ""; } catch { return ""; } };
export function keepDraft(workspaceId: string, text: string): void {
  try { if (text === "") localStorage.removeItem(KEY + workspaceId); else localStorage.setItem(KEY + workspaceId, text); } catch { /* a convenience only */ }
}
