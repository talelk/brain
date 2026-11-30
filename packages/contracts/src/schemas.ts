import { z } from "zod";
import { AgentFile, BrainFile, PlayFile, ToolFile } from "./files";

/**
 * The JSON Schema of each definition file, as published in `docs/schemas/` and given to an agent that reads the workspace. Rules that tie one
 * field or file to another are the loader's alone.
 */
const FILES = { brain: BrainFile, agent: AgentFile, tool: ToolFile, play: PlayFile } as const;

export const schemaText = (title: string, schema: z.ZodType): string => `${JSON.stringify({ title, ...z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) }, null, 2)}\n`;

/** The schema files by name (`brain.schema.json`, ...). */
export const fileSchemas = (): Record<string, string> => Object.fromEntries(Object.entries(FILES).map(([name, schema]) => [`${name}.schema.json`, schemaText(`${name}.toml`, schema)]));
