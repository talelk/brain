import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@brain/contracts/launcher": fileURLToPath(new URL("./packages/contracts/src/launcher.ts", import.meta.url)), "@brain/contracts/cron": fileURLToPath(new URL("./packages/contracts/src/cron.ts", import.meta.url)), "@brain/contracts/effects": fileURLToPath(new URL("./packages/contracts/src/effects.ts", import.meta.url)), "@brain/contracts/limits": fileURLToPath(new URL("./packages/contracts/src/limits.ts", import.meta.url)), "@brain/contracts/packs": fileURLToPath(new URL("./packages/contracts/src/packs.ts", import.meta.url)), "@brain/contracts/engines": fileURLToPath(new URL("./packages/contracts/src/engines.ts", import.meta.url)), "@brain/contracts/slug": fileURLToPath(new URL("./packages/contracts/src/slug.ts", import.meta.url)), "@brain/contracts/validate": fileURLToPath(new URL("./packages/contracts/src/validate.ts", import.meta.url)), "@brain/contracts/setup": fileURLToPath(new URL("./packages/contracts/src/setup.ts", import.meta.url)), "@brain/contracts/strategy": fileURLToPath(new URL("./packages/contracts/src/strategy.ts", import.meta.url)), "@brain/contracts/data": fileURLToPath(new URL("./packages/contracts/src/data.ts", import.meta.url)), "@brain/contracts/words": fileURLToPath(new URL("./packages/contracts/src/words.ts", import.meta.url)), "@brain/contracts/live": fileURLToPath(new URL("./packages/contracts/src/live.ts", import.meta.url)), "@brain/contracts/resources": fileURLToPath(new URL("./packages/contracts/src/resources.ts", import.meta.url)), "@brain/contracts/startup": fileURLToPath(new URL("./packages/contracts/src/startup.ts", import.meta.url)), "@brain/contracts/private": fileURLToPath(new URL("./packages/contracts/src/private.ts", import.meta.url)), "@brain/contracts/documents": fileURLToPath(new URL("./packages/contracts/src/documents.ts", import.meta.url)), "@brain/contracts/images": fileURLToPath(new URL("./packages/contracts/src/images.ts", import.meta.url)), "@brain/contracts/came": fileURLToPath(new URL("./packages/contracts/src/came.ts", import.meta.url)), "@brain/contracts/question": fileURLToPath(new URL("./packages/contracts/src/question.ts", import.meta.url)), "@brain/contracts": fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/core/**/*.test.ts", "tests/runner/**/*.test.ts", "tests/e2e/**/*.test.ts"],
    setupFiles: ["tests/setup.ts", "tests/statements.ts"],
    // Each worker is a few hundred megabytes; more than four have exhausted the machine's memory.
    maxWorkers: 4,
    testTimeout: 60_000,
    // A suite's beforeAll makes workspaces and runs goals as a test does: under a loaded machine 10 s (the default) cut such hooks short.
    hookTimeout: 60_000,
  },
});
