import { imageProblem } from "./images";
import { mediaTypeOf } from "./media";

/**
 * Documents on a goal (docs/model.md, "Documents on a goal"): what may be attached, how a name is made safe, and whether the bytes are what
 * the name says. The Governor decides with these; the web app uses them to refuse before sending anything.
 */

/** The most documents one call attaches, and a pasted text longer than this many characters becomes one. */
export const MAX_DOCUMENTS = 10;
export const PASTE_AS_DOCUMENT_CHARS = 4000;
/** Attached documents past this weight in a workspace are warned of in its readiness: git keeps them for good. */
export const ATTACHED_WARN_BYTES = 200 * 1024 * 1024;
/** The folder of a workspace that holds the documents of goals, one folder per digest (not under `docs/`, which `memory.search` reads). */
export const ATTACHED_DIR = "attached";
export const MAX_NAME_CHARS = 120;

export type DocumentKind = "text" | "pdf" | "word" | "excel" | "powerpoint" | "image";
const EXTENSIONS: Readonly<Record<string, DocumentKind>> = {
  txt: "text", md: "text", markdown: "text", csv: "text", tsv: "text", json: "text", log: "text",
  pdf: "pdf", docx: "word", xlsx: "excel", pptx: "powerpoint",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
};
/** The extensions a document may have, for a file chooser. */
export const DOCUMENT_ACCEPT: readonly string[] = Object.keys(EXTENSIONS).map((extension) => `.${extension}`);

export const extensionOf = (name: string): string => { const dot = name.lastIndexOf("."); return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase(); };
/** What a name says a document is; undefined for a type that is not accepted. */
export const kindOfName = (name: string): DocumentKind | undefined => EXTENSIONS[extensionOf(name)];

/**
 * A name from what a person's browser or a client sends: the last part of any path, with no control or direction-changing character, no
 * leading dot, at most `MAX_NAME_CHARS` characters (the extension is kept). It is only ever a name: where the document is kept is made from its digest.
 */
export function cleanDocumentName(raw: string): string {
  const last = raw.split(/[\\/]/u).filter((part) => part !== "").at(-1) ?? "";
  const name = last.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/^[.\s]+/u, "").trim();
  if (name.length <= MAX_NAME_CHARS) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : "";
  return `${name.slice(0, MAX_NAME_CHARS - extension.length)}${extension}`;
}

/** Where a document is kept: one folder per digest, so the same bytes are one file whoever attaches them. */
export const attachedPath = (digest: string, name: string): string => `${ATTACHED_DIR}/${digest.replace(/^sha256:/u, "").slice(0, 16)}/${name}`;
/** The folder of a digest, with its trailing slash: whatever is in it is those bytes. */
export const attachedFolder = (digest: string): string => attachedPath(digest, "");

const starts = (bytes: Uint8Array, text: string, at = 0): boolean => [...text].every((character, index) => bytes[at + index] === character.charCodeAt(0));
const holds = (bytes: Uint8Array, text: string): boolean => new TextDecoder("latin1").decode(bytes).includes(text);
const ZIP_PART: Readonly<Partial<Record<DocumentKind, string>>> = { word: "word/document.xml", excel: "xl/workbook.xml", powerpoint: "ppt/presentation.xml" };

/** Why a document with this name and these bytes is refused, or undefined when it is what its name says. */
export function documentProblem(name: string, bytes: Uint8Array): string | undefined {
  if (name === "") return "the document has no name";
  const kind = kindOfName(name);
  if (!kind) return `${extensionOf(name) === "" ? "a name with no extension" : `.${extensionOf(name)}`} is not a type Brain takes: text, Markdown, CSV, PDF, Word, Excel, PowerPoint or an image (PNG, JPEG, GIF, WebP)`;
  if (bytes.length === 0) return "the document is empty";
  const extension = extensionOf(name);
  const says = `is not a real ${extension.toUpperCase()} file`;
  if (kind === "text") {
    if (bytes.includes(0)) return `${says}: it holds bytes that are not text`;
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return `${says}: it is not UTF-8 text`; }
  } else if (kind === "pdf") {
    if (!starts(bytes, "%PDF-")) return `${says}: it does not start as a PDF does`;
  } else if (kind === "image") {
    const ok = extension === "png" ? starts(bytes, "\u0089PNG\r\n\u001a\n")
      : extension === "gif" ? starts(bytes, "GIF8")
      : extension === "webp" ? starts(bytes, "RIFF") && starts(bytes, "WEBP", 8)
      : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (!ok) return `${says}: its bytes are another kind of file`;
    const unsafe = imageProblem(bytes);
    if (unsafe) return `${says}: ${unsafe}`;
  } else {
    if (!(starts(bytes, "PK\u0003\u0004") && holds(bytes, ZIP_PART[kind] as string))) return `${says}: it is not an Office file of that kind`;
  }
  return undefined;
}

/** A document as the goal records it: stored in the workspace's folder at `path`, by the digest of its bytes. */
export interface DocumentRef {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  /** `sha256:<hex>` of the bytes. */
  readonly digest: string;
  readonly type: string;
  readonly kind: DocumentKind;
}

export const refOf = (name: string, path: string, bytes: Uint8Array, digest: string): DocumentRef => ({ name, path, bytes: bytes.length, digest, type: mediaTypeOf(name), kind: kindOfName(name) as DocumentKind });

/** A text this long that was pasted is a document, named from its first line. */
export function pastedName(text: string): string {
  const line = text.split(/\r?\n/u).map((one) => one.replace(/^[#>*\-\s]+/u, "").trim()).find((one) => one !== "") ?? "";
  const stem = cleanDocumentName(line.replace(/[^\p{L}\p{N} _.-]+/gu, " ").replace(/\s+/gu, " ").slice(0, 60)).replace(/\.+$/u, "").trim();
  return `${stem === "" ? "pasted" : stem}.md`;
}

/** The file name an attached document is placed under, in the folder an agent reads: its own name, or with the start of its digest when another stands there already. */
export function placedName(name: string, digest: string, taken: ReadonlySet<string>): string {
  const safe = cleanDocumentName(name) || "document";
  return taken.has(safe) ? `${digest.replace(/^sha256:/u, "").slice(0, 8)}-${safe}` : safe;
}
