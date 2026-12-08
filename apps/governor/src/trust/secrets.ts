import { BrainError, type SecretName } from "@brain/contracts";
import { StartRefusal } from "@brain/contracts/startup";
import { createCipheriv, createDecipheriv, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db";
import type { Gov } from "../dispatch";
import { cursorOf, keyOf, likeOf } from "../page";

/**
 * A workspace's secrets, encrypted with AES-256-GCM under a key kept in `<data>/instance.key`. A value is bound to its workspace and name,
 * so a row copied elsewhere does not decrypt. Values leave this file only through `readSecret`, for the Governor's own use; no query
 * returns one.
 */
export function instanceKeys(dataDir: string): Gov["keys"] {
  const path = join(dataDir, "instance.key");
  if (!existsSync(path)) {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, randomBytes(64));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size !== 64) throw new StartRefusal(`${path} must be a 64-byte file only its owner can read`, `where only its permissions changed, run "chmod 600 ${path}"; otherwise put the key back from a backup ("pnpm brain restore <file>"), as the stored secrets cannot be read without it.`);
  const bytes = readFileSync(path);
  return { secrets: bytes.subarray(0, 32), digests: bytes.subarray(32) };
}

/**
 * The key that signs the tokens of the git store (`<data>/store.key`, owner-only) and its public half (`<data>/store.pub`, which the store reads).
 * Made on first start; the public file is rewritten when it is missing.
 */
export function storeKey(dataDir: string): string {
  const path = join(dataDir, "store.key");
  if (!existsSync(path)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, privateKey.export({ type: "pkcs8", format: "pem" }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  const stat = lstatSync(path);
  const remake = `or delete it: the Governor makes a new one when it starts, and the git store reads its public half again.`;
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new StartRefusal(`${path} must be a file only its owner can read`, `run "chmod 600 ${path}", ${remake}`);
  const pem = readFileSync(path, "utf8");
  let publicKey: string | Buffer;
  try {
    publicKey = createPublicKey(pem).export({ type: "spki", format: "pem" });
  } catch (cause) {
    throw new StartRefusal(`${path} holds no private key`, `put it back from a backup, ${remake}`, { cause });
  }
  writeFileSync(join(dataDir, "store.pub"), publicKey, { mode: 0o644 });
  return pem;
}

const bound = (workspaceId: string, name: string): Buffer => Buffer.from(`${workspaceId}\n${name}`);

export function setSecret(gov: Gov, tx: Db, input: { workspaceId: string; name: string; value: string; by: string }): void {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", gov.keys.secrets, nonce).setAAD(bound(input.workspaceId, input.name));
  const sealed = Buffer.concat([cipher.update(input.value, "utf8"), cipher.final()]);
  tx.prepare(`INSERT INTO secrets(workspace_id, name, value, updated_by, updated_at_ms) VALUES (?,?,?,?,?)
    ON CONFLICT(workspace_id, name) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at_ms=excluded.updated_at_ms`)
    .run(input.workspaceId, input.name, Buffer.concat([nonce, cipher.getAuthTag(), sealed]), input.by, gov.clock.nowMs());
}

/** True when there was one to delete. */
export function deleteSecret(tx: Db, workspaceId: string, name: string): boolean {
  return tx.prepare("DELETE FROM secrets WHERE workspace_id=? AND name=?").run(workspaceId, name).changes > 0;
}

/** A page of the names in order after `cursor`, the one after it, and how many names `search` finds. */
export function listSecrets(db: Db, workspaceId: string, ask: { readonly search?: string | undefined; readonly names?: readonly string[] | undefined; readonly cursor?: string | undefined; readonly limit: number }): { secrets: SecretName[]; next: string | null; total: number } {
  const after = keyOf(ask.cursor, ["string"] as const);
  const find = { workspaceId, like: ask.search === undefined ? null : likeOf(ask.search), names: ask.names === undefined ? null : JSON.stringify(ask.names) };
  const where = "workspace_id=@workspaceId AND (@like IS NULL OR lower(name) LIKE @like ESCAPE '\\') AND (@names IS NULL OR name IN (SELECT value FROM json_each(@names)))";
  const rows = db.prepare(`SELECT name, updated_at_ms AS updatedAt FROM secrets WHERE ${where}${after ? " AND name > @after" : ""} ORDER BY name LIMIT @limit`).all({ ...find, ...(after ? { after: after[0] } : {}), limit: ask.limit + 1 }) as SecretName[];
  const secrets = rows.slice(0, ask.limit);
  const last = secrets.at(-1);
  return { secrets, next: rows.length > secrets.length && last ? cursorOf(last.name) : null, total: (db.prepare(`SELECT COUNT(*) AS n FROM secrets WHERE ${where}`).get(find) as { n: number }).n };
}

export const hasSecret = (gov: Gov, workspaceId: string, name: string): boolean => gov.db.prepare("SELECT 1 FROM secrets WHERE workspace_id=? AND name=?").get(workspaceId, name) !== undefined;

/** The secret itself, for the Governor's own use (a model key, a credential, a lease to a tool). Undefined when it is not set. */
export function readSecret(gov: Gov, workspaceId: string, name: string): string | undefined {
  const row = gov.db.prepare("SELECT value FROM secrets WHERE workspace_id=? AND name=?").get(workspaceId, name) as { value: Buffer } | undefined;
  if (!row) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", gov.keys.secrets, row.value.subarray(0, 12)).setAAD(bound(workspaceId, name)).setAuthTag(row.value.subarray(12, 28));
    return Buffer.concat([decipher.update(row.value.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new BrainError("INTERNAL", `The secret ${name} cannot be decrypted with this Governor's key`);
  }
}
