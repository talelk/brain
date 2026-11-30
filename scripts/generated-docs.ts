import { environmentDoc } from "../packages/contracts/src/env";
import { fileSchemas, schemaText } from "../packages/contracts/src/schemas";
import { PACK_NAMESPACE } from "../packages/contracts/src/packs";
import { PackExtension } from "../packages/contracts/src/plugin";
import { openApi } from "./openapi";

/** The files written from the code, by path from the repository's root. */
export const generatedDocs = (): Record<string, string> => ({
  "docs/environment.md": environmentDoc(),
  "docs/openapi.json": openApi(),
  ...Object.fromEntries(Object.entries(fileSchemas()).map(([name, text]) => [`docs/schemas/${name}`, text])),
  // The rest of `plugin.json` is the Agent Plugins format, which publishes its own schema.
  "docs/schemas/pack.schema.json": schemaText(`plugin.json extensions.${PACK_NAMESPACE}`, PackExtension),
});
