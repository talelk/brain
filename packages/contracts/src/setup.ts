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
