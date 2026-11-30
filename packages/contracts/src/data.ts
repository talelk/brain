/**
 * How sensitive what a workspace holds is, and what a model may be sent (docs/model.md, "What a model may receive"). This file runs in a
 * browser: it takes nothing but types.
 */
export const DATA_LEVELS = ["public", "internal", "confidential", "restricted"] as const;
export type DataLevel = (typeof DATA_LEVELS)[number];
/** What a workspace holds, and what a model may receive, when its files say nothing. */
export const DEFAULT_DATA: DataLevel = "internal";

const rank = (level: DataLevel): number => DATA_LEVELS.indexOf(level);
/** Whether a model that may receive up to `clearance` may be sent content of `level`. */
export const mayReceive = (clearance: DataLevel, level: DataLevel): boolean => rank(clearance) >= rank(level);
/** The highest of some levels; `public` for none. */
export const highestData = (...levels: ReadonlyArray<DataLevel | undefined>): DataLevel => levels.reduce<DataLevel>((high, level) => (level !== undefined && rank(level) > rank(high) ? level : high), "public");
/** The lowest of some levels; `restricted` for none. */
export const lowestData = (...levels: readonly DataLevel[]): DataLevel => levels.reduce<DataLevel>((low, level) => (rank(level) < rank(low) ? level : low), "restricted");

/** What a workspace's files hold: the highest of the workspace's own level and those its projects name. */
export const dataOf = (manifest: { readonly data?: DataLevel | undefined; readonly projects: ReadonlyArray<{ readonly data?: DataLevel | undefined }> }): DataLevel =>
  highestData(manifest.data ?? DEFAULT_DATA, ...manifest.projects.map((project) => project.data));
