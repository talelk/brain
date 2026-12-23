import { canonicalJsonBytes, effectOf, isReserved, isSkillName, isSlug, isToolName, PACK_MANIFEST, packContents, readPackManifest, splitPackRef, PlayFile, parseMemoryTranslationName, pathProblem, sha256Digest, type Digest, type JsonValue, type Language, type PackSummary } from "@brain/contracts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseToml } from "smol-toml";

/** The files of a folder: path (with `/`) to bytes. */
export type Files = Map<string, Uint8Array>;

/** What a path of a workspace folder (or of a pack) is. Undefined for a file Brain does not read. */
export type FileKind =
  | { readonly kind: "brain" }
  | { readonly kind: "agent"; readonly name: string; readonly file: "agent.toml" | "prompt.md" }
  | { readonly kind: "tool"; readonly name: string; readonly file: string }
  | { readonly kind: "play"; readonly name: string }
  | { readonly kind: "skill"; readonly name: string; readonly file: string }
  /** `lang` is set for `memory/<name>.<lang>.md`, the entry's translation, which people read and agents do not. */
  | { readonly kind: "memory"; readonly name: string; readonly lang?: Language }
  | { readonly kind: "document" };
/** Brain reads `brain.toml` and what is in `agents/`, `tools/`, `plays/`, `skills/` and `memory/` as the model names them; every other path is a document. */
export function classifyPath(path: string): FileKind | undefined {
  if (pathProblem(path) !== undefined) return undefined;
  const [top, second, ...rest] = path.split("/");
  if (second === undefined) return path === "brain.toml" ? { kind: "brain" } : { kind: "document" };
  if (top === "agents" && isSlug(second) && rest.length === 1 && (rest[0] === "agent.toml" || rest[0] === "prompt.md")) return { kind: "agent", name: second, file: rest[0] };
  if (top === "tools" && isToolName(second) && rest.length > 0) return { kind: "tool", name: second, file: rest.join("/") };
  if (top === "skills" && isSkillName(second) && rest.length > 0) return { kind: "skill", name: second, file: rest.join("/") };
  if (top === "plays" && rest.length === 0 && second.endsWith(".toml") && isSlug(second.slice(0, -5))) return { kind: "play", name: second.slice(0, -5) };
  if (top === "memory" && rest.length === 0 && second.endsWith(".md") && isSlug(second.slice(0, -3))) return isReserved(second.slice(0, -3)) ? { kind: "document" } : { kind: "memory", name: second.slice(0, -3) };
  const translated = top === "memory" && rest.length === 0 ? parseMemoryTranslationName(second) : undefined;
  if (translated) return { kind: "memory", ...translated };
  return top === "agents" || top === "tools" || top === "plays" || top === "skills" || top === "memory" ? undefined : { kind: "document" };
}

/** Where released packs live: `<data>/released/<name>@<n>/`, written once and never changed. */
export const releasedDirOf = (dataDir: string): string => join(dataDir, "released");
/** The packs that have a release. */
export const releasedNames = (releasedDir: string): string[] => (existsSync(releasedDir) ? [...new Set(readdirSync(releasedDir).map((entry) => entry.split("@")[0] as string).filter(isSlug))] : []);
/** The releases of a pack, oldest first. */
export function releasedVersions(releasedDir: string, name: string): number[] {
  if (!existsSync(releasedDir)) return [];
  return readdirSync(releasedDir).flatMap((entry) => (entry.startsWith(`${name}@`) && /^[1-9][0-9]*$/u.test(entry.slice(name.length + 1)) ? [Number(entry.slice(name.length + 1))] : [])).sort((a, b) => a - b);
}

/** Beside the files of a release: the digest they had when they were released. It is no file of the pack. */
export const RELEASE_DIGEST = "release.digest";

/** A pack's content as one digest: over its files' paths and digests, in the order of the paths. */
export function packDigest(files: ReadonlyMap<string, Uint8Array>): Digest {
  const held = [...files].filter(([path]) => path !== RELEASE_DIGEST).map(([path, bytes]) => [path, sha256Digest(bytes)]).sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1));
  return sha256Digest(canonicalJsonBytes(held as unknown as JsonValue));
}

