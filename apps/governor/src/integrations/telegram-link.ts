import { hmacSha256Hex, type Actor, type Language, type User } from "@brain/contracts";
import { randomBytes } from "node:crypto";
import { getInstance, setInstance, type Db } from "../db";
import type { Gov } from "../dispatch";
import { append } from "../events";

/**
 * Whose chat is whose (docs/model.md, "Talking to Brain from a chat"): a person has at most one linked chat and a chat at most one person.
 * Both the link and the one-time code that makes it are keys of `instance`. Everything here that writes runs inside its caller's transaction.
 */
export type ChatLanguage = Language | "en";
/** A file or a text that came with no words: what the next words are about, for an hour. */
export type Material = { readonly name: string; readonly file: string; readonly bytes: number } | { readonly name: string; readonly text: string };
export interface Chat {
  readonly chatId: number;
  /** The workspace its words go to; null until one is chosen. */
  readonly workspaceId: string | null;
  readonly language: ChatLanguage;
  readonly waiting?: { readonly material: readonly Material[]; readonly at: number } | undefined;
}
export interface Linked { readonly userId: string; readonly chat: Chat }

const CODE_MS = 10 * 60_000;
const chatKey = (userId: string): string => `telegram_chat:${userId}`;
const codeKey = (userId: string): string => `telegram_code:${userId}`;
const drop = (db: Db, key: string): void => void db.prepare("DELETE FROM instance WHERE key=?").run(key);
/** Every key that begins with a word and a colon, with the rest of it: `;` is the character after `:`. */
const under = (db: Db, word: string): Array<{ readonly rest: string; readonly value: string }> =>
  (db.prepare("SELECT key, value FROM instance WHERE key >= ? AND key < ?").all(`${word}:`, `${word};`) as Array<{ key: string; value: string }>).map(({ key, value }) => ({ rest: key.slice(word.length + 1), value }));

export const linkedChats = (db: Db): Linked[] => under(db, "telegram_chat").map(({ rest, value }) => ({ userId: rest, chat: JSON.parse(value) as Chat }));
export const isLinked = (db: Db, userId: string): boolean => getInstance(db, chatKey(userId)) !== undefined;
export const keepChat = (db: Db, userId: string, chat: Chat): void => setInstance(db, chatKey(userId), JSON.stringify(chat));

/** A person as they are now, to act as them; undefined for one who is deactivated. */
export function personOf(db: Db, userId: string): User | undefined {
  const row = db.prepare('SELECT id, name, email, EXISTS(SELECT 1 FROM instance_admins a WHERE a.user_id = "user".id) AS admin FROM "user" WHERE id=? AND NOT EXISTS (SELECT 1 FROM deactivated_users d WHERE d.user_id = "user".id)')
    .get(userId) as { id: string; name: string; email: string; admin: number } | undefined;
  return row && { id: row.id, name: row.name, email: row.email, instanceAdmin: row.admin === 1, sessionId: "" };
}

/** Makes the code that links one chat to a person, once, within ten minutes; an earlier code stops working. Only its digest is kept. */
export function newCode(gov: Gov, userId: string): string {
  const code = randomBytes(32).toString("base64url");
  setInstance(gov.db, codeKey(userId), JSON.stringify({ digest: digestOf(gov, code), until: gov.clock.nowMs() + CODE_MS }));
  return code;
}
const digestOf = (gov: Gov, code: string): string => hmacSha256Hex(gov.keys.digests, Buffer.from(code));

/** Uses a code up: the chat is that person's from now on, and nobody else's. Undefined when the code is wrong, used or too old. */
export function useCode(gov: Gov, code: string, chat: Chat): User | undefined {
  const { db } = gov;
  const digest = digestOf(gov, code);
  const found = under(db, "telegram_code").find(({ value }) => (JSON.parse(value) as { digest: string }).digest === digest);
  if (!found) return undefined;
  drop(db, codeKey(found.rest));
  const user = (JSON.parse(found.value) as { until: number }).until > gov.clock.nowMs() ? personOf(db, found.rest) : undefined;
  if (!user) return undefined;
  const actor: Actor = { kind: "person", id: user.id };
  for (const other of linkedChats(db)) if (other.userId === user.id || other.chat.chatId === chat.chatId) endLink(db, other.userId, "replaced", actor);
  keepChat(db, user.id, chat);
  append(db, { type: "user.chat_linked", subject: `user:${user.id}`, payload: { userId: user.id }, actor });
  return user;
}

/** Ends a person's link, and a code not used yet. Nothing happens, and nothing is recorded, for a person who has no chat. */
export function endLink(db: Db, userId: string, why: "profile" | "stopped" | "blocked" | "replaced" | "password" | "deactivated", actor: Actor): void {
  drop(db, codeKey(userId));
  if (!isLinked(db, userId)) return;
  drop(db, chatKey(userId));
  append(db, { type: "user.chat_unlinked", subject: `user:${userId}`, payload: { userId, why }, actor });
}
