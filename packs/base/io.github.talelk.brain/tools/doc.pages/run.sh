#!/usr/bin/env bash
set -euo pipefail
# doc.pages: a Word, PowerPoint, Excel or PDF file of /work or /out becomes one PNG a page in /out, with what is wrong on the pages.
#   stdin:  {"source": "/out/offer.pptx", "folder": "pages/offer", "max_pages": 40, "dpi": 80, "trim": false}
#   stdout: {"path", "count", "pages": [...], "clean": true, "problems": [{"page", "what"}], "to_fill": n}
# LibreOffice draws the file as a PDF, pdftoppm draws its pages, and pdftotext says where each word stands: a word outside the page, words
# on top of each other, text too small for a slide and blurred pictures are found by measure, never by a model. DOC_PAGES_WORK and
# DOC_PAGES_OUT are for test.sh only: they replace /work and /out.

exec python3 -I -c '
import glob, html, json, os, re, shutil, subprocess, sys, tempfile

def fail(why):
    print(json.dumps({"error": why}))
    sys.exit(2)

try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(v, dict):
    fail("the input must be a JSON object")
work = os.path.realpath(os.environ.get("DOC_PAGES_WORK", "/work"))
out = os.path.realpath(os.environ.get("DOC_PAGES_OUT", "/out"))
source, folder, most = v.get("source"), v.get("folder"), v.get("max_pages", 40)
if not isinstance(source, str) or not source or "\x00" in source:
    fail("source must be text")
real = os.path.realpath(source)
if not any((real + "/").startswith(r + "/") for r in (work, out)):
    fail("the source must be under /work or /out")
if not os.path.isfile(real):
    fail("no such file")
stem, ext = os.path.splitext(os.path.basename(real))
ext = ext.lower()
if ext not in (".docx", ".pptx", ".xlsx", ".pdf"):
    fail("the source must be a .docx, .pptx, .xlsx or .pdf file")
if not isinstance(most, int) or isinstance(most, bool) or not 1 <= most <= 60:
    fail("max_pages must be a whole number from 1 to 60")
dpi, trim = v.get("dpi", 80), v.get("trim", False)
if not isinstance(dpi, int) or isinstance(dpi, bool) or not 40 <= dpi <= 220:
    fail("dpi must be a whole number from 40 to 220")
if not isinstance(trim, bool):
    fail("trim must be true or false")
if folder is None:
    folder = "pages/" + stem
if not isinstance(folder, str) or not folder or "\x00" in folder or folder.startswith("/") or ".." in folder.split("/") or len(folder) > 200:
    fail("folder must be a relative path inside /out, without ..")
target = os.path.join(out, folder)
os.makedirs(target, exist_ok=True)
if not (os.path.realpath(target) + "/").startswith(out + "/"):
    fail("folder must stay inside /out")

tmp = tempfile.mkdtemp()
problems = []
def found(page, what):
    if len(problems) < 60 and {"page": page, "what": what} not in problems:
        problems.append({"page": page, "what": what})
def run(cmd, what):
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=150, env={**os.environ, "HOME": tmp})
    except FileNotFoundError:
        fail(cmd[0] + " is not installed in the tool sandbox")
    except subprocess.TimeoutExpired:
        fail(what + " took too long")
    if r.returncode != 0:
        fail(what + " failed: " + r.stderr.decode("utf-8", "replace")[:300].strip())
    return r.stdout.decode("utf-8", "replace")

