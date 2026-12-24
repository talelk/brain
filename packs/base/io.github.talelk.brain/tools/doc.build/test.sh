#!/usr/bin/env bash
set -euo pipefail
# Proves run.sh on temporary folders: no network and nothing outside them. It needs pandoc and python-docx
# and, for the PDF, soffice; where one is absent the check is skipped with a message (the sandbox image has them all).

here="$(cd "$(dirname "$0")" && pwd)"
if ! command -v pandoc >/dev/null; then echo "doc.build: skipped (pandoc is not installed here)"; exit 0; fi
python3 -c 'import docx' 2>/dev/null || { echo "doc.build: skipped (python-docx is not installed here)"; exit 0; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/work" "$tmp/out"
printf '# Report\n\n## First\n\n- one\n- two\n\n## Second\n\nمرحبا بالعالم\n' >"$tmp/work/a.md"

DOC_BUILD_WORK="$tmp/work" DOC_BUILD_OUT="$tmp/out" HAVE_SOFFICE="$(command -v soffice || true)" python3 - "$here/run.sh" "$tmp" <<'CHECKS'
import json, os, subprocess, sys, zipfile

script, tmp = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout.strip(), r.stderr[-1500:]
    return r.returncode, json.loads(r.stdout)

src = tmp + "/work/a.md"
code, out = run({"source": src, "format": "docx", "name": "sub/dir/a.docx"})
assert code == 0 and out["path"] == "/out/sub/dir/a.docx" and zipfile.is_zipfile(tmp + "/out/sub/dir/a.docx"), out
code, out = run({"source": src, "format": "html", "title": "T"})
assert code == 0 and "<li>" in open(tmp + "/out/a.html", encoding="utf-8").read(), out
if os.environ.get("HAVE_SOFFICE"):
    code, out = run({"source": src, "format": "pdf"})
    assert code == 0 and open(tmp + "/out/a.pdf", "rb").read(5) == b"%PDF-", out

# A document to send: tables with a header, the contents with their pages, and the template's own header and margins.
from docx import Document
from docx.shared import Cm
house = Document()
house.sections[0].left_margin = Cm(4)
house.sections[0].header.paragraphs[0].text = "HOUSE HEADER"
house.save(tmp + "/work/house.docx")
long = tmp + "/work/long.md"
open(long, "w", encoding="utf-8").write("# Le contexte\n\n" + "Une phrase de la réponse. " * 700 + "\n\n# Les coûts\n\n| Poste | Jours |\n|---|---|\n| Étude | 12 |\n\nFin de la réponse et des annexes.\n")
if os.environ.get("HAVE_SOFFICE"):
    code, out = run({"source": long, "format": "docx", "template": tmp + "/work/house.docx", "toc": True})
    assert code == 0, out
    made = Document(tmp + "/out/long.docx")
    said = [p.text for p in made.paragraphs]
    assert "Table des matières" in said and "Le contexte\t2" in said, said[:6]
    assert int(next(t for t in said if t.startswith("Les coûts\t")).split("\t")[1]) > 2, said[:6]
    assert made.sections[0].header.paragraphs[0].text == "HOUSE HEADER" and abs(made.sections[0].left_margin - Cm(4)) < 2000
    assert "tblHeader" in made.tables[0].rows[0]._tr.xml and "w:shd" in made.tables[0].rows[0]._tr.xml
# A letterhead without the styles pandoc writes with, with a foot of its own: the styles are added, the page is numbered under the foot, a code stays on one line.
bare = Document()
for name in [x.style_id for x in bare.styles if x.name in ("Body Text", "Table Grid", "Normal Table")]:
    one = next(x for x in bare.styles if x.style_id == name)
    one.element.getparent().remove(one.element)
bare.sections[0].footer.paragraphs[0].text = "HOUSE FOOT"
bare.save(tmp + "/work/bare.docx")
open(tmp + "/work/codes.md", "w", encoding="utf-8").write("# A\n\nText.\n\n| Code | Need | State |\n|---|---|---|\n| FON-001 | " + "A long need, said in full. " * 8 + "| Required |\n")
code, out = run({"source": tmp + "/work/codes.md", "format": "docx", "template": tmp + "/work/bare.docx"})
assert code == 0, out
made = Document(tmp + "/out/codes.docx")
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
known = {x.get(W + "styleId") for x in made.styles.element.iter(W + "style")}
used = {x.get(W + "val") for tag in ("pStyle", "tblStyle", "rStyle") for x in made.element.iter(W + tag)}
assert used <= known, used - known
foot = made.sections[0].footer
assert foot.paragraphs[0].text == "HOUSE FOOT" and "PAGE" in foot._element.xml and made.sections[0].bottom_margin > bare.sections[0].bottom_margin
grid = [int(x.get(W + "w")) for x in made.tables[0]._tbl.tblGrid]
assert grid[1] > 2 * grid[0] and grid[0] >= 3 * 150 + 4 * 110 + 260, grid
order = [x.tag.split("}")[1] for x in made.tables[0]._tbl.tblPr]
assert order.index("tblBorders") < order.index("tblLook"), order
# Amounts are aligned on their last digit and never cut by the end of a line; the text column takes the room that is left, and a date is no amount.
open(tmp + "/work/amounts.md", "w", encoding="utf-8").write("# A\n\nA total of 1 143 643 890 TND, 86,4 % of it on one line.\n\n| Buyer | Awards in all | Value (TND) | Share | First |\n|---|---|---|---|---|\n| Ministry C | 283–304 | 23 957 323 | 15,4 % | 2025-01-03 |\n| Office A | 304 | 24 348 477 | – | 2025-01-02 |\n\nAfter the table.\n")
code, out = run({"source": tmp + "/work/amounts.md", "format": "docx"})
assert code == 0, out
made = Document(tmp + "/out/amounts.docx")
assert any("1\u00a0143\u00a0643\u00a0890 TND, 86,4\u00a0%" in p.text for p in made.paragraphs), [p.text for p in made.paragraphs]
for row in made.tables[0].rows:
    assert [str(cell.paragraphs[0].alignment).startswith("RIGHT") for cell in row.cells] == [False, True, True, True, False], row._tr.xml
assert made.tables[0].rows[1].cells[2].text == "23\u00a0957\u00a0323"
grid = [int(x.get(W + "w")) for x in made.tables[0]._tbl.tblGrid]
assert grid[2] >= 110 * 10 + 260 and max(grid) == grid[0], grid
assert next(p for p in made.paragraphs if p.text == "After the table.").paragraph_format.space_before, "no room under the table"
if os.environ.get("HAVE_SOFFICE"):
    code, out = run({"source": long, "format": "docx", "name": "plain.docx", "toc": True})
    assert code == 0 and abs(Document(tmp + "/out/plain.docx").sections[0].page_width - Cm(21)) < 2000, out
open(tmp + "/work/code.md", "w").write("# A\n\n```mermaid\ngraph TD; A-->B\n```\n")
open(tmp + "/work/lost.md", "w").write("# A\n\n![x](/out/none.png)\n")

for payload in [
    {"source": tmp + "/work/code.md", "format": "docx"},
    {"source": tmp + "/work/lost.md", "format": "docx"},
    {"source": src, "format": "pptx"},
    {"source": src, "format": "docx", "template": "/etc/passwd"},
    {"source": src, "format": "exe"},
    {"source": src, "format": "docx", "name": "../x.docx"},
    {"source": src, "format": "docx", "name": "/abs.docx"},
    {"source": src, "format": "docx", "name": "a.pdf"},
    {"source": "/etc/passwd", "format": "docx"},
    {"source": tmp + "/work/none.md", "format": "docx"},
    {"format": "docx"},
    "not json",
]:
    code, out = run(payload)
    assert code == 2 and "error" in out, (payload, out)
print("doc.build: ok")
CHECKS
