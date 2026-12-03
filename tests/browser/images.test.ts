import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, signIn, starter, test, type Stack } from "./stack";

/**
 * Images and scanned pages (docs/model.md, "Images and scanned pages"): a screenshot and a scanned PDF are attached to a goal, the agent reads their words with
 * `doc.extract` (the real script, on this host's tesseract), the page shows the picture with its words, and a model is sent the picture as a picture only when
 * its entry in brain.toml says it accepts images. The runner's fixture engine stands in for the model; what it was sent is what it reports.
 */
const model = (images: boolean): string => `name = "Starter"\npacks = ["base"]\n[limits]\nconfirm_plans = "auto"\n[[model]]\nname = "main"\nprovider = "openai-compatible"\nurl = "http://127.0.0.1:9/v1"\nmodel = "fixture-model"\n${images ? "images = true\n" : ""}`;
const shots = process.env.DOCUMENT_SHOTS ?? "test-results";
const looker = 'description = "Reads what was attached."\nengine = ["pi"]\nnative = "read"\ntools = ["doc.extract"]\n';
const read = 'title = "Read the attachments"\ndescription = "Reads a screenshot and a scan."\n'
  + '[[step]]\nid = "read"\nagent = "looker"\ngoal = """Read the receipt and the delivery note.\nFIXTURE @work tool doc.extract {"path":"/work/.workspace/documents/receipt.png"}\nFIXTURE @work tool doc.extract {"path":"/work/.workspace/documents/scan.pdf"}\nFIXTURE @work reply Scan says: %last%"""\n';
const see = 'title = "See"\ndescription = "Says what it was sent."\n[[step]]\nid = "see"\nagent = "looker"\ngoal = """Look.\nFIXTURE @work see\nFIXTURE @work reply %last%"""\n';
/** A tool that stands in the pack's doc.extract in the workspace: the pack's own script, with `/work` read as the attempt's working copy, since this runner has no sandbox. */
const wrapper = ["#!/usr/bin/env bash", "set -euo pipefail", 'export DOC_EXTRACT_ROOT="$PWD"', 'input="$(cat)"', 'printf \'%s\' "$' + '{input//\\"\\/work\\//\\"$PWD/}" | bash "$(dirname "$0")/extract.sh"', ""].join("\n");
const pack = (file: string): string => readFileSync(new URL(`../../packs/base/io.github.talelk.brain/tools/doc.extract/${file}`, import.meta.url), "utf8");

/** The pictures of the test, drawn by Pillow: a receipt, a scan (a PDF with no text layer) and a file that claims a huge picture. */
function pictures(): { receipt: Buffer; scan: Buffer; bomb: Buffer } {
  const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "brain-pictures-"));
  execFileSync("python3", ["-c", `
import struct, zlib, sys
from PIL import Image, ImageDraw, ImageFont
d = sys.argv[1]
font = ImageFont.load_default(size=40)
def page(lines):
    im = Image.new("RGB", (1000, 100 * len(lines) + 40), "white")
    draw = ImageDraw.Draw(im)
    for i, line in enumerate(lines): draw.text((30, 30 + 100 * i), line, fill="black", font=font)
    return im
page(["Invoice 4821 total 1250 EUR", "Paid on March third"]).save(d + "/receipt.png")
page(["Delivery note 77 received", "in Tunis on Friday"]).save(d + "/scan.pdf")
def chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))
open(d + "/bomb.png", "wb").write(b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 60000, 60000, 8, 0, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\\0")) + chunk(b"IEND", b""))
`, dir]);
  return { receipt: readFileSync(join(dir, "receipt.png")), scan: readFileSync(join(dir, "scan.pdf")), bomb: readFileSync(join(dir, "bomb.png")) };
}
const hasOcr = (): boolean => { try { execFileSync("tesseract", ["--version"], { stdio: "ignore" }); execFileSync("python3", ["-c", "import PIL"], { stdio: "ignore" }); return true; } catch { return false; } };

