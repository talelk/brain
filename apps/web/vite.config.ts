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
    // pages use it, and a group too small to be worth a request joins its nearest (docs/architecture.md section 10).
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // The frame of every page: one file.
            { name: "frame", tags: ["$initial"], priority: 2 },
            { name: "shared", minShareCount: 2, entriesAware: true, entriesAwareMergeThreshold: 20000, priority: 1 },
          ],
        },
      },
    },
  },
});
