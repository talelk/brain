#!/usr/bin/env bash
set -euo pipefail
# Proves run.sh on temporary folders: no network and nothing outside them. It needs soffice, pdftoppm and python-pptx; where one is absent
# the check is skipped with a message (the sandbox image has them all).

here="$(cd "$(dirname "$0")" && pwd)"
for one in soffice pdftoppm pdftotext; do command -v "$one" >/dev/null || { echo "doc.pages: skipped ($one is not installed here)"; exit 0; }; done
python3 -c 'import pptx, docx' 2>/dev/null || { echo "doc.pages: skipped (python-pptx is not installed here)"; exit 0; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/work" "$tmp/out"

DOC_PAGES_WORK="$tmp/work" DOC_PAGES_OUT="$tmp/out" python3 - "$here/run.sh" "$tmp" <<'CHECKS'
import json, os, subprocess, sys
from docx import Document
from PIL import Image
from pptx import Presentation
from pptx.util import Inches, Pt

script, tmp = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

def box(slide, x, y, w, h, text, size=20):
    frame = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)).text_frame
    frame.text = text
    frame.paragraphs[0].runs[0].font.size = Pt(size)

deck = Presentation()
good = deck.slides.add_slide(deck.slide_layouts[6])
box(good, 1, 1, 6, 1, "A clear title")
box(good, 1, 3, 6, 1, "Une phrase, et [À COMPLÉTER : le prix]")
bad = deck.slides.add_slide(deck.slide_layouts[5])
box(bad, 1, 3, 6, 1, "First sentence here")
box(bad, 1, 3.03, 6, 1, "Another thing there")
box(bad, 9.4, 5, 4, 1, "Past the right edge")
box(bad, 1, 6, 6, 1, "Tiny words", 7)
Image.new("RGB", (60, 40), "red").save(tmp + "/small.png")
bad.shapes.add_picture(tmp + "/small.png", Inches(4), Inches(4.5), width=Inches(4))
deck.save(tmp + "/out/deck.pptx")
code, out = run({"source": tmp + "/out/deck.pptx"})
assert code == 0 and out["count"] == 2 and out["to_fill"] == 1 and out["clean"] is False, out
assert out["pages"] == ["/out/pages/deck/page-01.png", "/out/pages/deck/page-02.png"], out
assert os.path.getsize(tmp + "/out/pages/deck/page-02.png") > 1000
assert not [p for p in out["problems"] if p["page"] == 1], out
said = " | ".join(p["what"] for p in out["problems"] if p["page"] == 2)
for what in ("on top of each other", "past the edge", "7 points", "blurred picture", "empty placeholder"):
    assert what in said, (what, said)

# A shorter version drawn again leaves no page of the longer one.
one = Document()
one.add_heading("Offer", 1)
one.add_paragraph("مرحبا بالعالم and plain words.")
one.save(tmp + "/work/deck.docx")
code, out = run({"source": tmp + "/work/deck.docx", "folder": "pages/deck"})
assert code == 0 and out["count"] == 1 and out["clean"] is True and out["problems"] == [], out
assert sorted(os.listdir(tmp + "/out/pages/deck")) == ["page-01.png"]

from PIL import Image as Pic
code, out = run({"source": tmp + "/work/deck.docx", "folder": "pages/cut", "dpi": 160, "trim": True})
assert code == 0 and Pic.open(tmp + "/out/pages/cut/page-01.png").size[1] < 500, out

for payload in [{"source": "/etc/passwd"}, {"source": tmp + "/work/none.docx"}, {"source": tmp + "/work/deck.docx", "folder": "../x"}, {"source": tmp + "/work/deck.docx", "max_pages": 0}, {"source": tmp + "/work/deck.docx", "dpi": 900}, {"source": tmp + "/small.png"}, {}, "not json"]:
    code, out = run(payload)
    assert code == 2 and "error" in out, (payload, out)
print("doc.pages: ok")
CHECKS
