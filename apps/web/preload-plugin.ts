import type { Plugin } from "vite";
import { FIRST_QUESTION, goalQuestion, LOCALE_KEY, localeFrom, PAGE_AT, segmentOf } from "./src/lib/first.ts";

/** The source file of each page `lib/preload.ts` loads. */
const SOURCES: Readonly<Record<string, string>> = {
  home: "screens/Home.tsx", work: "screens/Work.tsx", inbox: "screens/Inbox.tsx", task: "screens/Task.tsx", knowledge: "screens/Knowledge.tsx",
  settings: "screens/Settings.tsx", newWorkspace: "screens/NewWorkspace.tsx", users: "screens/Users.tsx", profile: "screens/Profile.tsx",
  insights: "screens/Insights.tsx", live: "screens/Live.tsx",
};

/**
 * The parts a page loads only when a person asks for them, each with its source file and the page that holds the button: what they weigh
 * beyond that page is measured and budgeted by itself (docs/resources.json, `web.lazy`), and the script of `index.html` never preloads them.
 */
const LAZY: Readonly<Record<string, { readonly source: string; readonly page: string }>> = { interaction: { source: "interaction/entry.ts", page: "task" } };

/** The files each page and each language need beyond the frame's, and those of each part that comes on request beyond its page's. */
export interface FirstFiles { readonly pages: Readonly<Record<string, readonly string[]>>; readonly locales: Readonly<Record<string, readonly string[]>>; readonly lazy?: Readonly<Record<string, readonly string[]>> }

/**
 * The script `index.html` runs before anything else: it asks for the code of the page the address opens and for the language, with the same
 * rules as the app's (`lib/first.ts`, whose functions it carries as they are written), and asks who is signed in while they come.
 */
export const firstScript = (files: FirstFiles): string => `(() => {
const PAGE_AT = ${JSON.stringify(PAGE_AT)};
const segmentOf = ${segmentOf.toString()};
const localeFrom = ${localeFrom.toString()};
const files = ${JSON.stringify(files)};
let asked = null, saved = null;
try { asked = new URLSearchParams(location.search).get("lang"); saved = localStorage.getItem(${JSON.stringify(LOCALE_KEY)}); } catch {}
const page = PAGE_AT[segmentOf(location.pathname)] || "home";
const goalQuestion = ${goalQuestion.toString()};
const asking = window.brainFirst = new Map();
// An answer nobody took by now would be old news to whoever asks it later.
setTimeout(() => asking.clear(), 15000);
const ask = (body) => {
  const answer = fetch("/v1/query", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body });
  answer.catch(() => undefined);
  asking.set(body, answer);
  return answer;
};
ask(${JSON.stringify(FIRST_QUESTION)}).then((answer) => answer.clone().json()).then((me) => { const goal = goalQuestion(location.pathname, me.output.workspaces); if (goal) ask(goal); }).catch(() => undefined);
// After the question, which is a few hundred bytes: on a slow line the files already asked for stand before an answer in the queue, and the page waits for it.
for (const file of [...(files.locales[localeFrom(asked, saved, navigator.language)] || []), ...(files.pages[page] || [])]) {
  const link = document.createElement("link");
  link.rel = "modulepreload"; link.crossOrigin = ""; link.href = file;
  document.head.appendChild(link);
}
})();`;

/** Writes that script into the built `index.html`, with the files of this build. */
export const preloadFirst = (): Plugin => ({
  name: "brain-preload-first",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler(_html, context) {
      const chunks = Object.values(context.bundle ?? {}).flatMap((output) => (output.type === "chunk" ? [output] : []));
      const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
      /** A file and everything it imports at once. */
      const closure = (fileName: string, seen = new Set<string>()): Set<string> => {
        if (!seen.has(fileName)) { seen.add(fileName); for (const next of byName.get(fileName)?.imports ?? []) closure(next, seen); }
        return seen;
      };
      const frame = new Set(chunks.filter((chunk) => chunk.isEntry).flatMap((chunk) => [...closure(chunk.fileName)]));
      const needs = (source: string): string[] => {
        const found = chunks.find((chunk) => chunk.moduleIds.some((id) => id.endsWith(`/apps/web/src/${source}`)));
        if (!found) throw new Error(`the build has no chunk with ${source}`);
        return [...closure(found.fileName)].filter((file) => !frame.has(file)).map((file) => `/${file}`);
      };
      const pages = Object.fromEntries(Object.entries(SOURCES).map(([page, source]) => [page, needs(source)]));
      const files: FirstFiles = {
        pages,
        locales: Object.fromEntries(["en", "fr", "ar"].map((locale) => [locale, needs(`i18n/${locale}.ts`)])),
        lazy: Object.fromEntries(Object.entries(LAZY).map(([name, part]) => [name, needs(part.source).filter((file) => !(pages[part.page] ?? []).includes(file))])),
      };
      // First in the head: a script after the stylesheet would wait for it.
      return [{ tag: "script", children: firstScript(files), injectTo: "head-prepend" }];
    },
  },
});
