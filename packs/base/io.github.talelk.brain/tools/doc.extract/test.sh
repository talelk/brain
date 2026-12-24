#!/usr/bin/env bash
set -euo pipefail
# Proves run.sh without any real document service: DOCX and XLSX files are built here
# from XML, and a stub `pdftotext`, first on PATH, answers for the PDF. Text recognition is proved
# with a stub `tesseract` and `pdftoppm` the same way (what they are given and what is done with their
# answers); the real recognition, in three languages, is proved in the tool sandbox image by
# tests/runner/ocr-container.test.ts.

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin" "$tmp/work"

cat >"$tmp/bin/pdftotext" <<'STUB'
#!/usr/bin/env bash
case "$*" in *scan.pdf*) printf '\f\f' ;; *) printf 'Page one text\n\fPage two text\n\f' ;; esac
STUB
chmod +x "$tmp/bin/pdftotext"
# pdftoppm: two grey pages, drawn as the pictures `page-1.png` and `page-2.png`; the last argument names the prefix.
cat >"$tmp/bin/pdftoppm" <<'STUB'
#!/usr/bin/env bash
prefix="${@: -1}"
python3 -c "
import sys
from PIL import Image
for n in (1, 2):
    Image.new('L', (800, 1000), 255).save('%s-%d.png' % (sys.argv[1], n))
" "$prefix"
STUB
chmod +x "$tmp/bin/pdftoppm"
# tesseract: knows the three languages; orientation detection finds nothing; the words are the picture's size, so that what was read is known.
cat >"$tmp/bin/tesseract" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "--list-langs" ]; then printf 'List of available languages (4):\neng\nfra\nara\nosd\n'; exit 0; fi
case "$*" in *"--psm 0"*) echo "Too few characters" >&2; exit 1 ;; esac
python3 -c "
import sys
from PIL import Image
w, h = Image.open(sys.argv[1]).size
print('words in a picture %d by %d' % (w, h) if w != h else '')
" "$1"
STUB
chmod +x "$tmp/bin/tesseract"

DOC_EXTRACT_ROOT="$tmp/work" PATH="$tmp/bin:$PATH" python3 - "$here/run.sh" "$tmp/work" <<'CHECKS'
import json, os, subprocess, sys, zipfile

script, work = sys.argv[1], sys.argv[2]

def make(name, parts):
    with zipfile.ZipFile(os.path.join(work, name), "w") as z:
        for part, xml in parts.items():
            z.writestr(part, xml)

W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
make("a.docx", {"word/document.xml": f'<w:document {W}><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:body></w:document>'})
S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
make("b.xlsx", {
    "xl/workbook.xml": f'<workbook {S} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": f'<sst {S}><si><t>item</t></si><si><t>qty</t></si><si><t>bolt</t></si></sst>',
    "xl/worksheets/sheet1.xml": f'<worksheet {S}><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="s"><v>2</v></c><c><v>12</v></c></row></sheetData></worksheet>',
})
P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
def sp(kind, *lines):
    paras = "".join(f"<a:p><a:r><a:t>{t}</a:t></a:r></a:p>" for t in lines)
    return f'<p:sp><p:nvSpPr><p:nvPr><p:ph type="{kind}"/></p:nvPr></p:nvSpPr><p:txBody>{paras}</p:txBody></p:sp>'
table = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>item</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>qty</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>bolt</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>12</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
REL = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
make("f.pptx", {
    "ppt/presentation.xml": f'<p:presentation {P}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels": f'<Relationships {REL}><Relationship Id="rId1" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="x/slide" Target="slides/slide2.xml"/></Relationships>',
    "ppt/slides/slide1.xml": f'<p:sld {P}><p:cSld><p:spTree>{sp("title", "Second in file")}{sp("body", "only text")}</p:spTree></p:cSld></p:sld>',
    "ppt/slides/slide2.xml": f'<p:sld {P}><p:cSld><p:spTree>{sp("ctrTitle", "Quarterly review")}{sp("body", "First point", "Second point")}{sp("sldNum", "7")}{table}</p:spTree></p:cSld></p:sld>',
    "ppt/slides/_rels/slide2.xml.rels": f'<Relationships {REL}><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    "ppt/notesSlides/notesSlide1.xml": f'<p:notes {P}><p:cSld><p:spTree>{sp("body", "Say thanks")}{sp("sldNum", "2")}</p:spTree></p:cSld></p:notes>',
})
make("g.pptx", {"word/document.xml": "<x/>"})
open(os.path.join(work, "c.pdf"), "wb").write(b"%PDF-1.4")
open(os.path.join(work, "d.docx"), "wb").write(b"not a zip")
open(os.path.join(work, "e.txt"), "w").write("plain")
open(os.path.join(work, "g.svg"), "w").write("<svg><script>1</script></svg>")

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    return r.returncode, json.loads(r.stdout)

