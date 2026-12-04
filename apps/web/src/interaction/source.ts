import { ASK_INPUT, ASK_PLAY } from "@brain/contracts/setup";
import { command, query } from "../data/api";
import { subscribe } from "../data/live";
import type { AskRecord, Source } from "./thread";

/** The thread's reads and its one write, through the same queries and command every page of the app uses. */
export const ABOUT_INPUT = "about";

/** The first line of a question, as the title of the goal it starts (a title is one line of at most 200 characters). */
const oneLine = (words: string): string => {
  const line = words.split("\n").find((one) => one.trim() !== "")?.trim().replace(/\s+/gu, " ") ?? words.trim();
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
};

export function webSource(workspaceId: () => string, goal: string): Source {
  return {
    async asks(limit) {
      // One more than is asked for says whether older ones exist.
      const { tasks } = await query("tasks.list", { workspaceId: workspaceId(), about: goal, order: "newest", limit: limit + 1 });
      return { ids: tasks.slice(0, limit).map((task) => task.id).reverse(), more: tasks.length > limit };
    },
    async ask(id): Promise<AskRecord> {
      const task = await query("task.get", { workspaceId: workspaceId(), taskId: id, view: "summary" });
      const failure = task.attempts.findLast((attempt) => attempt.failure)?.failure;
      return {
        id, state: task.state, by: task.createdBy, byName: task.createdByName, at: task.createdAt, question: task.goal, result: task.result, microUsd: task.microUsd, documents: task.documents.map((one) => ({ name: one.name, present: one.present })),
        ...(failure ? { failure: failure.detail || failure.reason } : {}),
        attempts: task.attempts.map((attempt) => ({ id: attempt.id, taskId: attempt.taskId, kind: attempt.kind, state: attempt.state })),
      };
    },
    events: (attempt, after) => query("task.events", { workspaceId: workspaceId(), taskId: attempt.taskId, attemptId: attempt.id, after, limit: 200 }),
    async start(question, documents) {
      const { taskId } = await command("task.create", { workspaceId: workspaceId(), play: ASK_PLAY, goal: question, title: oneLine(question), inputs: { [ASK_INPUT]: question, [ABOUT_INPUT]: goal }, ...(documents ? { documents: [...documents] } : {}) });
      return taskId;
    },
    changes: (listener) => subscribe({ read: listener, of: workspaceId }),
    hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  };
}
