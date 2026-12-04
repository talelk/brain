/**
 * The library's own components (docs/architecture.md, "The interaction layer"): the chat's layout, message, part, tool and interrupt widgets,
 * which ship as Solid source. Apart from `library.ts` so that what only reads and projects (and the unit tests of it) never loads them.
 */
export { createChatUI } from "@tanstack/ai-solid/ui";