code, out = run({"path": f"{work}/a.docx"})
assert code == 0 and out["format"] == "docx" and out["text"] == "Hello world\nSecond" and out["truncated"] is False, out
code, out = run({"path": f"{work}/b.xlsx"})
assert code == 0 and out["text"] == "## Stock\nitem\tqty\nbolt\t12", out
code, out = run({"path": f"{work}/c.pdf"})
assert code == 0 and out["format"] == "pdf" and out["pages"] == 2 and out["text"] == "## Page 1\nPage one text\n\n## Page 2\nPage two text", out
code, out = run({"path": f"{work}/f.pptx"})
assert code == 0 and out["format"] == "pptx" and out["text"] == "## Slide 1: Quarterly review\nFirst point\nSecond point\nitem\tqty\nbolt\t12\nNotes:\nSay thanks\n\n## Slide 2: Second in file\nonly text", out
# Pictures need Pillow, as the tool does: where it is not installed they are not proved here (the tool sandbox image has it).
try:
    from PIL import Image
except ImportError:
    Image = None
if Image is not None:
    # Pictures: the words of a picture, an empty picture (no text found is no error), a scan with no text layer, the pictures inside an Office file, and what is refused.
    Image.new("RGB", (600, 400), "white").save(os.path.join(work, "p.png"))
    Image.new("RGB", (500, 500), "white").save(os.path.join(work, "empty.png"))
    import struct, zlib
    def png_chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    open(os.path.join(work, "huge.png"), "wb").write(b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 60000, 60000, 8, 0, 0, 0, 0)) + png_chunk(b"IDAT", zlib.compress(b"\0")) + png_chunk(b"IEND", b""))
    open(os.path.join(work, "bad.png"), "wb").write(b"<svg><script>1</script></svg>")
    open(os.path.join(work, "scan.pdf"), "wb").write(b"%PDF-1.4")
    code, out = run({"path": f"{work}/p.png"})
    assert code == 0 and out["format"] == "image" and out["ocr"] is True and out["text"] == "words in a picture 1500 by 1000", out
    code, out = run({"path": f"{work}/empty.png"})
    assert code == 0 and out["text"] == "" and "no text found" in out["note"] and "ocr" not in out, out
    code, out = run({"path": f"{work}/scan.pdf"})
    assert code == 0 and out["format"] == "pdf" and out["ocr"] is True and out["text"].startswith("## Page 1\nwords in a picture") and "## Page 2" in out["text"], out
    for name in ("huge.png", "bad.png"):
        code, out = run({"path": f"{work}/{name}"})
        assert code == 2 and "error" in out, (name, out)
    assert "60000 by 60000" in run({"path": f"{work}/huge.png"})[1]["error"]
    def with_picture(name, parts, part):
        with zipfile.ZipFile(os.path.join(work, name), "w") as z:
            for k, v in parts.items():
                z.writestr(k, v)
            buf = __import__("io").BytesIO(); Image.new("RGB", (700, 300), "white").save(buf, "PNG"); z.writestr(part, buf.getvalue() + b"\0" * 4000)
    with_picture("pic.docx", {"word/document.xml": f'<w:document {W} xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p></w:body></w:document>',
        "word/_rels/document.xml.rels": f'<Relationships {REL}><Relationship Id="rId5" Type="x/image" Target="media/image1.png"/></Relationships>'}, "word/media/image1.png")
    code, out = run({"path": f"{work}/pic.docx"})
    assert code == 0 and out["text"] == "Hello\n\n## Text in picture 1 (recognised)\nwords in a picture 1500 by 642" and out["ocr"] is True, out
    with_picture("pic.pptx", {"ppt/presentation.xml": f'<p:presentation {P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels": f'<Relationships {REL}><Relationship Id="rId1" Type="x/slide" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml": f'<p:sld {P}><p:cSld><p:spTree>{sp("title", "Chart")}</p:spTree></p:cSld></p:sld>',
        "ppt/slides/_rels/slide1.xml.rels": f'<Relationships {REL}><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>'}, "ppt/media/image1.png")
    code, out = run({"path": f"{work}/pic.pptx"})
    assert code == 0 and out["text"] == "## Slide 1: Chart\nText in pictures (recognised):\nwords in a picture 1500 by 642", out
# A long document is given whole, and one longer than an answer may be says how much of it is there.
def book(name, line, count):
    make(name, {"word/document.xml": f'<w:document {W}><w:body>' + f"<w:p><w:r><w:t>{line}</w:t></w:r></w:p>" * count + "</w:body></w:document>"})
book("long.docx", "The bidder shall say how.", 10_000)
code, out = run({"path": f"{work}/long.docx"})
assert code == 0 and out["text"].count("shall") == 10_000 and out["truncated"] is False and list(out)[-1] == "text", (code, str(out)[:300])
book("longer.docx", "يجب على العارض أن يبيّن الطريقة", 40_000)
code, out = run({"path": f"{work}/longer.docx"})
assert code == 0 and out["truncated"] is True and "only the first %d of" % len(out["text"]) in out["note"] and len(json.dumps(out, ensure_ascii=False).encode()) < 1_000_000, (code, str(out)[:300])

for payload in [
    {"path": f"{work}/d.docx"},          # not a zip
    {"path": f"{work}/g.pptx"},          # a zip without a presentation
    {"path": f"{work}/e.txt"},           # unsupported type
    {"path": f"{work}/g.svg"},           # an SVG is not read
    {"path": f"{work}/missing.pdf"},
    {"path": "/etc/passwd"},             # outside /work
    {"path": f"{work}/../a.docx"},
    {"path": 7},
    {},
    "not json",
]:
    code, out = run(payload)
    assert code == 2 and "error" in out, (payload, out)

print("doc.extract: ok")
CHECKS
