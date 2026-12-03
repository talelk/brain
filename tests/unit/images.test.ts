import { callHoldsImages, imageInfo, imageProblem, MODEL_IMAGE_COUNT, withoutImages, withoutMetadata } from "@brain/contracts/images";
import { describe, expect, it } from "vitest";
import { chooseImages, imageDelivery } from "../../apps/runner/src/images";
import { chunk, solidPng, truncated } from "./images-fixtures";

/** Images and scanned pages (docs/model.md, "Images and scanned pages"): what headers say, what is refused, the copy a model is sent, and who is sent pictures. */
const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);
const join = (...parts: Uint8Array[]): Uint8Array => { const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; };
const text = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes);
const segment = (marker: number, body: Uint8Array): Uint8Array => join(new Uint8Array([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body);
/** An EXIF block (big-endian) with one entry, the orientation, and a maker name after it. */
const exif = (orientation: number): Uint8Array => join(ascii("Exif\0\0MM\0*\0\0\0\u0008\0\u0001\u0001\u0012\0\u0003\0\0\0\u0001\0"), new Uint8Array([orientation, 0, 0, 0, 0]), ascii("SecretCameraMaker GPS 36.8N"));
const jpeg = (width: number, height: number, orientation = 1): Uint8Array => join(
  new Uint8Array([0xff, 0xd8]), segment(0xe0, ascii("JFIF\0\u0001\u0001\0\0\u0001\0\u0001\0\0")), segment(0xe1, exif(orientation)), segment(0xfe, ascii("made with Secret Editor")),
  segment(0xc0, new Uint8Array([8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0])), segment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0])), new Uint8Array([1, 2, 3, 0xff, 0xd9]));
const gif = (width: number, height: number): Uint8Array => join(ascii("GIF89a"), new Uint8Array([width & 255, width >> 8, height & 255, height >> 8, 0, 0, 0]), new Uint8Array([0x21, 0xfe, 6]), ascii("Secret"), new Uint8Array([0]), new Uint8Array([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]), new Uint8Array([0x3b]));
const riff = (...chunks: Uint8Array[]): Uint8Array => { const body = join(ascii("WEBP"), ...chunks); const size = body.length; return join(ascii("RIFF"), new Uint8Array([size & 255, (size >> 8) & 255, (size >> 16) & 255, size >> 24]), body); };
const webpChunk = (kind: string, data: Uint8Array): Uint8Array => join(ascii(kind), new Uint8Array([data.length & 255, (data.length >> 8) & 255, 0, 0]), data, data.length % 2 ? new Uint8Array(1) : new Uint8Array());
const webp = (width: number, height: number): Uint8Array => riff(
  webpChunk("VP8X", new Uint8Array([0x0c, 0, 0, 0, (width - 1) & 255, ((width - 1) >> 8) & 255, 0, (height - 1) & 255, ((height - 1) >> 8) & 255, 0])), webpChunk("EXIF", ascii("SecretCameraMaker")), webpChunk("XMP ", ascii("<x:xmpmeta>GPS</x:xmpmeta>")), webpChunk("VP8 ", new Uint8Array(10)));

describe("what an image's header says", () => {
  it("is read for PNG, JPEG, GIF and WebP, with a JPEG's orientation, without decoding anything", () => {
    expect(imageInfo(solidPng(30, 20))).toMatchObject({ type: "png", width: 30, height: 20 });
    expect(imageInfo(jpeg(640, 480, 6))).toMatchObject({ type: "jpeg", width: 640, height: 480, orientation: 6 });
    expect(imageInfo(gif(12, 9))).toMatchObject({ type: "gif", width: 12, height: 9 });
    expect(imageInfo(webp(100, 50))).toMatchObject({ type: "webp", width: 100, height: 50 });
    expect(imageInfo(ascii("<svg><script>alert(1)</script></svg>"))).toBeUndefined();
  });

  it("refuses a picture that claims more than is opened safely, a file cut short, and one with no size", () => {
    expect(imageProblem(solidPng(30, 20))).toBeUndefined();
    expect(imageProblem(jpeg(640, 480))).toBeUndefined();
    expect(imageProblem(gif(12, 9))).toBeUndefined();
    expect(imageProblem(solidPng(60_000, 60_000))).toContain("60000 by 60000");
    expect(imageProblem(solidPng(8000, 8000))).toContain("megapixels");
    expect(imageProblem(solidPng(20_001, 10))).toContain("pixels");
    expect(imageProblem(jpeg(30_000, 10))).toContain("pixels");
    expect(imageProblem(truncated(solidPng(40, 40)))).toContain("cut short");
    expect(imageProblem(solidPng(0, 10))).toContain("no size");
    expect(imageProblem(ascii("\u0089PNG\r\n\u001a\n tiny"))).toContain("cannot be read");
  });
});

