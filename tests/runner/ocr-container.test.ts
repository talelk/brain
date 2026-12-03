import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * `doc.extract` reads pictures and scans (docs/model.md, "Images and scanned pages") in the tool sandbox image, with the container's own shape:
 * no network, a read-only root, a memory limit. It needs Docker and the image, so it runs only when the image is named:
 *
 *   docker build -f deploy/sandbox.Dockerfile -t brain-sandbox-tool-test .
 *   BRAIN_TEST_TOOL_IMAGE=brain-sandbox-tool-test pnpm exec vitest run tests/runner/ocr-container.test.ts
 *
 * The container has the limits of the tool sandbox (1 GB of memory, 64 MB of /tmp). One container makes the pictures (Pillow, the Noto fonts, arabic-reshaper, python-pptx and python-docx are in the image), runs the tool on each and prints what
 * it answered, so the many cases cost one start.
 */
const IMAGE = process.env["BRAIN_TEST_TOOL_IMAGE"];
const RUN = fileURLToPath(new URL("../../packs/base/io.github.talelk.brain/tools/doc.extract/run.sh", import.meta.url));

const DRIVER = String.raw`
import json, os, struct, subprocess, time, zlib, io
from PIL import Image, ImageDraw, ImageFont, features
import arabic_reshaper
from bidi.algorithm import get_display
from pptx import Presentation
from pptx.util import Inches
from docx import Document

W = "/work"
def font(size, arabic=False):
    return ImageFont.truetype("/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf" if arabic else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", size)

def page(lines, arabic=False, size=40, ink="black", ground="white", width=1100):
    im = Image.new("RGB", (width, 90 * len(lines) + 60), ground)
    d = ImageDraw.Draw(im)
    for i, line in enumerate(lines):
        if arabic and features.check("raqm"):
            d.text((40, 30 + 90 * i), line, fill=ink, font=font(size, arabic), direction="rtl", language="ar")
        elif arabic:
            d.text((40, 30 + 90 * i), get_display(arabic_reshaper.reshape(line)), fill=ink, font=font(size, arabic))
        else:
            d.text((40, 30 + 90 * i), line, fill=ink, font=font(size, arabic))
    return im

en = page(["Invoice 4821 total 1250 EUR", "Payment received on March third"])
fr = page(["Facture numéro 77 payée à Tunis", "Merci de votre confiance"])
ar = page(["مرحبا بكم في الشركة", "الفاتورة مدفوعة بالكامل"], arabic=True, size=56)
en.save(W + "/en.png"); fr.save(W + "/fr.jpg"); ar.save(W + "/ar.png")
for turn in (90, 180, 270):
    en.rotate(turn, expand=True, fillcolor="white").save("%s/rot%d.png" % (W, turn))
page(["Invoice 4821 total 1250 EUR"], ink=(176, 176, 176), ground=(198, 198, 198)).save(W + "/low.png")
Image.new("RGB", (500, 300), "white").save(W + "/empty.png")
en.save(W + "/scan.pdf")
en.save(W + "/scan2.pdf", save_all=True, append_images=[fr])
exif = Image.Exif(); exif[0x010F] = "SecretCameraMaker"; exif[0x8825] = {1: "N", 2: (36.0, 48.0, 0.0), 3: "E", 4: (10.0, 11.0, 0.0)}
en.save(W + "/photo.jpg", exif=exif)

prs = Presentation(); slide = prs.slides.add_slide(prs.slide_layouts[5]); slide.shapes.title.text = "Quarterly review"
slide.shapes.add_picture(W + "/en.png", Inches(1), Inches(2), width=Inches(6)); prs.save(W + "/deck.pptx")
doc = Document(); doc.add_paragraph("Body text of the report"); doc.add_picture(W + "/fr.jpg", width=Inches(5)); doc.save(W + "/report.docx")

def chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))
def png(width, height, rows=b""):
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
open(W + "/huge.png", "wb").write(png(60000, 60000))
Image.new("L", (7000, 7000), 255).save(W + "/wide.png")
Image.new("RGBA", (7000, 7000), (255, 255, 255, 0)).save(W + "/colour.png")
import zipfile
with zipfile.ZipFile(W + "/bomb.xlsx", "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("xl/workbook.xml", "<workbook/>")
    z.writestr("xl/worksheets/sheet1.xml", "<worksheet>" + "<row><c><v>1</v></c></row>" * 1_300_000 + "</worksheet>")
open(W + "/corrupt.png", "wb").write(open(W + "/en.png", "rb").read()[:300])
open(W + "/script.png", "wb").write(b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script><text>Invoice 999</text></svg>")
open(W + "/note.svg", "wb").write(b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>")

results = {}
def run(name, path, extra=None):
    started = time.time()
    r = subprocess.run(["bash", "/tools/run.sh"], input=json.dumps(dict({"path": path}, **(extra or {}))), capture_output=True, text=True)
    results[name] = {"code": r.returncode, "out": json.loads(r.stdout or "{}"), "seconds": round(time.time() - started, 1)}
for name, path in [("en", "en.png"), ("fr", "fr.jpg"), ("ar", "ar.png"), ("rot90", "rot90.png"), ("rot180", "rot180.png"), ("rot270", "rot270.png"), ("low", "low.png"), ("empty", "empty.png"),
                   ("scan", "scan.pdf"), ("scan2", "scan2.pdf"), ("gps", "photo.jpg"), ("deck", "deck.pptx"), ("report", "report.docx"),
                   ("huge", "huge.png"), ("wide", "wide.png"), ("colour", "colour.png"), ("bomb", "bomb.xlsx"), ("corrupt", "corrupt.png"), ("script", "script.png"), ("svg", "note.svg")]:
    run(name, W + "/" + path)
run("capped", W + "/en.png", {"max_chars": 10})
print(json.dumps(results))
`;

