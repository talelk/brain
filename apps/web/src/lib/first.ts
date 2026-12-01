/**
 * What a page needs before it can show anything: the code of the page its address opens and the language it is read in. The app asks for
 * them as it starts, and the build writes the same rules into `index.html`, so that both start coming with the first request
 * (`preload-plugin.ts`). Nothing here imports anything: the build reads it too.
 */

/** The first part of an address after its workspace, and the page it opens; any other opens Home. */
export const PAGE_AT: Readonly<Record<string, string>> = {
  work: "work", inbox: "inbox", tasks: "task", knowledge: "knowledge", settings: "settings", new: "newWorkspace", users: "users", profile: "profile",
  insights: "insights", live: "live",
};

/** The first part of an address after its workspace; empty at Home. */
export const segmentOf = (pathname: string): string => pathname.replace(/^\/w\/[^/]+/u, "").split("/")[1] ?? "";

/** The page an address opens, by name. */
export const pageOf = (pathname: string): string => PAGE_AT[segmentOf(pathname)] ?? "home";

export const LOCALE_KEY = "brain.locale";

/** The first question of every page, who is signed in, as it is sent; `index.html` asks it at once and the app takes that answer. */
export const FIRST_QUESTION = '{"type":"me","input":{}}';

/**
 * What a goal's page asks first, as the app sends it: `index.html` asks it as soon as it knows who is signed in, which names the workspace
 * of the address. Nothing for any other address or a workspace the person does not see.
 */
export function goalQuestion(pathname: string, workspaces: ReadonlyArray<{ readonly id: string; readonly slug: string }>): string | undefined {
  const found = /^\/w\/([^/]+)\/tasks\/([^/]+)\/?$/u.exec(pathname);
  const workspace = found && workspaces.find((one) => one.slug === found[1]);
  return workspace ? JSON.stringify({ type: "task.get", input: { workspaceId: workspace.id, taskId: found[2], view: "summary" } }) : undefined;
}

/** The language: asked for in the address, else saved, else the browser's, else English. */
export function localeFrom(asked: string | null, saved: string | null, browser: string): "en" | "fr" | "ar" {
  const known = (value: string | null): value is "en" | "fr" | "ar" => value === "en" || value === "fr" || value === "ar";
  if (known(asked)) return asked;
  if (known(saved)) return saved;
  const prefix = browser.slice(0, 2).toLowerCase();
  return known(prefix) ? prefix : "en";
}
