import type { JobOffer } from "@brain/contracts";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrolRunner, modelTokenOf, type Driver } from "./driver";
import { createHarness, type Harness } from "./harness";
import { makeWorkspace, pass, testClock } from "./work";
import { fileResponse } from "../../apps/governor/src/trust/artifacts";
import { solidPng, truncated } from "../unit/images-fixtures";

/**
 * Images and scanned pages (docs/model.md, "Images and scanned pages"): a model is offered as one that accepts images only when its entry says so, the
 * gateway never sends a call that holds a picture to a model that did not say it, and a hostile picture is refused when it is attached.
 */
const PACKS = fileURLToPath(new URL("../../packs", import.meta.url));
const clock = testClock();
const upstream: string[] = [];
/** What each model server was sent, by address. */
const sent = new Map<string, string>();
let harness: Harness;
let driver: Driver;

const model = (name: string, images: boolean | undefined): string => `[[model]]\nname = "${name}"\nprovider = "openai-compatible"\nurl = "https://${name}.example/v1"\nmodel = "${name}"\n${images === undefined ? "" : `images = ${images}\n`}`;
const job = 'title = "Job"\n[[step]]\nid = "do"\nagent = "dev"\ngoal = "Do the work."\n';
const call = async (token: string, content: unknown): Promise<{ status: number; message: string }> => {
  const response = await harness.anonymous.fetch("/model/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [{ role: "user", content }] }) });
  const body = (await response.json()) as { error?: { message?: string } };
  return { status: response.status, message: body.error?.message ?? "" };
};
const SEEN = [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }];

beforeAll(async () => {
  harness = await createHarness({ clock, packsDir: PACKS, fetch: (input, init) => { upstream.push(String(input)); sent.set(String(input), String(init?.body ?? "")); return Promise.resolve(Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } })); } });
  driver = await enrolRunner(harness, { checker: () => pass(), dev: () => "Done." });
});
afterAll(() => harness.close());

const claim = async (): Promise<JobOffer> => {
  const offer = await driver.claim();
  if (!offer) throw new Error("nothing to claim");
  await driver.ack(offer);
  return offer;
};

describe("a model that accepts images", () => {
  it("is offered with its declaration, and a call that holds a picture is tried on a model that made it first, whatever the order", async () => {
    const brain = `${model("plain", undefined)}${model("sees", true)}${model("blind", false)}`;
    const { workspaceId } = await makeWorkspace(harness, "Pictures", { packs: ["base"], agents: { dev: {} }, plays: { job }, brain });
    await harness.admin.command("task.create", { workspaceId, play: "job" });
    const offer = await claim();
    // The first model of the API is the route; it did not say it takes images.
    expect(offer.model.routes[0]).toMatchObject({ route: "plain", images: false });
    const token = await modelTokenOf(driver, offer);
    upstream.length = 0;
    expect((await call(token, "words only")).status).toBe(200);
    expect(upstream).toEqual(["https://plain.example/v1/chat/completions"]);
    upstream.length = 0;
    expect((await call(token, SEEN)).status).toBe(200);
    expect(upstream).toEqual(["https://sees.example/v1/chat/completions"]);
    expect(sent.get("https://sees.example/v1/chat/completions")).toContain("image_url");
  });

  it("is never assumed: with none that says it, a call that holds a picture goes on with words in the picture's place, and no model is sent the picture", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Blind", { packs: ["base"], agents: { dev: {} }, plays: { job }, brain: `${model("plain", undefined)}${model("blind", false)}` });
    await harness.admin.command("task.create", { workspaceId, play: "job" });
    const offer = await claim();
    const token = await modelTokenOf(driver, offer);
    upstream.length = 0;
    // An engine's own tool read an image file: a picture in a tool result, in either API's form. The conversation is not failed for it.
    const anthropic = [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }];
    for (const content of [SEEN, anthropic]) {
      upstream.length = 0;
      expect((await call(token, content)).status).toBe(200);
      expect(upstream).toEqual(["https://plain.example/v1/chat/completions"]);
      const body = sent.get("https://plain.example/v1/chat/completions") ?? "";
      expect(body).not.toMatch(/image_url|"image"|base64|AAAA/u);
      expect(body).toContain("A picture was here");
    }
  });
});

describe("a hostile picture", () => {
  it("is refused when it is attached, naming the file, and nothing is stored or started", async () => {
    const { workspaceId } = await makeWorkspace(harness, "Hostile", { packs: ["base"], agents: { dev: {} }, plays: { job }, brain: model("plain", undefined) });
    const member = await harness.member(workspaceId, "mia@example.com", "member");
    const stored = async (): Promise<number> => (await harness.admin.query("workspace.files", { workspaceId })).files.filter((file) => file.path.startsWith("attached/")).length;
    const goals = async (): Promise<number> => (await member.query("tasks.list", { workspaceId, rootsOnly: true, limit: 100 })).tasks.length;
    const refuse = (name: string, bytes: Uint8Array | string) => member.command("task.create", { workspaceId, goal: "Look", documents: [{ name, content: Buffer.from(bytes).toString("base64") }] });
    const before = [await stored(), await goals()];
    // A small file that claims a picture of 60,000 pixels on a side (a decompression bomb), a file cut short, an SVG with script under every image name, and one that is not an image.
    await expect(refuse("bomb.png", solidPng(60_000, 60_000))).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("bomb.png") });
    await expect(refuse("cut.png", truncated(solidPng(40, 40)))).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("cut.png") });
    await expect(refuse("script.png", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(refuse("script.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(refuse("no.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0x00]))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect([await stored(), await goals()]).toEqual(before);
    // The same file at a sane size is taken.
    await expect(refuse("fine.png", solidPng(40, 40))).resolves.toBeTruthy();
  });
});

describe("an image an agent saved", () => {
  it("is never served as a page: an SVG with script is an image under a sandbox that runs nothing, and nothing is sniffed", () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    for (const view of [true, false]) {
      const response = fileResponse(svg, "drawing.svg", view);
      expect(response.headers.get("content-security-policy")).toBe("sandbox");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toContain(view ? "inline" : "attachment");
    }
    // A markup file under an image's name is served as the image type, never as HTML.
    expect(fileResponse(svg, "photo.png", true).headers.get("content-type")).toBe("image/png");
  });
});