try:
    pdf = real
    if ext != ".pdf":
        run(["soffice", "--headless", "--norestore", "-env:UserInstallation=file://" + tmp + "/lo", "--convert-to", "pdf", "--outdir", tmp, real], "LibreOffice")
        pdf = os.path.join(tmp, stem + ".pdf")
        if not os.path.isfile(pdf):
            fail("LibreOffice could not draw the file")
    # The pages an earlier call drew here are of an earlier version of the file.
    for old in glob.glob(os.path.join(glob.escape(target), "page-*.png")):
        os.remove(old)
    run(["pdftoppm", "-png", "-r", str(dpi), "-l", str(most), pdf, os.path.join(tmp, "p")], "pdftoppm")
    drawn = sorted(glob.glob(os.path.join(glob.escape(tmp), "p-*.png")))
    pages = []
    for at, one in enumerate(drawn, 1):
        name = "page-%02d.png" % at
        if trim:
            # The white around what is drawn is cut, but for a small margin: a picture to place in a document.
            from PIL import Image, ImageChops
            whole = Image.open(one).convert("RGB")
            held = ImageChops.difference(whole, Image.new("RGB", whole.size, "white")).getbbox()
            edge = dpi // 10
            (whole.crop((max(0, held[0] - edge), max(0, held[1] - edge), min(whole.width, held[2] + edge), min(whole.height, held[3] + edge))) if held else whole).save(os.path.join(target, name), dpi=(dpi, dpi))
        else:
            shutil.copyfile(one, os.path.join(target, name))
        pages.append("/out/" + folder.strip("/") + "/" + name)

    boxes = run(["pdftotext", "-bbox", pdf, "-"], "pdftotext")
    sheets = re.findall(r"<page width=\"([\d.]+)\" height=\"([\d.]+)\">(.*?)</page>", boxes, re.S)
    everything = []
    for number, (w, h, body) in enumerate(sheets, 1):
        w, h = float(w), float(h)
        words = [(float(a), float(b), float(c), float(d), html.unescape(t)) for a, b, c, d, t in re.findall(r"<word xMin=\"(-?[\d.]+)\" yMin=\"(-?[\d.]+)\" xMax=\"(-?[\d.]+)\" yMax=\"(-?[\d.]+)\">(.*?)</word>", body, re.S)]
        everything += [t for *_, t in words]
        for a, b, c, d, t in words:
            if a < -2 or b < -2 or c > w + 2 or d > h + 2:
                found(number, "text runs off the page: " + t[:40])
        # Two words are on top of each other when the smaller one shares over a third of its area with the other.
        words.sort(key=lambda x: x[1])
        for i, (a, b, c, d, t) in enumerate(words):
            for a2, b2, c2, d2, t2 in words[i + 1:i + 400]:
                if b2 >= d:
                    break
                shared = max(0, min(c, c2) - max(a, a2)) * max(0, min(d, d2) - max(b, b2))
                least = min((c - a) * (d - b), (c2 - a2) * (d2 - b2))
                if least > 0 and shared > least * 0.35 and t != t2:
                    found(number, "words on top of each other: " + t[:30] + " / " + t2[:30])
        if ext == ".pptx" and not words:
            found(number, "a slide with no text")
    text = " ".join(everything)
    for number, (_, _, body) in enumerate(sheets, 1):
        if re.search(r"(?i)lorem|xxxx|\bTODO\b|\bTBD\b", re.sub(r"<[^>]+>", " ", body)):
            found(number, "a filler text is left (lorem, xxxx, TODO, TBD)")

    if ext == ".pptx":
        from pptx import Presentation
        from pptx.util import Pt
        deck = Presentation(real)
        width, height = deck.slide_width, deck.slide_height
        def each(shapes):
            for s in shapes:
                yield s
                if s.shape_type == 6:
                    yield from each(s.shapes)
        for number, slide in enumerate(deck.slides, 1):
            smallest = None
            for s in each(slide.shapes):
                if s.is_placeholder and s.has_text_frame and not s.text_frame.text.strip():
                    found(number, "an empty placeholder: " + s.name[:40])
                if None not in (s.left, s.top, s.width, s.height) and (s.left + s.width > width * 1.01 or s.top + s.height > height * 1.01 or s.left < -width * 0.01 or s.top < -height * 0.01) and s.has_text_frame and s.text_frame.text.strip():
                    found(number, "a text box goes past the edge of the slide: " + s.name[:40])
                if s.has_text_frame:
                    for r in (r for p in s.text_frame.paragraphs for r in p.runs):
                        if r.font.size and r.text.strip():
                            smallest = min(smallest or r.font.size, r.font.size)
                if s.shape_type == 13 and s.width:
                    # What is shown of the picture, in its own pixels: a crop shows less of it.
                    shown = s.image.size[0] * (1 - (s.crop_left or 0) - (s.crop_right or 0))
                    if s.width > width * 0.15 and s.image.content_type != "image/svg+xml" and shown / (s.width / 914400) < 90:
                        found(number, "a blurred picture (%d points per inch): %s" % (shown / (s.width / 914400), s.name[:40]))
            if smallest and smallest < Pt(10):
                found(number, "text of %g points: too small for a slide" % smallest.pt)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
if not pages:
    fail("no page was drawn")
print(json.dumps({"path": source, "count": len(sheets), "pages": pages, "clean": not problems, "problems": problems, "to_fill": len(re.findall(r"(?i)\[\s*(?:à|a)\s+compl[ée]ter|\[\s*to\s+(?:be\s+)?(?:fill|complete)", text))}, ensure_ascii=False))
'
