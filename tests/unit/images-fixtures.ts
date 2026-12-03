import { deflateSync } from "node:zlib";

/** Pictures made of bytes, for tests: a PNG of one grey, a PNG that only claims its size, and pieces of files. */
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (bytes: Uint8Array): number => { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const be32 = (value: number): Uint8Array => new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
const join = (...parts: Uint8Array[]): Uint8Array => { const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; };
const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);
export const chunk = (kind: string, data: Uint8Array): Uint8Array => { const body = join(ascii(kind), data); return join(be32(data.length), body, be32(crc(body))); };

/** A PNG that says it is `width` by `height` and holds a single row of data: small whatever it claims. Real only up to a few hundred pixels. */
export function solidPng(width: number, height: number): Uint8Array {
  const header = join(be32(width), be32(height), new Uint8Array([8, 0, 0, 0, 0]));
  const rows = width * height <= 90_000 ? new Uint8Array(height * (width + 1)).fill(200) : new Uint8Array(width + 1);
  for (let row = 0; row * (width + 1) < rows.length; row += 1) rows[row * (width + 1)] = 0;
  return join(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array()));
}
export const truncated = (bytes: Uint8Array): Uint8Array => bytes.slice(0, Math.floor(bytes.length * 0.6));
