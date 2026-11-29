import { BrainError, isDigest, mediaTypeOf, PAGE_SANDBOX, previewOf, sha256Digest, shownInline, type Digest } from "@brain/contracts";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accessOf } from "../access";
import type { Db } from "../db";
import type { Gov } from "../dispatch";

/**
 * Content-addressed bytes under `<data>/cas`. A digest names exactly one file, written once and never rewritten; every read re-checks
 * the digest, so a changed or truncated file reads as missing rather than as content.
 */
export function casPath(dataDir: string, digest: Digest): string {
  if (!isDigest(digest)) throw new BrainError("INVALID_INPUT", "Not a digest");
  const hex = digest.slice("sha256:".length);
  return join(dataDir, "cas", hex.slice(0, 2), hex);
}

/**
 * Stores bytes under their digest; storing the same bytes again changes nothing. `forGood` is for what a snapshot holds, which no link
 * names: its row is dated 0 and `forgetUnnamed` never takes it, whatever else shares the bytes.
 */
export function putArtifact(gov: Gov, bytes: Uint8Array, forGood = false): Digest {
  const digest = sha256Digest(bytes);
  const path = casPath(gov.dataDir, digest);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const partial = `${path}.${process.pid}.part`;
    writeFileSync(partial, bytes, { mode: 0o600 });
    renameSync(partial, path);
  }
  gov.db.prepare(`INSERT INTO artifacts(digest, bytes, created_at_ms) VALUES (?,?,?) ON CONFLICT(digest) DO ${forGood ? "UPDATE SET created_at_ms=0" : "NOTHING"}`).run(digest, bytes.length, forGood ? 0 : gov.clock.nowMs());
  return digest;
}

/** Inside a transaction: forgets the rows of those digests that nothing names any more. `removeFiles` takes their files once it is committed. */
export function forgetUnnamed(db: Db, digests: readonly Digest[]): { readonly digests: Digest[]; readonly bytes: number } {
  const gone: Digest[] = [];
  let bytes = 0;
  for (const digest of new Set(digests)) {
    const row = db.prepare(`SELECT bytes FROM artifacts WHERE digest=? AND created_at_ms > 0 AND NOT EXISTS (SELECT 1 FROM artifact_links WHERE artifact_links.digest = artifacts.digest)
      AND NOT EXISTS (SELECT 1 FROM attempts WHERE working_copy = artifacts.digest)`).get(digest) as { bytes: number } | undefined;
    if (!row) continue;
    db.prepare("DELETE FROM artifacts WHERE digest=?").run(digest);
    gone.push(digest);
    bytes += row.bytes;
  }
  return { digests: gone, bytes };
}
/** Deletes the files of forgotten digests, but for those stored again meanwhile, or whose forgetting was rolled back. */
export function removeFiles(gov: Gov, digests: readonly Digest[]): void {
  for (const digest of digests) if (!gov.db.prepare("SELECT 1 FROM artifacts WHERE digest=?").get(digest)) rmSync(casPath(gov.dataDir, digest), { force: true });
}
/** Inside a transaction: removes these links and the bytes only they named. The files go after the transaction, which is over by the next turn of the process. */
export function dropLinks(gov: Gov, links: ReadonlyArray<{ readonly id: number; readonly digest: Digest }>): void {
  if (links.length === 0) return;
  for (const link of links) gov.db.prepare("DELETE FROM artifact_links WHERE id=?").run(link.id);
  const { digests } = forgetUnnamed(gov.db, links.map((link) => link.digest));
  if (digests.length > 0) setImmediate(() => { if (gov.db.open) removeFiles(gov, digests); });
}

/** The stored bytes of a digest; NOT_FOUND when they are absent or no longer match it. */
export function readArtifact(gov: Gov, digest: Digest): Uint8Array {
  const path = casPath(gov.dataDir, digest);
  if (!existsSync(path)) throw new BrainError("NOT_FOUND", `Stored content ${digest} is missing`);
  const bytes = new Uint8Array(readFileSync(path));
  if (sha256Digest(bytes) !== digest) throw new BrainError("NOT_FOUND", `Stored content ${digest} no longer matches its digest`);
  return bytes;
}

export interface ArtifactLinkInput {
  readonly digest: Digest;
  readonly workspaceId: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly name: string;
  /** `patch`, `output`, `log`, or `session` (a save point's, never served). */
  readonly kind: string;
  readonly mediaType: string;
}
/** Records what stored bytes belong to; this is also what lets a member of the workspace download them. */
export function linkArtifact(tx: Db, link: ArtifactLinkInput, atMs: number): void {
  tx.prepare("INSERT INTO artifact_links(digest, workspace_id, task_id, attempt_id, name, kind, media_type, created_at_ms) VALUES (?,?,?,?,?,?,?,?)")
    .run(link.digest, link.workspaceId, link.taskId ?? null, link.attemptId ?? null, link.name, link.kind, link.mediaType, atMs);
}

/** The link under which this person may read the bytes: one in a workspace they can see. */
export function readableLink(gov: Gov, digest: Digest, userId: string): { name: string; mediaType: string } | undefined {
  // A save point's session is never served to a person, whoever they are.
  const links = gov.db.prepare("SELECT l.workspace_id AS workspaceId, l.name, l.media_type AS mediaType FROM artifact_links l WHERE l.digest=? AND l.kind != 'session' ORDER BY l.id").all(digest) as Array<{ workspaceId: string; name: string; mediaType: string }>;
  return links.find((link) => accessOf(gov, userId, link.workspaceId));
}

/**
 * Stored bytes come from agents, so they are a download and never a page of Brain. Only with `view`, and only a page (which runs sandboxed, with no
 * origin of its own), an image, a PDF or a video is sent to be shown, with the type its name gives; the stored type is never trusted.
 */
export function fileResponse(bytes: Uint8Array, name: string, view: boolean): Response {
  const inline = view && shownInline(name);
  const kind = previewOf(name);
  const type = mediaTypeOf(name);
  const headers: Record<string, string> = {
    "content-type": inline || type !== "text/html" ? type : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name.split("/").at(-1) ?? "file")}`,
    "x-content-type-options": "nosniff", "cache-control": "private, no-store",
  };
  // A PDF runs nothing of its own, and browsers do not open one under a sandbox.
  if (!(inline && kind === "pdf")) headers["content-security-policy"] = inline && kind === "html" ? PAGE_SANDBOX : "sandbox";
  return new Response(Buffer.from(bytes), { headers });
}
