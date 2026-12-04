import type { SnapshotManifest } from "@brain/contracts";
import { SET_UP_AGENT, SET_UP_INPUT, SET_UP_PLAY } from "@brain/contracts/setup";
import { command } from "../../data/api";

/** The first line of a request, cut to a title's length. */
export const lineOf = (text: string): string => { const line = text.split("\n")[0]?.trim() || text.trim(); return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line; };

/** Whether a workspace can be set up in plain words: it has the Play and the agent that do it. */
export const canSetUp = (snapshot: Pick<SnapshotManifest, "plays" | "agents">): boolean => snapshot.plays[SET_UP_PLAY]?.step.some((step) => step.agent === SET_UP_AGENT) === true && snapshot.agents[SET_UP_AGENT] !== undefined;

/** Starts a set-up with what an admin asked, in their words, and answers the goal's id. */
export async function startSetUp(workspaceId: string, request: string): Promise<string> {
  const { taskId } = await command("task.create", { workspaceId, play: SET_UP_PLAY, title: lineOf(request), goal: request, inputs: { [SET_UP_INPUT]: request } });
  return taskId;
}
