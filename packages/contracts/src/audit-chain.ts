import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { canonicalJsonBytes, domainDigest } from "./hash";
import type { Digest, JsonValue } from "./protocol";
import { createReceiptCheck, type ReceiptsRead } from "./run-receipt";

/**
 * Tamper-evident audit. The Governor's event log is one hash chain: each event stores the digest of the event before it and its own chain
 * digest over everything it records, actor included. Signed checkpoints (head digest + position, signed with a Governor audit key) pin the
 * chain at a moment, so a rebuilt chain or a cut tail is found too. This file is the one place that defines the digests and the verifier:
 * the Governor writes with the same functions it verifies with. The verifier is pure: no database, no clock, no network.
 */
export type ActorKind = "person" | "token" | "agent" | "runner" | "system";
/** Who did it. An agent acts as one attempt; a person is a user id; an API token is `token:<id>`; a runner is its id; the Governor's own work is `system`. */
export interface Actor { readonly kind: ActorKind; readonly id: string; readonly attemptId?: string }

export interface AuditEvent {
  readonly seq: number;
  readonly type: string;
  readonly workspaceId: string | null;
  /** What the event is about, as `<kind>:<id>` (for example `task:tsk_1`). */
  readonly subject: string;
  readonly payloadJson: string;
  readonly payloadDigest: Digest;
  readonly actorKind: ActorKind;
  readonly actorId: string;
  readonly actorAttemptId: string | null;
  readonly createdAtMs: number;
  readonly prevDigest: Digest;
  readonly chainDigest: Digest;
}
export interface AuditKey { readonly keyId: string; readonly publicKey: string; readonly createdAtMs: number; readonly retiredAtMs: number | null }
export interface AuditCheckpoint { readonly throughSeq: number; readonly chainDigest: Digest; readonly keyId: string; readonly createdAtMs: number; readonly signature: string }

export const AUDIT_GENESIS: Digest = domainDigest("brain:audit-genesis:v2", "brain");
export const KEY_RECORDED_EVENT = "audit.keyRecorded";

export const payloadDigest = (payload: JsonValue): Digest => domainDigest("brain:event:v2", payload);

/** The chain digest of an event: `prev`, its position and every column the event records (the payload through its own digest). */
export function auditChainDigest(prev: Digest, e: Omit<AuditEvent, "prevDigest" | "chainDigest" | "payloadJson">): Digest {
  return domainDigest("brain:audit-chain:v2", [prev, e.seq, e.type, e.workspaceId, e.subject, e.payloadDigest, e.actorKind, e.actorId, e.actorAttemptId, e.createdAtMs]);
}

/** What a checkpoint signature covers. */
export function checkpointSigningBytes(c: Omit<AuditCheckpoint, "signature">): Uint8Array {
  return Buffer.concat([Buffer.from("brain:audit-checkpoint:v2\n"), canonicalJsonBytes([c.throughSeq, c.chainDigest, c.keyId, c.createdAtMs])]);
}
/** A key id is derived from the key, so an id cannot be reused for another key. `publicKey` is the SPKI DER in base64. */
export function auditKeyId(publicKey: string): string {
  return `ak-${createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex").slice(0, 16)}`;
}
/** What `work` answers, or undefined where it cannot be worked out. */
export function tried<T>(work: () => T): T | undefined {
  try { return work(); } catch { return undefined; }
}
function signatureOk(publicKey: string, bytes: () => Uint8Array, signature: string): boolean {
  return tried(() => edVerify(null, bytes(), createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }), Buffer.from(signature, "base64"))) === true;
}

export type AuditBreakKind =
  | "sequence-gap" | "broken-link" | "payload-edited" | "event-edited" | "receipt"
  | "key-mismatch" | "checkpoint-unknown-key" | "checkpoint-unsigned" | "checkpoint-mismatch" | "tail-truncated";
export interface AuditBreak { readonly kind: AuditBreakKind; readonly seq: number | null; readonly detail: string }
export interface AuditVerifyResult {
  readonly ok: boolean;
  readonly events: number;
  readonly checkpoints: number;
  readonly head: { readonly seq: number; readonly digest: Digest } | null;
  /** The first break, in chain order; nothing after it is judged. */
  readonly break?: AuditBreak;
}

/**
 * Everything a verifier holds of the chain it read, as plain values: another verifier made with it goes on from there, in this process or
 * another. A verifier changes it as it reads.
 */
export interface AuditRead {
  last: { readonly seq: number; readonly digest: Digest };
  /** The first break, once one was found; nothing after it is judged. */
  broken?: AuditBreak;
  /** How many checkpoints were verified. */
  signed: number;
  /** The chain digest at the positions a checkpoint signs. */
  readonly digestAt: Map<number, Digest>;
  readonly recordedKeys: Map<string, string>;
  readonly receipts: ReceiptsRead;
}
export const nothingRead = (): AuditRead => ({ last: { seq: 0, digest: AUDIT_GENESIS }, signed: 0, digestAt: new Map([[0, AUDIT_GENESIS]]), recordedKeys: new Map(), receipts: { keys: new Map(), receipted: new Set() } });

/**
 * Verifies the log event by event: position, link, payload digest, chain digest and run receipts of each event pushed, then the keys against
 * the keys the chain recorded, then checkpoints (a known key, a valid signature, the digest the chain has at that position, not beyond the
 * end). One verifier reads one chain from its first event; it may be pushed more events later and finished again, so a log that was verified
 * once is gone on with and not read again.
 */
