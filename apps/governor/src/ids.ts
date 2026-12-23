import { randomBytes } from "node:crypto";

/** A new id: what it names, then 72 random bits. */
export const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString("base64url").replace(/[-_]/gu, "x")}`;
/** The UTC day a moment falls on, `YYYY-MM-DD`: the day spend and standing approvals are counted by. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
