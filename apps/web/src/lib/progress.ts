import type { ChainLink } from "@brain/contracts";

/** What the links of a goal's chain add up to, for the words beside them (ChainProgress). */
export interface Progress {
  readonly total: number;
  /** Steps that ended well, checked or not. */
  readonly done: number;
  /** Of those, the ones a check passed. */
  readonly verified: number;
}

export const progressOf = (links: readonly ChainLink[]): Progress => ({
  total: links.length,
  done: links.filter((link) => link === "done" || link === "verified").length,
  verified: links.filter((link) => link === "verified").length,
});

/** A goal is shown as verified when every step of it passed a check, and no person had to waive what its own check did not find. */
export const allVerified = (goal: { readonly links?: readonly ChainLink[] | undefined; readonly waived?: true | undefined }): boolean =>
  goal.waived !== true && goal.links !== undefined && goal.links.length > 0 && goal.links.every((link) => link === "verified");

/** More steps than this are drawn as thin segments of one bar. */
export const DENSE_FROM = 11;
