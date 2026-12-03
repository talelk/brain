import { secretsIn } from "@brain/contracts/private";
import { cleanDocumentName, kindOfName, MAX_DOCUMENTS, PASTE_AS_DOCUMENT_CHARS, pastedName, type DocumentKind } from "@brain/contracts/documents";
import { base64Of, MAX_FILE, MAX_UPLOAD } from "./documents";

/**
 * Documents being attached to a goal before it is sent (docs/model.md, "Documents on a goal"): what a person drops, chooses or pastes, checked
 * where they can see it, with a reason for each refusal. Pure; the Governor checks again what is sent.
 */

/** Why a document is refused, as words the page puts in a person's language. */
export type Refusal =
  | { readonly why: "type"; readonly ext: string }
  | { readonly why: "size"; readonly limit: number }
  | { readonly why: "total"; readonly limit: number }
  | { readonly why: "count"; readonly limit: number }
  | { readonly why: "empty" }
  | { readonly why: "name" };

export interface Item {
  readonly id: number;
  readonly name: string;
  readonly bytes: number;
  readonly kind: DocumentKind | undefined;
  /** Where the bytes are read from when the goal is sent: the file the person chose, or the text they pasted. */
  readonly source: { readonly file: File } | { readonly text: string };
  /** A long text that was pasted and became a document: it can be named and turned back into words. */
  readonly pasted: boolean;
  readonly refused?: Refusal;
  /** How many places of the text look like a secret, and whether the person said to send it anyway. */
  readonly secrets: number;
  readonly allowed: boolean;
}

const isText = (kind: DocumentKind | undefined): boolean => kind === "text";

/** A pasted text is long enough to be a document and not the goal's words. */
export const longPaste = (text: string): boolean => text.length > PASTE_AS_DOCUMENT_CHARS;

let next = 1;
/** The part of a text looked at for secrets: a document is not read to its end in the page. */
const SCANNED = 2 * 1024 * 1024;

/** The name a refusal-free document needs: an accepted extension. A pasted text is Markdown. */
const nameProblem = (name: string): Refusal | undefined => {
  const clean = cleanDocumentName(name);
  if (clean === "") return { why: "name" };
  return kindOfName(clean) ? undefined : { why: "type", ext: clean.includes(".") ? clean.slice(clean.lastIndexOf(".")) : "" };
};

/** Checks one file or text against what is already attached; the first refusal wins. `others` are the bytes of the items before it. */
export function reviewed(name: string, bytes: number, others: { readonly count: number; readonly bytes: number }): Refusal | undefined {
  const named = nameProblem(name);
  if (named) return named;
  if (bytes === 0) return { why: "empty" };
  if (bytes > MAX_FILE) return { why: "size", limit: MAX_FILE };
  if (others.count >= MAX_DOCUMENTS) return { why: "count", limit: MAX_DOCUMENTS };
  if (others.bytes + bytes > MAX_UPLOAD) return { why: "total", limit: MAX_UPLOAD };
  return undefined;
}

const sent = (items: readonly Item[]): readonly Item[] => items.filter((item) => item.refused === undefined);

/** The files a person gave, as items after `items`; each refused one is an item that says why, until it is removed. */
export function withFiles(items: readonly Item[], files: readonly File[]): Item[] {
  const result = [...items];
  for (const file of files) {
    const name = cleanDocumentName(file.name);
    const held = sent(result);
    const refused = reviewed(name, file.size, { count: held.length, bytes: held.reduce((sum, item) => sum + item.bytes, 0) });
    result.push({ id: next++, name: name === "" ? file.name || "?" : name, bytes: file.size, kind: kindOfName(name), source: { file }, pasted: false, ...(refused ? { refused } : {}), secrets: 0, allowed: false });
  }
  return result;
}

/** A long pasted text, as a document named from its first line. */
export function withPaste(items: readonly Item[], text: string): Item[] {
  const name = pastedName(text);
  const bytes = new TextEncoder().encode(text).length;
  const held = sent(items);
  const refused = reviewed(name, bytes, { count: held.length, bytes: held.reduce((sum, item) => sum + item.bytes, 0) });
  return [...items, { id: next++, name, bytes, kind: "text", source: { text }, pasted: true, ...(refused ? { refused } : {}), secrets: secretsIn(text.slice(0, SCANNED)), allowed: false }];
}

/** A document under another name; a name with no accepted extension is refused as it stands. The others' room is counted without it. */
export function renamed(items: readonly Item[], id: number, to: string): Item[] {
  return items.map((item) => {
    if (item.id !== id) return item;
    const name = cleanDocumentName(to);
    const others = sent(items).filter((other) => other.id !== id);
    const refused = reviewed(name, item.bytes, { count: others.length, bytes: others.reduce((sum, other) => sum + other.bytes, 0) });
    const { refused: _gone, ...rest } = item;
    return { ...rest, name: name === "" ? to : name, kind: kindOfName(name), ...(refused ? { refused } : {}) };
  });
}

/** Reads what a text document holds, to look for secrets in it; others are not read. */
export async function scanned(item: Item): Promise<number> {
  if (item.refused || !isText(item.kind) || !("file" in item.source)) return item.secrets;
  return secretsIn(await item.source.file.slice(0, SCANNED).text());
}

/** What stops sending: a refused document is removed first, and a secret is sent only when the person said so. */
export function blocked(items: readonly Item[]): "refused" | "secret" | undefined {
  if (items.some((item) => item.refused)) return "refused";
  return items.some((item) => item.secrets > 0 && !item.allowed) ? "secret" : undefined;
}

/** The bytes of an item as base64. */
export async function encoded(item: Item): Promise<string> {
  return base64Of("file" in item.source ? await item.source.file.arrayBuffer() : (new TextEncoder().encode(item.source.text).buffer as ArrayBuffer));
}
