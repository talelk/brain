import type { QueryRequest } from "@brain/contracts";

/** How many questions of a goal's conversation are read at first, the newest, and how many more each time earlier ones are asked for. */
export const QUESTIONS = 30;
/** The newest questions put to a goal, as every part of its page asks for them; one more than is shown says whether older ones exist. */
export const questionsOf = (workspaceId: string, about: string, limit = QUESTIONS + 1): QueryRequest<"tasks.list"> => ({ workspaceId, about, order: "newest", limit });
