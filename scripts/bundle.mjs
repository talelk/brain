#!/usr/bin/env node
// Bundles each of Brain's own processes into `apps/<part>/dist` (docs/architecture.md section 1): what `pnpm brain start`, the Governor's
// image and the demo host run. Tests and development run the TypeScript sources with tsx. `node scripts/bundle.mjs [part...]`; with no
// part named, all four.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * What each process is made of: its entries (output name to source) and the files its code reads beside itself (source to the place in
 * `dist` where the bundle looks: the path the source names, from the bundle). The Governor's second entry is the thread that does the reads that grow with history: its bundle takes the name the
 * Governor asks for (`reader/reader.ts`), where the sources have the file that loads tsx for the thread.
 */
export const PARTS = {
  governor: { entries: { main: "src/main.ts", boot: "src/reader/worker.ts" }, files: { "src/schema.sql": "schema.sql", "src/auth/auth.sql": "auth/auth.sql" } },
  store: { entries: { main: "src/main.ts" }, files: {} },
  launcher: { entries: { main: "src/main.ts" }, files: {} },
  runner: { entries: { main: "src/main.ts" }, files: { "src/tools/mcp-client.sh": "mcp-client.sh", "src/engines/mcp-relay.mjs": "mcp-relay.mjs" } },
};

/**
 * How each bundle is started, so that it holds little memory (docs/architecture.md section 11): a small young generation, which V8 would
 * otherwise grow to many megabytes, V8 choosing size over speed where it chooses, one thread of its own for its collector, no baseline
 * compiler (its code was 6 to 10 MB of the Governor, and the reads take as long without it), one memory pool of the C library for every
 * thread (a second pool kept 3 to 5 MB of free blocks that the first reuses), and a fixed size from which the library takes memory from the
 * system for each block and hands it back when it is freed, where it would otherwise raise that size for as long as the process runs and
 * keep every block of a burst of answers in its pools (measured over 20 minutes of reads: 10 to 15 MB less, and flat). `scripts/brain.ts`, the Governor's
 * image and the demo's services start the processes so, except that the image's Governor uses jemalloc in place of the C library's
 * allocator, whose settings these are (docs/architecture.md section 11); a test holds them to it.
 */
export const NODE_FLAGS = ["--max-semi-space-size=1", "--optimize-for-size", "--v8-pool-size=1", "--no-sparkplug"];
export const RUN_ENV = { MALLOC_ARENA_MAX: "1", MALLOC_MMAP_THRESHOLD_: "131072", MALLOC_TRIM_THRESHOLD_: "131072", MALLOC_TOP_PAD_: "0" };

/** Where a part's bundle starts, from the repository root. */
export const bundleOf = (part) => `apps/${part}/dist/main.mjs`;

/**
 * Kept as installed packages: the native database driver, and the engines' libraries, which start programs from their own folders and are
 * loaded only by a runner that offers their engine.
 */
const EXTERNAL = ["better-sqlite3", "@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "@earendil-works/pi-coding-agent"];

/** zod brings the messages of some forty languages with it; Brain's are English, so the others are left out. */
const englishOnly = {
  name: "zod-english",
  setup(made) {
    made.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) => (args.importer.includes("/zod/") ? { path: "en", namespace: "zod-english", pluginData: args.resolveDir } : undefined));
    made.onLoad({ filter: /.*/, namespace: "zod-english" }, (args) => ({ contents: 'export { default as en } from "../locales/en.js";', resolveDir: args.pluginData }));
  },
};

/** Libraries written for CommonJS ask `require` for Node's own modules: an ES module has none unless it is made. */
const REQUIRE = 'import { createRequire as brainCreateRequire } from "node:module";\nconst require = brainCreateRequire(import.meta.url);';

/** Bundles the parts named into `<out>/apps/<part>/dist`; `out` is the repository itself unless a test names another folder. */
export async function bundle(parts = Object.keys(PARTS), out = ROOT) {
  for (const part of parts) {
    const spec = Object.entries(PARTS).find(([name]) => name === part)?.[1];
    if (!spec) throw new Error(`there is no part "${part}"; the parts are ${Object.keys(PARTS).join(", ")}`);
    const from = join(ROOT, "apps", part);
    const to = join(out, "apps", part, "dist");
    // Written over what is there: a part that runs reads a file beside its bundle at any time, so none is removed first.
    mkdirSync(to, { recursive: true });
    await build({
      absWorkingDir: from,
      entryPoints: Object.fromEntries(Object.entries(spec.entries).map(([name, source]) => [name, join(from, source)])),
      outdir: to,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      splitting: false,
      platform: "node",
      format: "esm",
      target: "node24",
      external: EXTERNAL,
      banner: { js: REQUIRE },
      legalComments: "none",
      // Text with one character past Latin-1 is kept by V8 at two bytes a character, all of it; escaped, the source stays one.
      charset: "ascii",
      // Smaller to load and to keep in memory; names stay, so that a stack trace reads.
      minifyWhitespace: true,
      minifySyntax: true,
      plugins: [englishOnly],
      logLevel: "error",
    });
    // What `charset` leaves in a library's regular expression is escaped here, so that no character past Latin-1 is left in the file.
    for (const name of Object.keys(spec.entries)) {
      const file = join(to, `${name}.mjs`);
      const text = readFileSync(file, "utf8");
      const plain = text.replace(/[^\u0000-\u00ff]/gu, (one) => (one.codePointAt(0) > 0xffff ? `\\u{${one.codePointAt(0).toString(16)}}` : `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`));
      if (plain !== text) writeFileSync(file, plain);
    }
    for (const [source, place] of Object.entries(spec.files)) {
      mkdirSync(dirname(join(to, place)), { recursive: true });
      copyFileSync(join(from, source), join(to, place));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const named = process.argv.slice(2);
  const began = performance.now();
  await bundle(named.length > 0 ? named : undefined);
  console.log(`bundled ${(named.length > 0 ? named : Object.keys(PARTS)).join(", ")} in ${((performance.now() - began) / 1000).toFixed(1)} s`);
}
