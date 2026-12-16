import { SET_UP_AGENT, SET_UP_PLAY, type SnapshotManifest } from "@brain/contracts";

/**
 * Who may start an agent (docs/model.md, "An agent"). A starter is an agent's name, `play:<name>`, `person`, or one of Brain's own (`heal`,
 * `learn`, `revert`). An agent that lists `started_by` takes work from those and from no other.
 */
export const PLANNER_STARTER = "planner";
export const PERSON_STARTER = "person";
/** The starters that are no agent or Play: a person, and Brain's own. */
export const STARTERS: readonly string[] = [PERSON_STARTER, "heal", "learn", "revert"];
export const playStarter = (play: string): string => `play:${play}`;
/** The starter an agent's `task.create` carries: its name, and for the set-up agent the Play `set-up`. */
export const starterOfAgent = (agent: string): string => (agent === SET_UP_AGENT ? playStarter(SET_UP_PLAY) : agent);

type Agents = SnapshotManifest["agents"];

/** Why an agent refuses work from this starter, in words; undefined when it takes it. */
export function startRefusal(agents: Agents, agent: string, starter: string): string | undefined {
  const allowed = agents[agent]?.started_by;
  if (allowed === undefined || allowed.includes(starter)) return undefined;
  return `${agent} takes work only from ${allowed.join(", ")}, not from ${starter}`;
}

/** Whether an agent takes work from this starter. */
export const mayStart = (agents: Agents, agent: string, starter: string): boolean => startRefusal(agents, agent, starter) === undefined;

/** The agents of a workspace that take work from a starter. */
export const startableBy = <T>(agents: Readonly<Record<string, T & { readonly started_by?: readonly string[] | undefined }>>, starter: string): Array<[string, T]> =>
  Object.entries(agents).filter(([, agent]) => agent.started_by === undefined || agent.started_by.includes(starter));
