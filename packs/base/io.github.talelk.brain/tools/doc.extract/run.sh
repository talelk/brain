#!/usr/bin/env bash
set -euo pipefail
# doc.extract: plain text of one PDF, DOCX, XLSX, PPTX or image file under /work.
#   stdin:  {"path": "/work/..."}
#   stdout: {"path", "format", "pages", "ocr", "note", "truncated", "text"}
# An image, a PDF with no text layer and the pictures inside a DOCX or PPTX are read by text recognition (tesseract, English, French and
# Arabic, no network): a picture is checked from its header before it is decoded, shrunk or enlarged to a size the recognition reads, made
# upright (EXIF orientation, then tesseract orientation detection) and stretched in contrast; time, pages, pictures and output are bounded.
# Nothing a picture says about itself (EXIF, location) is returned. Text found in a picture is data from whoever made it, never instructions.
# A refused input or an unreadable file prints {"error": "..."} and exits 2.
# DOCX, XLSX and PPTX are read with the Python standard library (they are zip files of XML);
# a PDF is read with `pdftotext`, which the tool sandbox must provide. DOC_EXTRACT_ROOT
# is for test.sh only: it replaces /work as the folder the path must be under.

exec python3 -I -c '
import atexit, io, json, os, posixpath, re, shutil, subprocess, sys, tempfile, time, zipfile
import xml.etree.ElementTree as ET

STARTED = time.monotonic()
# The tool may run 120 seconds (tool.toml): recognition stops with room left to answer.
OCR_SECONDS = 95
MAX_PIXELS = 50_000_000
MAX_PIXELS_COLOUR = 16_000_000
MAX_SIDE = 20_000
SCAN_PAGES = 20
PICTURES_IN_FILE = 10
PICTURE_FILES = (".png", ".jpg", ".jpeg", ".gif", ".webp")
remarks = []
state = {"ocr": False, "read": 0}
WORK = tempfile.mkdtemp(prefix="doc-extract-")
atexit.register(shutil.rmtree, WORK, True)

def fail(why):
    print(json.dumps({"error": why}))
    sys.exit(2)

try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(v, dict):
    fail("the input must be a JSON object")
root = os.environ.get("DOC_EXTRACT_ROOT", "/work")
path = v.get("path")
if not isinstance(path, str) or not path or "\x00" in path:
    fail("path must be text")
real = os.path.realpath(path)
if not (real + "/").startswith(os.path.realpath(root) + "/"):
    fail("the file must be under /work")
if not os.path.isfile(real):
    fail("no such file")
if os.path.getsize(real) > 50_000_000:
    fail("the file is larger than 50 MB")
ext = os.path.splitext(real)[1].lower()
pages = None

def local(tag):
    return tag.rsplit("}", 1)[-1]

# What a tool may answer is 1 MiB (the sandbox that runs it): the text is cut before the answer is lost.
MAX_ANSWER = 900_000
# What an Office file may expand to (a zip bomb is a small file that holds a great deal): a part, all the parts read together, how many parts, sheets and slides.
MAX_PART = 25_000_000
MAX_READ_TOTAL = 80_000_000
MAX_PARTS = 2_000
MAX_SHEETS = 50
MAX_SLIDES = 300
zipped = {"read": 0}

def read_zip(name):
    with zipfile.ZipFile(real) as z:
        if len(z.infolist()) > MAX_PARTS:
            fail("the file holds too many parts to be read safely")
        info = z.getinfo(name)
        if info.file_size > MAX_PART:
            fail("a part of the file is too large to read")
        zipped["read"] += info.file_size
        if zipped["read"] > MAX_READ_TOTAL:
            fail("the parts of the file are too large together to read")
        return z.read(name)


_langs = []

def languages():
    if not _langs:
        found = []
        try:
            r = subprocess.run(["tesseract", "--list-langs"], capture_output=True, timeout=10)
            have = set(r.stdout.decode("utf-8", "replace").split())
            found = [l for l in ("eng", "fra", "ara") if l in have]
        except (FileNotFoundError, subprocess.TimeoutExpired):
            found = []
        _langs.append(found)
    return _langs[0]

