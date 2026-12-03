/**
 * Images (docs/model.md, "Images and scanned pages"): what an image's header says, whether it is safe to hold and to read, the copy of it a model
 * is sent (the same picture without what its camera or editor wrote into the file), and whether a model call carries one. The Governor refuses an
 * unsafe image when it is attached, the runner prepares the copy of an image a model will see, and the gateway looks for images in a call.
 * Nothing here decodes a picture: only its headers and chunks are read, so a hostile file costs a few kilobytes of reading, never its pixels.
 */

export type ImageType = "png" | "jpeg" | "gif" | "webp";
export const IMAGE_MEDIA: Readonly<Record<ImageType, string>> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** An image is refused above this many pixels (a decompression bomb is a small file that claims a huge picture), and above this length of a side. */
export const MAX_IMAGE_PIXELS = 50_000_000;
export const MAX_IMAGE_SIDE = 20_000;
/** What a model is sent: at most this many images of a run, each of at most this many bytes and this long a side, and this many bytes in all (the gateway takes 32 MB a call and the call is made again with every turn). */
export const MODEL_IMAGE_COUNT = 4;
export const MODEL_IMAGE_BYTES = 3 * 1024 * 1024;
export const MODEL_IMAGE_TOTAL_BYTES = 6 * 1024 * 1024;
export const MODEL_IMAGE_SIDE = 8000;
/** The share of a model's window that all its images may take, counted as a model counts them (a pixel is a 750th of a token). */
export const MODEL_IMAGE_WINDOW_SHARE = 0.25;
export const imageTokens = (width: number, height: number): number => Math.ceil((width * height) / 750);

export interface ImageInfo { readonly type: ImageType; readonly width: number; readonly height: number; /** The EXIF orientation of a JPEG, 1 to 8, when it says one. */ readonly orientation?: number }

const u16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u32 = (b: Uint8Array, at: number): number => (u16(b, at) * 65536) + u16(b, at + 2);
const le16 = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const le24 = (b: Uint8Array, at: number): number => le16(b, at) | ((b[at + 2] ?? 0) << 16);
const ascii = (b: Uint8Array, at: number, length: number): string => String.fromCharCode(...b.subarray(at, at + length));
const starts = (b: Uint8Array, text: string, at = 0): boolean => ascii(b, at, text.length) === text;

/** The type an image's first bytes say it is. */
export function imageTypeOf(bytes: Uint8Array): ImageType | undefined {
  if (starts(bytes, "\u0089PNG\r\n\u001a\n")) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (starts(bytes, "GIF8")) return "gif";
  if (starts(bytes, "RIFF") && starts(bytes, "WEBP", 8)) return "webp";
  return undefined;
}

/** The orientation an EXIF block says (the TIFF header and first directory), if it says one. */
function exifOrientation(b: Uint8Array, from: number, to: number): number | undefined {
  if (!starts(b, "Exif\0\0", from)) return undefined;
  const tiff = from + 6;
  const little = starts(b, "II", tiff);
  if (!little && !starts(b, "MM", tiff)) return undefined;
  const short = (at: number): number => (little ? le16(b, at) : u16(b, at));
  const long = (at: number): number => (little ? short(at) + short(at + 2) * 65536 : u32(b, at));
  const directory = tiff + long(tiff + 4);
  if (directory + 2 > to) return undefined;
  const entries = Math.min(short(directory), 64);
  for (let one = 0; one < entries; one += 1) {
    const at = directory + 2 + one * 12;
    if (at + 12 > to) return undefined;
    if (short(at) === 0x0112) { const value = short(at + 8); return value >= 1 && value <= 8 ? value : undefined; }
  }
  return undefined;
}