function filesUnder(root: string): Files {
  const files: Files = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(root, path), new Uint8Array(readFileSync(path)));
  }
  return files;
}

const releaseRoot = (releasedDir: string, name: string, pin: number): string => join(releasedDir, `${name}@${pin}`);

/** A release as it lies on disk: its files, or that it is not there, or that its bytes are not those it was released with. */
export function readRelease(releasedDir: string, name: string, pin: number): { readonly files: Files } | { readonly problem: "absent" | "damaged" } {
  const root = releaseRoot(releasedDir, name, pin);
  if (!isSlug(name) || !existsSync(root)) return { problem: "absent" };
  const files = filesUnder(root);
  const said = files.get(RELEASE_DIGEST);
  files.delete(RELEASE_DIGEST);
  return said && files.has(PACK_MANIFEST) && new TextDecoder().decode(said).trim() === packDigest(files) ? { files } : { problem: "damaged" };
}

/**
 * Every file under `<packs>/<name>` (the shipped pack), or under `<released>/<name>@<pin>` for a release, by its path in the pack
 * (`packContents` says where a workspace holds it); undefined when there is no such pack, or the release is not as it was released.
 */
export function readPack(packsDir: string, name: string, pin = 0, releasedDir?: string): Files | undefined {
  if (pin > 0) {
    const release = readRelease(releasedDir ?? join(packsDir, "..", "released"), name, pin);
    return "files" in release ? release.files : undefined;
  }
  const root = join(packsDir, name);
  return isSlug(name) && existsSync(join(root, PACK_MANIFEST)) ? filesUnder(root) : undefined;
}

const toml = (bytes: Uint8Array | undefined): Record<string, unknown> => {
  try { return bytes ? parseToml(new TextDecoder().decode(bytes)) : {}; } catch { return {}; }
};
const words = (value: unknown): string => (typeof value === "string" ? value : "");

/** What a pack holds, for choosing it; undefined when its `plugin.json` is not valid. A file of it that does not parse is listed with what could be read. */
export function summaryOf(name: string, files: Files, shipped: boolean): PackSummary | undefined {
  const manifest = files.get(PACK_MANIFEST);
  const { pack } = readPackManifest(manifest ? new TextDecoder().decode(manifest) : "");
  if (!pack) return undefined;
  const summary = { name, shipped, description: pack.description, translations: pack.translations, requires: pack.requires.map((ref) => splitPackRef(ref).name), agents: [] as PackSummary["agents"][number][], tools: [] as PackSummary["tools"][number][], plays: [] as PackSummary["plays"][number][] };
  const held = packContents(files).files;
  for (const path of [...held.keys()].sort()) {
    const kind = classifyPath(path);
    const read = toml(held.get(path));
    if (kind?.kind === "agent" && kind.file === "agent.toml") summary.agents.push({ name: kind.name, description: words(read["description"]) });
    else if (kind?.kind === "tool" && kind.file === "tool.toml") summary.tools.push({ name: kind.name, description: words(read["description"]), effect: effectOf(kind.name, read["effect"] === "write" || read["effect"] === "privileged" ? read["effect"] : "read") });
    else if (kind?.kind === "play") summary.plays.push({ name: kind.name, title: words(read["title"]), description: words(read["description"]), translations: PlayFile.shape.translations.safeParse(read["translations"]).data });
  }
  return summary;
}

/** The packs shipped with Brain. */
export function listPacks(packsDir: string): PackSummary[] {
  if (!existsSync(packsDir)) return [];
  return readdirSync(packsDir).sort().flatMap((name) => { const files = readPack(packsDir, name); const summary = files ? summaryOf(name, files, true) : undefined; return summary ? [summary] : []; });
}

/** `packs/<name>/<path>` for every file of every shipped pack: what the platform workspace starts with. */
export function seedPacks(packsDir: string): Map<string, Uint8Array> {
  const seed = new Map<string, Uint8Array>();
  for (const pack of listPacks(packsDir)) for (const [path, bytes] of readPack(packsDir, pack.name) ?? []) seed.set(`packs/${pack.name}/${path}`, bytes);
  return seed;
}
