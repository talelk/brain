/** The types of plans.mjs, which `scripts/resources.mjs` and its tests read as plain JavaScript. */
export declare function hasPlan(sql: string): boolean;
export declare function binding(sql: string): unknown[];
export declare function aliases(sql: string): Map<string, Set<string>>;
export declare function scansOf(sql: string, plan: readonly string[], watched: readonly string[], partial: ReadonlySet<string>): Array<{ table: string; step: string }>;
export declare function allowedBy<T extends { readonly table: string; readonly statement: string }>(allowed: readonly T[], sql: string, table: string): T | undefined;
