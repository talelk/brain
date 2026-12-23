import { BrainError, MAX_UPLOAD_STRING, parseStrictJson } from "@brain/contracts";

const MAX_BODY = 4 * 1024 * 1024;
/** A command from a signed-in person may carry an upload: a bit over 20 MB of files is about 34 MB as base64, */
const MAX_UPLOAD_BODY = 36 * 1024 * 1024;

/** The body of a request, read with a byte cap: a declared length over the cap, or a stream that passes it, stops the read; `undefined` says it was too large. */
export async function readCapped(request: Request, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The body of a request, read as strict JSON. */
export async function readJson(request: Request, upload = false): Promise<unknown> {
  const bytes = await readCapped(request, upload ? MAX_UPLOAD_BODY : MAX_BODY);
  if (!bytes) throw new BrainError("INVALID_INPUT", "The request is too large");
  try {
    return parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), upload ? MAX_UPLOAD_STRING : undefined);
  } catch {
    throw new BrainError("INVALID_INPUT", "The request is not valid JSON");
  }
}
