/**
 * Setting a workspace up in plain words (docs/model.md, "Setting up in plain words"): the base pack's Play and agent that may propose a change
 * of the workspace's files for an admin, and how often that proposal is revised. Browser-safe.
 */
export const SET_UP_PLAY = "set-up";
export const SET_UP_AGENT = "workspace-builder";
/** The input of the Play: what the person wants, in their words. */
export const SET_UP_INPUT = "request";
/** How often an admin may ask for changes to one set-up's proposal before it is made no other. */
export const SET_UP_REVISIONS = 3;

/**
 * Asking about work (docs/model.md, "Asking about work"): the base pack's Play whose goal answers a question about the workspace's own goals,
 * and its one input. Kept here with the other Plays the composer starts.
 */
export const ASK_PLAY = "ask";
export const ASK_INPUT = "question";
