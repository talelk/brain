import { BrainError, PACK_MANIFEST, readPackManifest, splitPackRef, writePackManifest, type Digest, type PackManifest } from "@brain/contracts";
import type { Gov } from "../dispatch";
import { packDigest, RELEASE_DIGEST, releasedDirOf, releasedVersions, type Files } from "./files";

/**
 * A pack as the admin workspace holds it and as a release of it would (docs/model.md, "Packs are kept and delivered here"): what a test is
 * made on and what a release freezes are read the same way, so a release can ask whether exactly this was tested.
 */
export const lastRelease = (gov: Gov, name: string): number => releasedVersions(releasedDirOf(gov.dataDir), name).at(-1) ?? 0;

export interface ReleaseContent {
  readonly manifest: PackManifest;
  /** The pack's files, its manifest naming the release of each pack it requires. */
  readonly files: Files;
  readonly requires: readonly string[];
  /** The packs it requires that have no release: nothing is released over them. */
  readonly unreleased: readonly string[];
  /** The content without the version it will get: the same for a test and for the release made of what was tested. */
  readonly digest: Digest;
}

export function releaseContent(gov: Gov, name: string, working: Files): ReleaseContent {
  const path = `packs/${name}/${PACK_MANIFEST}`;
  const held = working.get(PACK_MANIFEST);
  if (!held) throw new BrainError("NOT_FOUND", `The platform workspace has no ${path}`);
  const text = new TextDecoder().decode(held);
  const { pack, problems } = readPackManifest(text);
  if (!pack) throw new BrainError("INVALID_INPUT", `${path} is not valid`, problems.map((message) => ({ path, message })));
  const required = pack.requires.map((ref) => { const needed = splitPackRef(ref).name; return { name: needed, latest: lastRelease(gov, needed) }; });
  const requires = required.map((one) => (one.latest > 0 ? `${one.name}@${one.latest}` : one.name));
  const files: Files = new Map(working);
  files.delete(RELEASE_DIGEST);
  const written = (version: number): Uint8Array => new TextEncoder().encode(writePackManifest(text, { version, requires }));
  const digest = packDigest(new Map([...files, [PACK_MANIFEST, written(0)]]));
  files.set(PACK_MANIFEST, written(pack.version));
  return { manifest: pack, files, requires, unreleased: required.filter((one) => one.latest === 0).map((one) => one.name), digest };
}

/** The refusal of a release, or of a test, over a required pack that has no release. */
export const releaseFirst = (name: string, unreleased: readonly string[], then: string): BrainError =>
  new BrainError("CONFLICT", `Release ${unreleased.join(" and ")} first: a release of ${name} names the release of each pack it requires, so ${then}`,
    unreleased.map((one) => ({ path: `requires.${one}`, message: `${one} has no release yet` })));