let answers: Record<string, { code: number; out: Record<string, unknown>; seconds: number }> = {};
const text = (name: string): string => String(answers[name]?.out["text"] ?? "");

describe.skipIf(!IMAGE)("doc.extract reads pictures in the tool sandbox image", () => {
  beforeAll(async () => {
    const dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "brain-ocr-"));
    writeFileSync(join(dir, "driver.py"), DRIVER);
    const { stdout } = await promisify(execFile)("docker", ["run", "--rm", "--network", "none", "--memory", "1g", "--memory-swap", "1g", "--cpus", "2", "--tmpfs", "/work:rw,size=256m,exec", "--tmpfs", "/tmp:rw,size=64m",
      "--read-only", "-v", `${RUN}:/tools/run.sh:ro`, "-v", `${join(dir, "driver.py")}:/tools/driver.py:ro`, IMAGE!, "python3", "/tools/driver.py"], { timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    answers = JSON.parse(stdout.trim().split("\n").at(-1) as string);
  }, 700_000);

  it("reads English, French and Arabic text in pictures", () => {
    expect(text("en")).toContain("4821");
    expect(text("en")).toContain("EUR");
    expect(text("fr")).toContain("payée");
    expect(text("fr")).toContain("77");
    expect(text("ar")).toContain("مرحبا");
    expect(text("ar")).toContain("الفاتورة");
    expect(answers["en"]?.out).toMatchObject({ format: "image", ocr: true, truncated: false });
  });

  it("turns a picture on its side or upside down upright, and reads a faint one", () => {
    for (const name of ["rot90", "rot180", "rot270", "low"]) expect(text(name), name).toContain("4821");
  });

  it("answers that no text was found, which is not an error, for a picture with none", () => {
    expect(answers["empty"]).toMatchObject({ code: 0, out: { text: "", note: expect.stringContaining("no text found") } });
    expect(answers["empty"]?.out["ocr"]).toBeUndefined();
  });

  it("reads a scanned PDF page by page, and the pictures inside a PowerPoint and a Word file", () => {
    expect(text("scan")).toContain("## Page 1");
    expect(text("scan")).toContain("4821");
    expect(answers["scan"]?.out).toMatchObject({ format: "pdf", pages: 1, ocr: true });
    expect(text("scan2")).toContain("## Page 2");
    expect(text("scan2")).toContain("payée");
    expect(text("deck")).toContain("Quarterly review");
    expect(text("deck")).toContain("Text in pictures (recognised):");
    expect(text("deck")).toContain("4821");
    expect(text("report")).toContain("Body text of the report");
    expect(text("report")).toContain("## Text in picture 1 (recognised)");
    expect(text("report")).toContain("77");
  });

  it("never returns what the file says about its camera or place, and cuts at max_chars", () => {
    expect(text("gps")).toContain("4821");
    const whole = JSON.stringify(answers["gps"]);
    expect(whole).not.toMatch(/SecretCameraMaker|GPS|latitude|36\.0/iu);
    expect(answers["capped"]?.out).toMatchObject({ truncated: true });
    expect(text("capped")).toHaveLength(10);
  });

  it("refuses a picture that claims a huge size, a damaged file and an SVG with script, without reading any of it", () => {
    for (const name of ["huge", "corrupt", "script"]) expect(answers[name], name).toMatchObject({ code: 2, out: { error: expect.any(String) } });
    expect(String(answers["huge"]?.out["error"])).toContain("60000 by 60000");
    expect(String(answers["corrupt"]?.out["error"])).toContain("could not be read");
    expect(String(answers["script"]?.out["error"])).toContain("could not be read");
    expect(String(answers["svg"]?.out["error"])).toContain("only .pdf");
    expect(JSON.stringify(answers["script"])).not.toContain("999");
  });

  it("refuses a large colour picture and an Office file that expands past what is read, in the limits of the tool sandbox", () => {
    expect(answers["colour"]).toMatchObject({ code: 2, out: { error: expect.stringContaining("colour picture") } });
    expect(answers["bomb"]).toMatchObject({ code: 2, out: { error: expect.stringContaining("too large") } });
    expect(answers["bomb"]?.seconds).toBeLessThan(30);
  });

  it("reads the widest picture it opens in bounded time", () => {
    expect(answers["wide"]?.code).toBe(0);
    expect(answers["wide"]?.seconds).toBeLessThan(60);
  });
});
