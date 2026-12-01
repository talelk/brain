/** The types of bundle.mjs, which is plain JavaScript so that the Governor's image and a deployed host run it with Node alone. */
export interface Part { readonly entries: Readonly<Record<string, string>>; readonly files: Readonly<Record<string, string>> }
export declare const PARTS: Readonly<Record<"governor" | "store" | "launcher" | "runner", Part>>;
export declare const NODE_FLAGS: readonly string[];
export declare const RUN_ENV: Readonly<Record<string, string>>;
export declare function bundleOf(part: keyof typeof PARTS): string;
export declare function bundle(parts?: ReadonlyArray<keyof typeof PARTS | string>, out?: string): Promise<void>;