/** What the headers of an image say, or undefined when they say nothing readable: the file is damaged, cut short, or not an image. */
export function imageInfo(bytes: Uint8Array): ImageInfo | undefined {
  const type = imageTypeOf(bytes);
  if (type === "png") {
    if (bytes.length < 33 || ascii(bytes, 12, 4) !== "IHDR") return undefined;
    return { type, width: u32(bytes, 16), height: u32(bytes, 20) };
  }
  if (type === "gif") return bytes.length < 10 ? undefined : { type, width: le16(bytes, 6), height: le16(bytes, 8) };
  if (type === "webp") {
    if (bytes.length < 30) return undefined;
    const kind = ascii(bytes, 12, 4);
    if (kind === "VP8 ") return { type, width: le16(bytes, 26) & 0x3fff, height: le16(bytes, 28) & 0x3fff };
    if (kind === "VP8L") { const bits = le16(bytes, 21) | (le16(bytes, 23) << 16); return { type, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
    if (kind === "VP8X") return { type, width: le24(bytes, 24) + 1, height: le24(bytes, 27) + 1 };
    return undefined;
  }
  if (type === "jpeg") {
    let at = 2;
    let orientation: number | undefined;
    while (at + 4 <= bytes.length) {
      if (bytes[at] !== 0xff) return undefined;
      const marker = bytes[at + 1] as number;
      if (marker === 0xff) { at += 1; continue; }
      const length = u16(bytes, at + 2);
      if (marker === 0xe1 && orientation === undefined) orientation = exifOrientation(bytes, at + 4, at + 2 + length);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return at + 9 > bytes.length ? undefined : { type, width: u16(bytes, at + 7), height: u16(bytes, at + 5), ...(orientation ? { orientation } : {}) };
      }
      if (marker === 0xda || marker === 0xd9) return undefined;
      at += 2 + length;
    }
  }
  return undefined;
}

/** Whether the end of the file is where an image of its type ends: a PNG's IEND chunk, a JPEG's end marker. A GIF and a WebP say their own length. */
function whole(bytes: Uint8Array, type: ImageType): boolean {
  const tail = bytes.subarray(Math.max(0, bytes.length - 64));
  if (type === "png") return ascii(tail, 0, tail.length).includes("IEND");
  if (type === "jpeg") { for (let at = tail.length - 2; at >= 0; at -= 1) if (tail[at] === 0xff && tail[at + 1] === 0xd9) return true; return false; }
  if (type === "webp") return le16(bytes, 4) + le16(bytes, 6) * 65536 + 8 <= bytes.length;
  return bytes[bytes.length - 1] === 0x3b;
}

/** Why an image is refused, or undefined when it is safe to hold, show and read. */
export function imageProblem(bytes: Uint8Array): string | undefined {
  const info = imageInfo(bytes);
  if (!info) return "its picture cannot be read: the file is damaged or is not an image";
  if (info.width < 1 || info.height < 1) return "its picture has no size: the file is damaged";
  if (!whole(bytes, info.type)) return "the file stops before the picture ends: it is damaged or was cut short";
  if (info.width > MAX_IMAGE_SIDE || info.height > MAX_IMAGE_SIDE || info.width * info.height > MAX_IMAGE_PIXELS) {
    return `its picture is ${info.width} by ${info.height} pixels, more than Brain opens safely (${MAX_IMAGE_PIXELS / 1_000_000} megapixels and ${MAX_IMAGE_SIDE} on a side)`;
  }
  return undefined;
}

/** The chunks of a PNG, as [start, end, name]. */
function* pngChunks(b: Uint8Array): Generator<[number, number, string]> {
  let at = 8;
  while (at + 12 <= b.length) {
    const end = at + 12 + u32(b, at);
    if (end > b.length) return;
    yield [at, end, ascii(b, at + 4, 4)];
    at = end;
  }
}
const join = (parts: Uint8Array[]): Uint8Array => { const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; };

/** A minimal EXIF block that says only the orientation, so a picture taken sideways still shows upright. */
const orientationBlock = (orientation: number): Uint8Array => new Uint8Array([0xff, 0xe1, 0, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);

/**
 * The same picture without what the file says about where and with what it was made: the text, time and EXIF chunks of a PNG, every application block of a
 * JPEG but its JFIF, ICC and Adobe ones (and its comments; only the orientation is written back), the EXIF and XMP chunks of a WebP, the comments and
 * XMP of a GIF. The picture's own data is never touched. A file that does not parse as its type is returned as it is: it is not sent to a model.
 */
export function withoutMetadata(bytes: Uint8Array): Uint8Array {
  const info = imageInfo(bytes);
  if (!info) return bytes;
  if (info.type === "png") {
    const kept: Uint8Array[] = [bytes.subarray(0, 8)];
    for (const [start, end, name] of pngChunks(bytes)) if (!["tEXt", "zTXt", "iTXt", "eXIf", "tIME"].includes(name)) kept.push(bytes.subarray(start, end));
    return join(kept);
  }
  if (info.type === "jpeg") {
    const kept: Uint8Array[] = [bytes.subarray(0, 2)];
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1] as number;
      if (marker === 0xda) break;
      const end = at + 2 + u16(bytes, at + 2);
      // JFIF (E0), the colour profile (E2) and Adobe's colour transform (EE) are needed to show the picture; every other application block and the comments are not.
      if (marker === 0xe0 || marker === 0xe2 || marker === 0xee || !(marker === 0xfe || (marker >= 0xe1 && marker <= 0xef))) kept.push(bytes.subarray(at, end));
      at = end;
    }
    if (info.orientation && info.orientation !== 1) kept.splice(1, 0, orientationBlock(info.orientation));
    kept.push(bytes.subarray(at));
    return join(kept);
  }
  if (info.type === "webp") {
    const kept: Uint8Array[] = [];
    let at = 12;
    while (at + 8 <= bytes.length) {
      const name = ascii(bytes, at, 4);
      const size = le24(bytes, at + 4) + (bytes[at + 7] ?? 0) * 16_777_216;
      const end = Math.min(bytes.length, at + 8 + size + (size & 1));
      if (name !== "EXIF" && name !== "XMP ") {
        const chunk = bytes.slice(at, end);
        if (name === "VP8X") chunk[8] = (chunk[8] ?? 0) & ~0x0c;
        kept.push(chunk);
      }
      at = end;
    }
    const body = join(kept);
    const out = new Uint8Array(12 + body.length);
    out.set(bytes.subarray(0, 12));
    out.set(body, 12);
    const total = out.length - 8;
    out[4] = total & 0xff; out[5] = (total >>> 8) & 0xff; out[6] = (total >>> 16) & 0xff; out[7] = (total >>> 24) & 0xff;
    return out;
  }
  // GIF: the header, the screen and its colours, then each block; comments and the XMP extension are dropped.
  const kept: Uint8Array[] = [];
  const flags = bytes[10] ?? 0;
  let at = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  kept.push(bytes.subarray(0, at));
  const subBlocks = (from: number): number => { let n = from; while (n < bytes.length && bytes[n] !== 0) n += 1 + (bytes[n] as number); return n + 1; };
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) { kept.push(bytes.subarray(at, at + 1)); at += 1; break; }
    if (kind === 0x21) {
      const label = bytes[at + 1];
      const end = subBlocks(at + 2);
      const application = label === 0xff && ascii(bytes, at + 3, 11).startsWith("NETSCAPE");
      if (label !== 0xfe && (label !== 0xff || application)) kept.push(bytes.subarray(at, Math.min(end, bytes.length)));
      at = end;
    } else if (kind === 0x2c) {
      const local = bytes[at + 9] ?? 0;
      const end = subBlocks(at + 10 + (local & 0x80 ? 3 * 2 ** ((local & 7) + 1) : 0) + 1);
      kept.push(bytes.subarray(at, Math.min(end, bytes.length)));
      at = end;
    } else return bytes;
  }
  return join(kept);
}

