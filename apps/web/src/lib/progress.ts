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

/** A goal is shown as verified when every step of it passed a check. */
export const allVerified = (links: readonly ChainLink[] | undefined): boolean => links !== undefined && links.length > 0 && links.every((link) => link === "verified");

/** More steps than this are drawn as thin segments of one bar. */
export const DENSE_FROM = 11;
