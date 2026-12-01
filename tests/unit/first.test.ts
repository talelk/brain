import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { firstScript, type FirstFiles } from "../../apps/web/preload-plugin";
import { FIRST_QUESTION, goalQuestion, PAGE_AT, pageOf } from "../../apps/web/src/lib/first";

/** The script `index.html` runs first (docs/architecture.md section 10, First paint): it asks for what the app would ask for itself. */
const files: FirstFiles = {
  pages: Object.fromEntries(["home", ...Object.values(PAGE_AT)].map((page) => [page, [`/assets/${page}.js`]])),
  locales: { en: ["/assets/en.js"], fr: ["/assets/fr.js"], ar: ["/assets/ar.js"] },
};

async function run(address: string, options: { saved?: string; browser?: string; me?: unknown } = {}): Promise<{ links: string[]; asked: string[] }> {
  const url = new URL(address, "http://brain.test");
  const links: string[] = [];
  const asked: string[] = [];
  const window: { brainFirst?: Map<string, unknown> } = {};
  runInNewContext(firstScript(files), {
    window, location: url, URLSearchParams, navigator: { language: options.browser ?? "en-GB" },
    localStorage: { getItem: () => options.saved ?? null },
    document: { createElement: () => ({}), head: { appendChild: (link: { href: string }) => links.push(link.href) } },
    fetch: (_path: string, init: { body: string }) => { asked.push(init.body); return Promise.resolve({ clone: () => ({ json: () => Promise.resolve({ output: options.me ?? { workspaces: [] } }) }) }); },
    setTimeout: () => undefined,
  });
  await new Promise((done) => setTimeout(done, 0));
  expect([...window.brainFirst!.keys()]).toEqual(asked);
  return { links, asked };
}

describe("the first script", () => {
  it("asks for the code of the page the app opens at an address, and for its language", async () => {
    for (const path of ["/", "/work/queue", "/inbox", "/w/shop", "/w/shop/tasks/t_1", "/w/shop/knowledge/memory/x", "/settings", "/new", "/users", "/profile", "/insights", "/live", "/nowhere"]) {
      expect([path, (await run(path)).links]).toEqual([path, ["/assets/en.js", `/assets/${pageOf(path)}.js`]]);
    }
    expect((await run("/inbox?lang=ar", { saved: "fr" })).links[0]).toBe("/assets/ar.js");
    expect((await run("/inbox", { saved: "fr", browser: "ar-TN" })).links[0]).toBe("/assets/fr.js");
    expect((await run("/inbox", { browser: "ar-TN" })).links[0]).toBe("/assets/ar.js");
    expect((await run("/inbox", { browser: "de-DE" })).links[0]).toBe("/assets/en.js");
  });

  it("asks who is signed in, and on a goal's address the goal as the app asks it, in a workspace the person sees", async () => {
    const me = { workspaces: [{ id: "ws_1", slug: "shop" }] };
    const goal = JSON.stringify({ type: "task.get", input: { workspaceId: "ws_1", taskId: "t_1", view: "summary" } });
    expect((await run("/w/shop/tasks/t_1", { me })).asked).toEqual([FIRST_QUESTION, goal]);
    expect((await run("/w/other/tasks/t_1", { me })).asked).toEqual([FIRST_QUESTION]);
    expect((await run("/inbox", { me })).asked).toEqual([FIRST_QUESTION]);
    expect(FIRST_QUESTION).toBe(JSON.stringify({ type: "me", input: {} }));
    expect(goalQuestion("/w/shop/tasks/t_1/", me.workspaces)).toBe(goal);
  });
});