const IMAGE_PART = new Set(["image_url", "image", "input_image"]);
/** The places of a model call a picture may be: the top-level `messages` and `input`, and below them each message's or block's `content` (a tool result holds its own). Never a tool call's arguments. */
const nested = (value: unknown, top: boolean): unknown[] => {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  return (top ? [record["messages"], record["input"]] : [record["content"]]).filter((part) => part !== undefined);
};

/** Whether a model call holds an image: an OpenAI-style `image_url` part or an Anthropic-style `image` block in its messages, in a tool result too. */
export function callHoldsImages(call: unknown, top = true, depth = 0): boolean {
  if (depth > 8 || call === null || typeof call !== "object") return false;
  if (!Array.isArray(call) && IMAGE_PART.has(String((call as Record<string, unknown>)["type"]))) return true;
  return nested(call, top && !Array.isArray(call)).some((part) => callHoldsImages(part, false, depth + 1));
}

/**
 * The same call with every picture replaced by a short text part that says there was one: what a model that did not say it accepts images is sent in
 * its place, so a conversation that came to hold a picture (an engine's own tool read an image file) goes on with words and nothing of the picture.
 */
export function withoutImages<T>(call: T, note: string, top = true, depth = 0): T {
  if (depth > 8 || call === null || typeof call !== "object") return call;
  if (Array.isArray(call)) return call.map((part) => withoutImages(part, note, false, depth + 1)) as T;
  const record = call as Record<string, unknown>;
  if (IMAGE_PART.has(String(record["type"]))) return { type: "text", text: note } as T;
  const copy: Record<string, unknown> = { ...record };
  for (const key of top ? ["messages", "input"] : ["content"]) if (copy[key] !== undefined) copy[key] = withoutImages(copy[key], note, false, depth + 1);
  return copy as T;
}