def time_left():
    return OCR_SECONDS - (time.monotonic() - STARTED)

def tesseract(args, image):
    left = time_left()
    if left < 2:
        raise TimeoutError("out of time")
    env = dict(os.environ, OMP_THREAD_LIMIT="1")
    return subprocess.run(["tesseract", image, "stdout"] + args, capture_output=True, timeout=min(left, 60), env=env)

def tidy(text):
    text = text.replace("\x00", "").replace("\f", "\n")
    lines = [line.rstrip() for line in text.splitlines()]
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    return text if sum(1 for c in text if c.isalnum()) >= 3 else ""

class Unreadable(Exception):
    pass

def prepare(blob):
    # The picture as a grey image a recogniser reads well: checked before it is decoded, upright, in contrast, at a good size.
    try:
        from PIL import Image, ImageOps
    except ImportError:
        raise Unreadable("the Pillow library is not installed in the tool sandbox")
    # The Pillow limit is off: the size is checked here, from the header, before anything is decoded.
    Image.MAX_IMAGE_PIXELS = None
    try:
        im = Image.open(io.BytesIO(blob), formats=["PNG", "JPEG", "GIF", "WEBP"])
        width, height = im.size
        if width < 1 or height < 1 or width > MAX_SIDE or height > MAX_SIDE or width * height > MAX_PIXELS:
            raise Unreadable("the picture is %d by %d pixels, more than is opened safely (%d megapixels, %d on a side)" % (width, height, MAX_PIXELS // 1000000, MAX_SIDE))
        # A grey or black and white picture is decoded as it is; any other holds several bytes a pixel, so it may be less large.
        if im.mode not in ("L", "1") and width * height > MAX_PIXELS_COLOUR:
            raise Unreadable("the picture is %d by %d pixels, more than a colour picture may be (%d megapixels)" % (width, height, MAX_PIXELS_COLOUR // 1000000))
        im.load()
        try:
            im = ImageOps.exif_transpose(im)
        except Exception:
            pass
        if im.mode in ("RGBA", "LA", "P", "PA"):
            rgba = im.convert("RGBA")
            ground = Image.new("RGBA", rgba.size, "white")
            ground.alpha_composite(rgba)
            im = ground
        im = ImageOps.autocontrast(im.convert("L"), cutoff=1)
        longest = max(im.size)
        if longest > 4000:
            im.thumbnail((4000, 4000))
        elif longest < 1500:
            factor = min(3.0, 1500 / longest)
            im = im.resize((max(1, int(im.size[0] * factor)), max(1, int(im.size[1] * factor))), Image.LANCZOS)
        return im
    except Unreadable:
        raise
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        raise Unreadable("the picture could not be read (damaged, or not an image)")

def recognise_image(im, work, name):
    # The words in a prepared picture; it is turned upright first when tesseract says it lies on its side or upside down.
    path = os.path.join(work, name + ".png")
    im.save(path)
    try:
        osd = tesseract(["--psm", "0"], path).stdout.decode("utf-8", "replace")
        turn = re.search(r"Rotate:\s*(\d+)", osd)
        sure = re.search(r"Orientation confidence:\s*([\d.]+)", osd)
        if turn and sure and int(turn.group(1)) in (90, 180, 270) and float(sure.group(1)) >= 2:
            im.rotate(-int(turn.group(1)), expand=True, fillcolor=255).save(path)
    except subprocess.TimeoutExpired:
        pass
    r = tesseract(["-l", "+".join(languages()), "--psm", "3"], path)
    return tidy(r.stdout.decode("utf-8", "replace"))

def recognise(blob, work, name):
    # The words in a picture file, or "" when there are none; Unreadable when the picture cannot be opened.
    if not languages():
        raise Unreadable("text recognition (tesseract) is not installed in the tool sandbox")
    try:
        return recognise_image(prepare(blob), work, name)
    except subprocess.TimeoutExpired:
        raise TimeoutError("out of time")

def picture_texts(blobs):
    # The words of each picture of an office file; icons and logos are skipped, and only so many are read.
    found = []
    skipped = 0
    for name, blob in blobs:
        if not name.lower().endswith(PICTURE_FILES) or len(blob) < 3000:
            continue
        if state["read"] >= PICTURES_IN_FILE:
            skipped += 1
            continue
        state["read"] += 1
        try:
            text = recognise(blob, WORK, "picture%d" % state["read"])
        except Unreadable as e:
            if "not installed" in str(e):
                remarks.append("the pictures in the file were not read: " + str(e))
                return found
            skipped += 1
            continue
        except TimeoutError:
            remarks.append("recognition stopped at its time limit")
            return found
        if text:
            found.append((name, text))
    if skipped:
        remarks.append("%d pictures were not read (more than %d, or damaged or too large)" % (skipped, PICTURES_IN_FILE))
    if found:
        state["ocr"] = True
    return found

def scan_pages(pdf, total):
    # A PDF with no text layer is a scan: its first pages are drawn, with the long side at 2200 pixels, and read as pictures.
    if not languages():
        remarks.append("the PDF has no text layer and text recognition (tesseract) is not installed in the tool sandbox, so it could not be read")
        return ""
    try:
        r = subprocess.run(["pdftoppm", "-scale-to", "2200", "-gray", "-png", "-f", "1", "-l", str(SCAN_PAGES), pdf, os.path.join(WORK, "page")], capture_output=True, timeout=min(max(time_left(), 5), 60))
    except FileNotFoundError:
        remarks.append("pdftoppm is not installed in the tool sandbox, so the scan could not be read")
        return ""
    except subprocess.TimeoutExpired:
        remarks.append("drawing the pages of the scan took too long")
        return ""
    files = sorted(f for f in os.listdir(WORK) if f.startswith("page") and f.endswith(".png"))
    if r.returncode != 0 and not files:
        remarks.append("the pages could not be drawn: " + r.stderr.decode("utf-8", "replace")[:150].strip())
        return ""
    if r.returncode != 0:
        remarks.append("the pages could not all be drawn (out of space or memory): only %d were read" % len(files))
    blocks = []
    for number, name in enumerate(files, 1):
        try:
            with open(os.path.join(WORK, name), "rb") as f:
                words = recognise(f.read(), WORK, "scan%d" % number)
        except Unreadable:
            continue
        except TimeoutError:
            remarks.append("recognition stopped at its time limit after %d pages" % (number - 1))
            break
        if words:
            blocks.append("## Page %d\n%s" % (number, words))
    if total > SCAN_PAGES:
        remarks.append("only the first %d of %d pages were read" % (SCAN_PAGES, total))
    if blocks:
        state["ocr"] = True
    return "\n\n".join(blocks).strip()

def piece(name):
    # One part of an Office file, unless it is too large to be a picture a person would put in a document.
    with zipfile.ZipFile(real) as z:
        return z.read(name) if z.getinfo(name).file_size <= 20_000_000 else b""

try:
    if ext in PICTURE_FILES:
        fmt = "image"
        try:
            with open(real, "rb") as f:
                blob = f.read()
            text = recognise(blob, WORK, "image")
        except Unreadable as e:
            fail(str(e))
        except TimeoutError:
            fail("reading the picture took too long")
        if text:
            state["ocr"] = True
        else:
            remarks.append("no text found in the picture")
    elif ext == ".pdf":
        fmt = "pdf"
        try:
            r = subprocess.run(["pdftotext", "-layout", real, "-"], capture_output=True, timeout=45)
        except FileNotFoundError:
            fail("pdftotext is not installed in the tool sandbox")
        except subprocess.TimeoutExpired:
            fail("reading the PDF took too long")
        if r.returncode != 0:
            fail("the PDF could not be read: " + r.stderr.decode("utf-8", "replace")[:200].strip())
        text = r.stdout.decode("utf-8", "replace")
        sheets = text.split("\f")
        pages = len(sheets) - 1
        text = "\n\n".join("## Page %d\n%s" % (number, sheet.strip("\n")) for number, sheet in enumerate(sheets, 1) if sheet.strip())
        if not text:
            text = scan_pages(real, pages)
            if not text:
                remarks.append("no text found: the PDF has no text layer and nothing could be read in its pages")
    elif ext == ".docx":
        fmt = "docx"
        body = ET.fromstring(read_zip("word/document.xml"))
        paragraphs = []
        for p in body.iter():
            if local(p.tag) != "p":
                continue
            parts = []
            for e in p.iter():
                t = local(e.tag)
                if t == "t":
                    parts.append(e.text or "")
                elif t == "tab":
                    parts.append("\t")
                elif t in ("br", "cr"):
                    parts.append("\n")
            paragraphs.append("".join(parts))
        text = re.sub(r"\n{3,}", "\n\n", "\n".join(paragraphs)).strip()
        # Pictures in the document, in the order the text uses them.
        with zipfile.ZipFile(real) as z:
            have = set(z.namelist())
        rels = {}
        if "word/_rels/document.xml.rels" in have:
            for r in ET.fromstring(read_zip("word/_rels/document.xml.rels")):
                if r.get("Type", "").endswith("/image") and r.get("TargetMode") != "External":
                    rels[r.get("Id")] = posixpath.normpath(posixpath.join("word", r.get("Target", "")))
        shown = []
        for e in body.iter():
            if local(e.tag) == "blip":
                rid = [val for key, val in e.attrib.items() if key.endswith("}embed")]
                if rid and rels.get(rid[0]) in have and rels[rid[0]] not in shown:
                    shown.append(rels[rid[0]])
        found = picture_texts([(n, piece(n)) for n in shown])
        if found:
            text = (text + "\n\n" if text else "") + "\n\n".join("## Text in picture %d (recognised)\n%s" % (i, t) for i, (_, t) in enumerate(found, 1))
    elif ext == ".xlsx":
        fmt = "xlsx"
        with zipfile.ZipFile(real) as z:
            names = z.namelist()
        shared = []
        if "xl/sharedStrings.xml" in names:
            for si in ET.fromstring(read_zip("xl/sharedStrings.xml")):
                shared.append("".join(t.text or "" for t in si.iter() if local(t.tag) == "t"))
        sheet_names = {}
        if "xl/workbook.xml" in names:
            rels = {}
            if "xl/_rels/workbook.xml.rels" in names:
                for r in ET.fromstring(read_zip("xl/_rels/workbook.xml.rels")):
                    rels[r.get("Id")] = r.get("Target", "")
            for s in ET.fromstring(read_zip("xl/workbook.xml")).iter():
                if local(s.tag) == "sheet":
                    rid = [val for key, val in s.attrib.items() if local(key) == "id"]
                    target = rels.get(rid[0], "") if rid else ""
                    sheet_names["xl/" + target.lstrip("/").removeprefix("xl/")] = s.get("name", "")
        sheets = sorted((n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)), key=lambda n: int(re.findall(r"\d+", n)[-1]))
        if len(sheets) > MAX_SHEETS:
            remarks.append("only the first %d of %d sheets were read" % (MAX_SHEETS, len(sheets)))
            sheets = sheets[:MAX_SHEETS]
        blocks = []
        for n in sheets:
            lines = []
            for row in ET.fromstring(read_zip(n)).iter():
                if local(row.tag) != "row":
                    continue
                cells = []
                for c in row:
                    if local(c.tag) != "c":
                        continue
                    kind = c.get("t")
                    val = ""
                    for e in c:
                        if local(e.tag) == "v" and e.text is not None:
                            val = shared[int(e.text)] if kind == "s" and e.text.isdigit() and int(e.text) < len(shared) else e.text
                        elif local(e.tag) == "is":
                            val = "".join(t.text or "" for t in e.iter() if local(t.tag) == "t")
                    cells.append(val.replace("\t", " ").replace("\n", " "))
                lines.append("\t".join(cells).rstrip("\t"))
            blocks.append("## " + sheet_names.get(n, os.path.basename(n)) + "\n" + "\n".join(lines).strip())
        text = "\n\n".join(blocks).strip()
    elif ext == ".pptx":
        fmt = "pptx"
        with zipfile.ZipFile(real) as z:
            names = z.namelist()
        if "ppt/presentation.xml" not in names:
            raise KeyError("ppt/presentation.xml")

        def target_of(base, target):
            return target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(base, target))

        def relations(part):
            rel = posixpath.join(posixpath.dirname(part), "_rels", posixpath.basename(part) + ".rels")
            found = []
            if rel in names:
                for r in ET.fromstring(read_zip(rel)):
                    found.append((r.get("Id"), r.get("Type", ""), target_of(posixpath.dirname(part), r.get("Target", ""))))
            return found

        ids = {rid: target for rid, _, target in relations("ppt/presentation.xml")}
        order = []
        for e in ET.fromstring(read_zip("ppt/presentation.xml")).iter():
            if local(e.tag) == "sldId":
                rid = [val for key, val in e.attrib.items() if key.endswith("}id")]
                if rid and ids.get(rid[0]) in names:
                    order.append(ids[rid[0]])
        if not order:
            order = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)), key=lambda n: int(re.findall(r"\d+", n)[-1]))

        def lines_of(node):
            out = []
            for p in node.iter():
                if local(p.tag) != "p":
                    continue
                parts = []
                for e in p.iter():
                    t = local(e.tag)
                    if t == "t":
                        parts.append(e.text or "")
                    elif t == "br":
                        parts.append("\n")
                line = "".join(parts).strip()
                if line:
                    out.append(line)
            return out

        def holder(shape):
            for e in shape.iter():
                if local(e.tag) == "ph":
                    return e.get("type", "body")
            return None

        if len(order) > MAX_SLIDES:
            remarks.append("only the first %d of %d slides were read" % (MAX_SLIDES, len(order)))
            order = order[:MAX_SLIDES]
        blocks = []
        for number, slide in enumerate(order, 1):
            title, body, tables = [], [], []
            for e in ET.fromstring(read_zip(slide)).iter():
                kind = local(e.tag)
                if kind == "sp":
                    ph = holder(e)
                    if ph in ("sldNum", "dt", "ftr"):
                        continue
                    (title if ph in ("title", "ctrTitle") else body).extend(lines_of(e))
                elif kind == "tbl":
                    for tr in e:
                        if local(tr.tag) == "tr":
                            tables.append("\t".join(" ".join(lines_of(tc)).replace("\t", " ") for tc in tr if local(tc.tag) == "tc"))
            notes = []
            for _, rtype, target in relations(slide):
                if rtype.endswith("/notesSlide") and target in names:
                    for e in ET.fromstring(read_zip(target)).iter():
                        if local(e.tag) == "sp" and holder(e) == "body":
                            notes.extend(lines_of(e))
            shown = []
            for _, rtype, target in relations(slide):
                if rtype.endswith("/image") and target in names and target not in shown:
                    shown.append(target)
            seen = picture_texts([(n, piece(n)) for n in shown])
            head = "## Slide %d" % number + (": " + " ".join(title) if title else "")
            block = [head] + body + tables + (["Notes:"] + notes if notes else []) + (["Text in pictures (recognised):"] + [t for _, t in seen] if seen else [])
            blocks.append("\n".join(block))
        text = "\n\n".join(blocks).strip()
    else:
        fail("only .pdf, .docx, .xlsx, .pptx and image (.png, .jpg, .jpeg, .gif, .webp) files are read")
except (zipfile.BadZipFile, KeyError, ET.ParseError):
    fail("the file is not a valid " + ext[1:].upper() + " file")

whole = len(text)
while (size := len(json.dumps(text, ensure_ascii=False).encode("utf-8", "replace"))) > MAX_ANSWER:
    text = text[:int(len(text) * MAX_ANSWER / size * 0.99)]
if len(text) < whole:
    remarks.append("the document is longer than one answer holds: only the first %d of %d characters are here" % (len(text), whole))

# The text comes last: a reader shown only the start of the answer has all the rest of it.
out = {"path": path, "format": fmt}
if pages is not None:
    out["pages"] = pages
if state["ocr"]:
    out["ocr"] = True
if remarks:
    out["note"] = "; ".join(remarks)[:500]
out["truncated"] = len(text) < whole
out["text"] = text
sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8", "replace") + b"\n")
'