describe("the copy of a picture a model is sent", () => {
  it("has none of what the file says about its camera, place or editor, and is still the same picture", () => {
    const png = join(solidPng(30, 20).slice(0, 33), chunk("tEXt", ascii("Comment\0SecretCameraMaker")), chunk("eXIf", ascii("GPS")), solidPng(30, 20).slice(33));
    const cleaned = withoutMetadata(png);
    expect(text(cleaned)).not.toMatch(/Secret|GPS/u);
    expect(imageInfo(cleaned)).toMatchObject({ width: 30, height: 20 });
    expect(imageProblem(cleaned)).toBeUndefined();

    // A JPEG keeps the orientation only, so it still shows upright, and keeps its picture data.
    const photo = withoutMetadata(jpeg(640, 480, 6));
    expect(text(photo)).not.toMatch(/Secret|GPS|36\.8N/u);
    expect(imageInfo(photo)).toMatchObject({ width: 640, height: 480, orientation: 6 });
    expect(text(photo)).toContain("\u0001\u0002\u0003");
    expect(imageInfo(withoutMetadata(jpeg(640, 480, 1)))?.orientation).toBeUndefined();

    const drawing = withoutMetadata(gif(12, 9));
    expect(text(drawing)).not.toContain("Secret");
    expect(imageInfo(drawing)).toMatchObject({ width: 12, height: 9 });
    expect(imageProblem(drawing)).toBeUndefined();

    const web = withoutMetadata(webp(100, 50));
    expect(text(web)).not.toMatch(/Secret|GPS/u);
    expect(imageInfo(web)).toMatchObject({ type: "webp", width: 100, height: 50 });
  });
});

describe("a call that holds a picture", () => {
  it("is found in OpenAI-style and Anthropic-style messages, and not in words", () => {
    expect(callHoldsImages({ messages: [{ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "data:..." } }] }] })).toBe(true);
    expect(callHoldsImages({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: "" } }] }] })).toBe(true);
    expect(callHoldsImages({ messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "image", source: {} }] }] }] })).toBe(true);
    expect(callHoldsImages({ messages: [{ role: "user", content: "an image of a cat" }, { role: "assistant", content: [{ type: "text", text: "image" }] }] })).toBe(false);
    // The arguments of a tool call are never a picture, whatever they say.
    expect(callHoldsImages({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: { type: "image" } }] }] })).toBe(false);
  });

  it("is replaced by words, everywhere a picture can be, and nothing else of the call changes", () => {
    const call = { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:..." } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { data: "AAAA" } }] }] }, { role: "assistant", content: [{ type: "tool_use", input: { type: "image" } }] }] };
    const words = withoutImages(call, "[gone]");
    expect(JSON.stringify(words)).not.toMatch(/image_url|AAAA|"source"/u);
    expect(words.messages[0]?.content).toEqual([{ type: "text", text: "look" }, { type: "text", text: "[gone]" }]);
    expect(words.messages[2]).toEqual(call.messages[2]);
    expect(words.model).toBe("m");
    expect(callHoldsImages(words)).toBe(false);
  });
});

describe("who is sent pictures as pictures", () => {
  it("is decided by the model first and then by the engine: a model that did not say it is never promised sight", () => {
    expect(imageDelivery(false, true)).toBe("model-does-not-say");
    expect(imageDelivery(false, false)).toBe("model-does-not-say");
    expect(imageDelivery(true, false)).toBe("engine-cannot");
    expect(imageDelivery(true, true)).toBe("pictures");
  });

  it("sends a copy of each picture within the limits, and names the reason for each other", () => {
    const given = (name: string, bytes: Uint8Array) => ({ name, digest: `sha256:${name}`, bytes });
    const withWords = chooseImages([given("a.png", solidPng(30, 20))], "model-does-not-say", 200_000);
    expect(withWords.sent).toEqual([]);
    expect(withWords.kept.get("sha256:a.png")).toContain("not declared");
    expect(chooseImages([given("a.png", solidPng(30, 20))], "engine-cannot", 200_000).kept.get("sha256:a.png")).toContain("engine cannot");

    const many = Array.from({ length: MODEL_IMAGE_COUNT + 2 }, (_, at) => given(`p${at}.png`, solidPng(30 + at, 20)));
    const chosen = chooseImages([...many, given("same.png", many[0]!.bytes), given("big.png", solidPng(9000, 100)), given("broken.png", ascii("not an image"))], "pictures", 200_000);
    expect(chosen.sent).toHaveLength(MODEL_IMAGE_COUNT);
    expect(chosen.sent[0]).toMatchObject({ name: "p0.png", mediaType: "image/png" });
    expect(chosen.kept.get("sha256:p5.png")).toContain(`only ${MODEL_IMAGE_COUNT}`);
    expect(chosen.kept.get("sha256:big.png")).toContain("8000");
    expect(chosen.kept.get("sha256:broken.png")).toContain("could not be read");
    // A window too small to hold a picture beside the words keeps it out.
    expect(chooseImages([given("a.png", solidPng(3000, 3000))], "pictures", 8192).kept.get("sha256:a.png")).toContain("window");
  });
});
