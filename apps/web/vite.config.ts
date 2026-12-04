import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { precompress } from "./precompress.ts";
import { preloadFirst } from "./preload-plugin.ts";

// `pnpm dev` expects a Governor on its default port; BRAIN_GOVERNOR_URL points the proxy elsewhere.
const governor = process.env["BRAIN_GOVERNOR_URL"] ?? "http://127.0.0.1:3100";

export default defineConfig({
  plugins: [solid(), tailwindcss(), preloadFirst(), precompress()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/v1": { target: governor, changeOrigin: false },
      "/api/auth": { target: governor, changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Few files: over HTTP/1.1 each costs a turn of one of six connections. What several pages share travels together, grouped by which
    // pages use it, and a group under 12 KB (too small to be worth a request) joins its nearest (docs/architecture.md section 10). The forms of a decision are a chunk of
    // their own (components/DecisionBody.tsx); with them in the pages' files the grouping carried 36 KB of them to Work, Users and Insights (measured 2026-12-04).
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // The frame of every page: one file.
            { name: "frame", tags: ["$initial"], priority: 2 },
            { name: "shared", minShareCount: 2, entriesAware: true, entriesAwareMergeThreshold: 12000, priority: 1 },
          ],
        },
      },
    },
  },
});
