import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

/** The benchmark's own run (`pnpm bench`): the repository's resolution and set-up, one scenario at a time, since they share the machine. */
export default defineConfig({
  resolve: base.resolve ?? {},
  test: { include: ["tests/bench/run.bench.ts"], setupFiles: ["tests/setup.ts"], maxWorkers: 1, fileParallelism: false },
});
