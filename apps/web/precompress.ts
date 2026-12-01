import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { Plugin } from "vite";

/** Leaves beside each file of the build its brotli at the highest quality, which the Governor sends as it is (docs/architecture.md section 10). */
export const precompress = (): Plugin => ({
  name: "brain-precompress",
  apply: "build",
  writeBundle(options, bundle) {
    for (const name of Object.keys(bundle)) {
      if (!/\.(?:js|css|html|svg|json)$/u.test(name)) continue;
      const file = join(options.dir as string, name);
      writeFileSync(`${file}.br`, brotliCompressSync(readFileSync(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
    }
  },
});
