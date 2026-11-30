import type { QueryType } from "./api";

/**
 * The queries whose answer, when they name a workspace, is read from that workspace's rows and from what belongs to no workspace: a change
 * in another workspace leaves it as it is. The Governor names such an answer by those alone, and the web app reads it again only on a change
 * of its workspace. Every other query can show something of another workspace (an inherited model, a runner's slots, a place in the queue).
 */
export const ONE_WORKSPACE: ReadonlySet<QueryType> = new Set(["tasks.list", "inbox", "approvals.list", "approval.get", "memory.list", "members.list", "secrets.list", "tokens.list", "task.events"]);