export interface AuditVerifier {
  /** Judges the next event of the chain; false once the chain is broken. */
  push(event: AuditEvent): boolean;
  /** The last event that passed. */
  head(): { readonly seq: number; readonly digest: Digest } | null;
  /**
   * What the events pushed so far and these checkpoints say. Only checkpoints not verified before need to be given. `chainAt` answers the
   * chain digest the log holds at a position that was read before it was known to be signed.
   */
  finish(input: { readonly keys: readonly AuditKey[]; readonly checkpoints: readonly AuditCheckpoint[]; readonly chainAt?: (seq: number) => Digest | undefined }): AuditVerifyResult;
}

export function createAuditVerifier(
  /** The positions whose chain digest is remembered as they are read: those the checkpoints known beforehand sign. */
  wanted: ReadonlySet<number> = new Set(),
  read: AuditRead = nothingRead(),
): AuditVerifier {
  const receipts = createReceiptCheck(read.receipts);
  const head = () => (read.last.seq > 0 ? read.last : null);
  const result = (problem?: AuditBreak): AuditVerifyResult => ({ ok: problem === undefined, events: read.last.seq, checkpoints: read.signed, head: head(), ...(problem ? { break: problem } : {}) });

  const judge = (e: AuditEvent): AuditBreak | undefined => {
    const at = `event ${e.seq} (${e.type})`;
    if (e.seq !== read.last.seq + 1) return { kind: "sequence-gap", seq: e.seq, detail: `${at} is where position ${read.last.seq + 1} was expected: an event was removed, added or moved` };
    if (e.prevDigest !== read.last.digest) return { kind: "broken-link", seq: e.seq, detail: `${at} does not continue the event before it: the chain was cut or rebuilt here` };
    let payload: JsonValue;
    try { payload = JSON.parse(e.payloadJson) as JsonValue; } catch { return { kind: "payload-edited", seq: e.seq, detail: `${at} has a payload that is not valid JSON` }; }
    // A value no digest can be taken of (a number too large, half a character) was never recorded: it is an edit like any other.
    if (tried(() => payloadDigest(payload)) !== e.payloadDigest) return { kind: "payload-edited", seq: e.seq, detail: `${at} was edited: its payload no longer matches the digest recorded with it` };
    if (tried(() => auditChainDigest(e.prevDigest, e)) !== e.chainDigest) return { kind: "event-edited", seq: e.seq, detail: `${at} was edited: what it records no longer matches its chain digest` };
    const receiptProblem = receipts(e, payload);
    if (receiptProblem) return { kind: "receipt", seq: e.seq, detail: receiptProblem };
    if (e.type === KEY_RECORDED_EVENT) {
      const p = (payload ?? {}) as { keyId?: unknown; publicKey?: unknown };
      if (typeof p.keyId === "string" && typeof p.publicKey === "string") read.recordedKeys.set(p.keyId, p.publicKey);
    }
    return undefined;
  };

  return {
    head,
    push(e) {
      if (read.broken) return false;
      const problem = judge(e);
      if (problem) { read.broken = problem; return false; }
      read.last = { seq: e.seq, digest: e.chainDigest };
      if (wanted.has(e.seq)) read.digestAt.set(e.seq, e.chainDigest);
      return true;
    },
    finish({ keys, checkpoints, chainAt }) {
      if (read.broken) return result(read.broken);
      /** A break found here holds as one found in an event does. */
      const fail = (problem: AuditBreak): AuditVerifyResult => result((read.broken = problem));
      const trusted = new Map<string, string>();
      for (const key of keys) {
        if (auditKeyId(key.publicKey) !== key.keyId) return fail({ kind: "key-mismatch", seq: null, detail: `key ${key.keyId} is not the key its id was derived from` });
        const recorded = read.recordedKeys.get(key.keyId);
        if (recorded !== undefined && recorded !== key.publicKey) return fail({ kind: "key-mismatch", seq: null, detail: `key ${key.keyId} differs from the key the audit log recorded under that id` });
        trusted.set(key.keyId, key.publicKey);
      }
      for (const c of [...checkpoints].sort((a, b) => a.throughSeq - b.throughSeq)) {
        const signedAt = new Date(c.createdAtMs);
        const where = `the checkpoint at position ${c.throughSeq} (${Number.isNaN(signedAt.getTime()) ? "no date" : signedAt.toISOString()})`;
        const key = trusted.get(c.keyId);
        if (key === undefined) return fail({ kind: "checkpoint-unknown-key", seq: c.throughSeq, detail: `${where} was signed by key ${c.keyId}, which is not an audit key of this Governor` });
        if (!signatureOk(key, () => checkpointSigningBytes(c), c.signature)) return fail({ kind: "checkpoint-unsigned", seq: c.throughSeq, detail: `${where} does not carry a valid signature from key ${c.keyId}` });
        if (c.throughSeq > read.last.seq) return fail({ kind: "tail-truncated", seq: c.throughSeq, detail: `${where} covers events beyond the last one present (${read.last.seq}): the end of the log was cut` });
        if ((read.digestAt.get(c.throughSeq) ?? chainAt?.(c.throughSeq)) !== c.chainDigest) return fail({ kind: "checkpoint-mismatch", seq: c.throughSeq, detail: `${where} signed a different history than the log now holds at that position: the log was rebuilt` });
        read.signed += 1;
      }
      return result();
    },
  };
}
