/**
 * What a person typed in a goal's composer and did not send, kept for the goal: the light composer and the conversation's own hand it to each
 * other, and it survives the one reload the page makes when its code is stale (a deploy), so that no words are lost to it. Per tab.
 */
const KEY = "brain.drafts";
const read = (): Record<string, string> => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, string>; } catch { return {}; } };
export const drafts = {
  get: (id: string): string | undefined => read()[id],
  set: (id: string, words: string): void => {
    try {
      const all = read();
      if (words === "") delete all[id]; else all[id] = words;
      sessionStorage.setItem(KEY, JSON.stringify(all));
    } catch { /* no storage: the words stay in the box only */ }
  },
};
