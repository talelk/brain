/** The types of web.mjs, which `scripts/resources.mjs` and its tests read as plain JavaScript. */
export interface Weights { readonly entry: number; readonly css: number; readonly pages: Readonly<Record<string, number>>; readonly locales: Readonly<Record<string, number>>; readonly lazy?: Readonly<Record<string, number>> }
export declare function buildWeb(root: string, outDir: string): Promise<string[]>;
export declare function weighed(read: (file: string) => Buffer): Weights;
export declare function weighBuild(dist: string): Weights;
export declare function compared(measured: object, budget: object, unit?: string, prefix?: string): Array<{ ok: boolean; text: string }>;
export declare function unsourced(modules: readonly string[], css: string): string[];
