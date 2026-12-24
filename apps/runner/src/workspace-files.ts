import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EVALUATION_TYPE, fileSchemas, type AttachedDocument, type BlobRef, type JobOffer, type NamedBlob, type SnapshotManifest } from "@brain/contracts";
import { placedName } from "@brain/contracts/documents";
import { isDamaged } from "./governor-client";

/** What the folder of the workspace shows an agent: no file bigger than this, no more files than this, no more bytes than this in all. */
const MAX_FILE_BYTES = 128 * 1024;
const MAX_FILES = 300;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;

/** A path from the workspace, kept inside the folder it is written to: no empty part, no `..`. */
const safe = (path: string): string => path.split("/").filter((part) => part !== "" && part !== "." && part !== "..").join("/");

/**
 * Writes the workspace as the attempt's snapshot holds it, for an agent that can read files: `manifest.json` (every agent, tool, Play, limit and
 * project as parsed), the definition files as written, each agent's prompt, each tool's files, the memory entries, the documents and, under
 * `schemas/`, the published form of each definition file, under `dir`. It is a copy to read, never kept: nothing of it comes back, and no
 * secret is in it (the snapshot names secrets, it never holds their values). Returns how many files it wrote.
 */
export async function placeWorkspaceFiles(client: { blob(ref: Pick<BlobRef, "digest"> & Partial<BlobRef>): Promise<Uint8Array> }, snapshotDigest: string, dir: string): Promise<number> {
  const whole = JSON.parse(new TextDecoder().decode(await client.blob({ digest: snapshotDigest as BlobRef["digest"] }))) as SnapshotManifest;
  // An evaluation case holds the answer a replay is judged by: it is not among the files, nor in the manifest, an agent reads.
  const manifest: SnapshotManifest = { ...whole, memory: whole.memory.filter((entry) => entry.concept?.type !== EVALUATION_TYPE) };
  const raw = new TextEncoder().encode(JSON.stringify(manifest));
  const wanted: Array<{ path: string; digest: BlobRef["digest"]; bytes: number }> = [
    ...(manifest.definitions ?? []),
    ...Object.entries(manifest.agents).map(([name, agent]) => ({ path: `agents/${name}/prompt.md`, digest: agent.prompt.digest, bytes: agent.prompt.bytes })),
    ...Object.entries(manifest.tools).flatMap(([name, tool]) => tool.files.map((file) => ({ path: `tools/${name}/${file.path}`, digest: file.digest, bytes: file.bytes }))),
    ...manifest.memory.map((entry) => ({ path: `memory/${entry.name}.md`, digest: entry.digest, bytes: entry.bytes })),
    ...manifest.documents.map((document) => ({ path: document.path, digest: document.digest, bytes: document.bytes })),
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), raw);
  let written = 1;
  let total = raw.length;
  mkdirSync(join(dir, "schemas"), { recursive: true });
  for (const [name, schema] of Object.entries(fileSchemas())) {
    writeFileSync(join(dir, "schemas", name), schema);
    written += 1;
    total += Buffer.byteLength(schema);
  }
  for (const file of wanted) {
    const path = safe(file.path);
    if (path === "" || file.bytes > MAX_FILE_BYTES || written >= MAX_FILES || total + file.bytes > MAX_TOTAL_BYTES) continue;
    const bytes = await client.blob({ digest: file.digest });
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
    written += 1;
    total += bytes.length;
  }
  return written;
}

/** The errors of a name that another file already stands in the way of: a file `raw` beside `raw/a.txt`. */
const TAKEN = new Set(["EEXIST", "EISDIR", "ENOTDIR"]);

/**
 * Writes files an attempt kept under `dir`, each at its name; one whose name another stands in the way of goes beside it under a name of its
 * own. Returns where each was written, by its name, and those whose stored bytes are gone or damaged.
 */
export async function placeFiles(client: { blob(ref: BlobRef): Promise<Uint8Array> }, files: readonly NamedBlob[], dir: string): Promise<{ placed: ReadonlyMap<string, string>; missing: string[] }> {
  const placed = new Map<string, string>();
  const missing: string[] = [];
  const write = (name: string, bytes: Uint8Array): string => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), bytes, { flag: "wx" });
    return name;
  };
  for (const file of files) {
    const name = safe(file.name);
    if (name === "") continue;
    let bytes: Uint8Array;
    try { bytes = await client.blob(file); } catch (error) { if (!isDamaged(error)) throw error; missing.push(name); continue; }
    try { placed.set(file.name, write(name, bytes)); }
    catch (error) {
      if (!TAKEN.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      placed.set(file.name, write(`${placed.size + 1}-${name.replaceAll("/", "-")}`, bytes));
    }
  }
  return { placed, missing };
}

/** Beside the working copy: where the whole of a tool's answer is kept when the model is shown only its beginning. */
export const ANSWERS = ".workspace/context/answers";

/** Writes under `dir` the texts that hold whole what the offer cut, each at the name the task text gives it. */
export async function placeContext(client: { blob(ref: BlobRef): Promise<Uint8Array> }, referenced: NonNullable<JobOffer["context"]["referenced"]>, dir: string): Promise<void> {
  for (const file of referenced) {
    const target = join(dir, safe(file.name) || "text");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, await client.blob(file));
  }
}

/**
 * Writes the agent's skills under `dir`, one folder each, read-only; scripts keep the right to run. All of a skill is written, whatever its
 * size: a procedure with a part missing would be followed wrong.
 */
export async function placeSkills(client: { blob(ref: BlobRef): Promise<Uint8Array> }, skills: JobOffer["skills"], dir: string): Promise<void> {
  for (const skill of skills) {
    for (const file of skill.files) {
      const target = join(dir, safe(skill.name), safe(file.path));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, await client.blob(file), { mode: file.path.startsWith("scripts/") ? 0o555 : 0o444 });
    }
  }
}

/** A document placed for an agent to read: what it is, and the file it was written to under `documents/`. */
export interface PlacedDocument extends AttachedDocument { readonly file: string }

/**
 * Writes the documents people gave the goal under `dir`, read-only, each at its own name (the start of its digest comes first when two share one),
 * and never kept. `taken` holds the names already there. A document that cannot be fetched is left out and named in `failed`.
 */
export async function placeDocuments(client: { blob(ref: Pick<BlobRef, "digest"> & Partial<BlobRef>): Promise<Uint8Array> }, documents: ReadonlyArray<AttachedDocument>, dir: string, taken: Set<string>): Promise<{ placed: PlacedDocument[]; failed: string[] }> {
  const placed: PlacedDocument[] = [];
  const failed: string[] = [];
  mkdirSync(dir, { recursive: true });
  for (const document of documents) {
    const already = placed.find((one) => one.digest === document.digest);
    if (already) continue;
    const file = safe(placedName(document.name, document.digest, taken));
    try {
      writeFileSync(join(dir, file), await client.blob({ digest: document.digest }), { mode: 0o444 });
    } catch {
      failed.push(document.name);
      continue;
    }
    taken.add(file);
    placed.push({ ...document, file });
  }
  return { placed, failed };
}
