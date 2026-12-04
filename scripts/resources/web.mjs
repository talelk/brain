// What the web app weighs as a browser downloads it, and what its stylesheet is made from (docs/architecture.md section 11).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const KB = 1024;
const rounded = (bytes) => Math.round((bytes / KB) * 10) / 10;

/** Builds the web app of `root` into `outDir` and answers the modules its chunks hold. */
export async function buildWeb(root, outDir) {
  const web = join(root, "apps", "web");
  const { build } = await import(pathToFileURL(createRequire(join(web, "package.json")).resolve("vite")).href);
  const modules = new Set();
  const collect = { name: "brain-modules", generateBundle(_options, bundle) { for (const chunk of Object.values(bundle)) for (const id of Object.keys(chunk.modules ?? {})) modules.add(id); } };
  // A build says it is production in this process's environment, which what runs here afterwards must not inherit.
  const mode = process.env.NODE_ENV;
  try { await build({ root: web, configFile: join(web, "vite.config.ts"), logLevel: "error", plugins: [collect], build: { outDir, emptyOutDir: true } }); } finally {
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
  }
  return [...modules];
}

/**
 * The KB of brotli a build sends: the frame every page downloads (the entry and what it preloads) and its stylesheet, then what each page
 * and each language add, as the script of `index.html` lists them. `read` answers a file of the build by its address.
 */
export function weighed(read) {
  const html = read("/index.html").toString("utf8");
  const listed = /const files = (\{.*\});/u.exec(html);
  if (!listed) throw new Error("index.html lists no files of its pages: the preload script of the build is gone");
  const files = JSON.parse(listed[1]);
  const size = (file) => read(`${file}.br`).length;
  const sum = (list) => rounded(list.reduce((total, file) => total + size(file), 0));
  const linked = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/gu)].map((found) => found[1]);
  return {
    entry: sum(linked.filter((file) => file.endsWith(".js"))),
    css: sum(linked.filter((file) => file.endsWith(".css"))),
    pages: Object.fromEntries(Object.entries(files.pages).map(([name, list]) => [name, sum(list)])),
    locales: Object.fromEntries(Object.entries(files.locales).map(([name, list]) => [name, sum(list)])),
    // What a part that comes on request adds to its page: its own files, which no page preloads.
    ...(files.lazy ? { lazy: Object.fromEntries(Object.entries(files.lazy).map(([name, list]) => [name, sum(list)])) } : {}),
  };
}

export const weighBuild = (dist) => weighed((file) => readFileSync(join(dist, file)));

/** Each figure of a measurement against its budget: one line each, those over marked. A figure with no budget, or a budget with no figure, is over. */
export function compared(measured, budget, unit = "KB", prefix = "") {
  const [figures, limits] = [new Map(Object.entries(measured)), new Map(Object.entries(budget))];
  return [...new Set([...limits.keys(), ...figures.keys()])].flatMap((name) => {
    const [figure, limit] = [figures.get(name), limits.get(name)];
    const label = `${prefix}${name}`;
    if (typeof figure === "object" && figure !== null) return compared(figure, limit ?? {}, unit, `${label} `);
    if (typeof figure !== "number" || typeof limit !== "number") return [{ ok: false, text: `${label}: ${figure ?? "not measured"} ${unit} with ${limit === undefined ? "no budget" : `a budget of ${limit}`}` }];
    return [{ ok: figure <= limit, text: `${label}: ${figure} of ${limit} ${unit}` }];
  });
}

/** Every path a glob of `@source` stands for: each `{a,b}` taken apart. */
function alternatives(glob) {
  const from = glob.indexOf("{");
  if (from < 0) return [glob];
  const to = glob.indexOf("}", from);
  return glob.slice(from + 1, to).split(",").flatMap((one) => alternatives(`${glob.slice(0, from)}${one}${glob.slice(to + 1)}`));
}
/** Whether a path is one the glob names: itself, or any file of its folder with the ending after `*`. */
const matches = (glob, path) => alternatives(glob).some((one) => {
  const star = one.indexOf("*");
  if (star < 0) return one === path;
  const [folder, ending] = [one.slice(0, star), one.slice(star + 1)];
  return path.startsWith(folder) && path.endsWith(ending) && !path.slice(folder.length).includes("/");
});

/** The design system's modules a build holds that no `@source` line of the stylesheet names, so that their classes would be missing. */
export function unsourced(modules, css) {
  const named = [...css.matchAll(/@source "\.\.\/node_modules\/@talelk\/(newui-[a-z-]+)\/src\/([^"]+)"/gu)].map(([, pack, glob]) => ({ pack, glob }));
  return [...new Set(modules.flatMap((id) => {
    const found = /node_modules\/@talelk\/(newui-(?:atoms|molecules|organisms|templates))\/src\/([^?]+\.tsx?)/u.exec(id);
    if (!found) return [];
    const [, pack, path] = found;
    // The merge of classes lists every class there is to know which win over which: it draws nothing.
    if (path.startsWith("lib/tw-merge")) return [];
    return named.some((one) => one.pack === pack && matches(one.glob, path)) ? [] : [`${pack}/${path}`];
  }))].sort();
}