const violations = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(" | ")}`);
const scheme = (page: Page, value: "light" | "dark"): Promise<void> => page.emulateMedia({ colorScheme: value, reducedMotion: "reduce" });
const sideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);

async function setUp(stack: Stack, images: boolean): Promise<{ id: string; api: Awaited<ReturnType<Stack["setUp"]>>; workspace: Awaited<ReturnType<typeof starter>> }> {
  const api = await stack.setUp();
  const workspace = await starter(api);
  await workspace.write({
    "brain.toml": model(images), "agents/looker/agent.toml": looker, "agents/looker/prompt.md": "You read what people attached.\n", "plays/read.toml": read, "plays/see.toml": see,
    "tools/doc.extract/tool.toml": pack("tool.toml"), "tools/doc.extract/extract.sh": pack("run.sh"), "tools/doc.extract/run.sh": wrapper, "tools/doc.extract/test.sh": "#!/bin/sh\necho 'doc.extract: ok'\n",
  });
  return { id: workspace.id, api, workspace };
}
const base64 = (bytes: Buffer): string => bytes.toString("base64");

test("a screenshot and a scanned PDF are attached, read as text by the agent, and shown on the goal with the words found in them @phone", async ({ page, stack }) => {
  test.skip(!hasOcr(), "needs tesseract and Pillow on this host (CI installs them)");
  test.setTimeout(240_000);
  const files = pictures();
  const { id, api } = await setUp(stack, false);
  await scheme(page, "light");
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter?play=read`);
  const attached = page.getByTestId("attached");
  await page.getByTestId("attach-input").setInputFiles([
    { name: "receipt.png", mimeType: "image/png", buffer: files.receipt },
    { name: "scan.pdf", mimeType: "application/pdf", buffer: files.scan },
    { name: "bomb.png", mimeType: "image/png", buffer: files.bomb },
  ]);
  await expect(attached.getByTestId("attached-item")).toHaveCount(3);
  const start = page.getByRole("button", { name: "Start", exact: true });
  // A file that claims a picture of 60,000 pixels on a side is marked in the page as soon as it is added (the Governor refuses the same), and nothing can start.
  await expect(attached.getByTestId("attached-item").nth(2)).toHaveAttribute("data-state", "refused");
  await expect(attached.getByTestId("attached-item").nth(2)).toContainText("bomb.png");
  await expect(start).toBeDisabled();
  await attached.getByRole("button", { name: "Remove bomb.png" }).click();
  await expect(attached.getByTestId("attached-item")).toHaveCount(2);
  await start.click();
  await expect(page).toHaveURL(/\/w\/starter\/tasks\/t_/u);
  await expect(page.getByTestId("goal-status")).toContainText(/Done/u, { timeout: 120_000 });
  // The agent read the scan: its words, recognised page by page, are in the result.
  await expect(page.getByRole("region", { name: "Result" })).toContainText("Delivery note 77", { timeout: 30_000 });

  // The record holds what each call read: the screenshot's words, and that they were recognised.
  const goal = (await api.query("tasks.list", { workspaceId: id, rootsOnly: true, limit: 5 })).tasks[0];
  const record = await api.query("task.get", { workspaceId: id, taskId: goal?.id as string });
  const calls = record.toolCalls.filter((call) => call.tool === "doc.extract");
  expect(calls).toHaveLength(2);
  expect(calls[0]?.output).toMatchObject({ format: "image", ocr: true, text: expect.stringContaining("4821") });
  expect(calls[1]?.output).toMatchObject({ format: "pdf", ocr: true, text: expect.stringContaining("## Page 1") });

  // The page shows the picture itself, its text alternative holds the start of the words found in it, and all of them are one click away.
  const documents = page.getByTestId("goal-documents");
  await expect(documents.getByTestId("goal-document")).toHaveCount(2);
  const picture = documents.getByRole("img", { name: /receipt\.png\. Text in the picture: Invoice 4821/u });
  await expect(picture).toBeVisible();
  expect(await picture.evaluate((image: HTMLImageElement) => image.naturalWidth > 0)).toBe(true);
  const words = documents.getByTestId("goal-document-words");
  await expect(words).toHaveCount(2);
  await words.first().locator("summary").click();
  await expect(words.first()).toContainText("Invoice 4821 total 1250 EUR");
  await expect(words.first()).toContainText("can hold mistakes");
  await expect(words.last()).toContainText("Delivery note 77");
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/images-goal-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await scheme(page, "dark");
  expect(await violations(page)).toEqual([]);
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/images-goal-dark-${test.info().project.name}.png` });
  await scheme(page, "light");
  expect(await sideways(page)).toBe(false);
});

test("a model is sent a picture as a picture only when its entry says it accepts images", async ({ stack }) => {
  test.skip(!hasOcr(), "needs tesseract and Pillow on this host (CI installs them)");
  test.setTimeout(240_000);
  const files = pictures();
  const { id, api, workspace } = await setUp(stack, false);
  const run = async (): Promise<string> => {
    const { taskId } = await api.command("task.create", { workspaceId: id, play: "see", documents: [{ name: "receipt.png", content: base64(files.receipt) }] });
    for (let waited = 0; waited < 120; waited += 1) {
      const record = await api.query("task.get", { workspaceId: id, taskId, view: "summary" });
      if (record.state === "done") return record.result ?? "";
      if (record.state === "failed" || record.state === "stopped") throw new Error(`the goal ${record.state}`);
      await new Promise((done) => setTimeout(done, 1000));
    }
    throw new Error("the goal did not end");
  };
  // The model did not say it accepts images: the agent is sent none, and told which one it cannot see.
  expect(await run()).toContain("no images");
  await workspace.write({ "brain.toml": model(true) });
  const sent = await run();
  expect(sent).toMatch(/1 images: receipt\.png \(image\/png, \d+ bytes\)/u);
});

test("in Arabic the picture and its words read right to left and nothing runs off the edge", async ({ page, stack }) => {
  test.skip(!hasOcr(), "needs tesseract and Pillow on this host (CI installs them)");
  test.setTimeout(240_000);
  const files = pictures();
  const { id, api } = await setUp(stack, true);
  await scheme(page, "light");
  await signIn(page, stack);
  const { taskId } = await api.command("task.create", { workspaceId: id, play: "read", documents: [{ name: "receipt.png", content: base64(files.receipt) }, { name: "scan.pdf", content: base64(files.scan) }] });
  await page.goto(`${stack.url}/w/starter/tasks/${taskId}?lang=ar`);
  const documents = page.getByTestId("goal-documents");
  await expect(documents).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByTestId("goal-status")).toContainText(/./u, { timeout: 120_000 });
  await expect(documents.getByTestId("goal-document-words")).toHaveCount(2, { timeout: 120_000 });
  await documents.locator("summary").first().click();
  expect(await sideways(page)).toBe(false);
  await documents.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/images-goal-ar-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
});

test("Settings say, for each model, whether it accepts images, in words a person understands, and write only what was chosen @phone", async ({ page, stack }) => {
  test.setTimeout(120_000);
  const { id, api } = await setUp(stack, false);
  await scheme(page, "light");
  await signIn(page, stack);
  await page.goto(`${stack.url}/w/starter/settings/general`);
  await page.getByText(/^Models/u).first().click();
  const accepts = page.getByRole("switch", { name: "Accepts images" });
  await expect(accepts).toBeVisible();
  await expect(accepts).not.toBeChecked();
  await expect(page.getByText("Leave it off unless the model sees images")).toBeVisible();
  await page.getByText("Accepts images", { exact: true }).click();
  await expect(accepts).toBeChecked();
  await page.screenshot({ path: `${shots}/images-settings-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  expect(await sideways(page)).toBe(false);
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect(page.getByText("Saved and committed")).toBeVisible();
  expect((await api.query("file.read", { workspaceId: id, path: "brain.toml" })).content).toMatch(/images = true/u);
  // Turned off again it is not written at all: false is what a model is without the line.
  await page.getByText("Accepts images", { exact: true }).click();
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect.poll(async () => (await api.query("file.read", { workspaceId: id, path: "brain.toml" })).content).not.toMatch(/images/u);
  await scheme(page, "dark");
  await page.screenshot({ path: `${shots}/images-settings-dark-${test.info().project.name}.png` });
  expect(await violations(page)).toEqual([]);
  await page.goto(`${stack.url}/w/starter/settings/general?lang=ar`);
  // The disclosure is remembered open from before.
  const arabic = page.getByRole("switch", { name: "يقبل الصور" });
  await expect(page.getByText(/^النماذج/u).first()).toBeVisible();
  if (!(await arabic.isVisible())) await page.getByText(/^النماذج/u).first().click();
  await expect(arabic).toBeVisible();
  expect(await sideways(page)).toBe(false);
  await scheme(page, "light");
  await arabic.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/images-settings-ar-${test.info().project.name}.png` });
});
