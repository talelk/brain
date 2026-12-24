#!/usr/bin/env bash
set -euo pipefail
# Proves build.py on temporary folders: no network and nothing outside them. It needs python-pptx; where it is absent the check is skipped.

here="$(cd "$(dirname "$0")" && pwd)"
python3 -c 'import pptx, PIL' 2>/dev/null || { echo "deck.build: skipped (python-pptx is not installed here)"; exit 0; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/work" "$tmp/out"

DECK_BUILD_WORK="$tmp/work" DECK_BUILD_OUT="$tmp/out" python3 - "$here/run.sh" "$tmp" <<'CHECKS'
import json, subprocess, sys, zipfile
from PIL import Image
from pptx import Presentation
from pptx.util import Inches

script, tmp = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

def deck(slides, name="d", **more):
    path = f"{tmp}/out/{name}.json"
    json.dump({"slides": slides, **more}, open(path, "w", encoding="utf-8"), ensure_ascii=False)
    return path

Image.new("RGB", (800, 500), "navy").save(tmp + "/out/p.png")
points = [{"head": "One", "text": "first"}, "two"]
every = [
    {"layout": "cover", "title": "A deck", "subtitle": "For a test"},
    {"layout": "section", "title": "Part one"},
    {"layout": "points", "title": "Points", "points": points, "picture": tmp + "/out/p.png", "takeaway": "Remember this.", "notes": "Say it slowly."},
    {"layout": "figures", "title": "Figures", "figures": [{"value": "61", "label": "incidents"}, {"value": "19 h", "label": "to see one"}]},
    {"layout": "chart", "title": "Chart", "chart": {"type": "bar", "categories": ["a", "b"], "series": [{"name": "s", "values": [1, 2]}]}},
    {"layout": "table", "title": "Table", "columns": ["Item", "Days"], "rows": [["Build", "12"], ["Total", "12"]], "total": True},
    {"layout": "diagram", "title": "Diagram", "columns": [{"title": "In", "nodes": [{"id": "a", "label": "Source"}]}, {"title": "Out", "nodes": [{"id": "b", "label": "Report"}]}], "links": [{"from": "a", "to": "b", "label": "feeds"}]},
    {"layout": "plan", "title": "Plan", "periods": ["W1", "W2"], "rows": [{"label": "Build", "from": 1, "to": 2}], "milestones": [{"at": 2, "label": "Done"}]},
    {"layout": "compare", "title": "Compare", "left": {"title": "Now", "points": ["slow"]}, "right": {"title": "Then", "points": ["fast"]}},
    {"layout": "picture", "title": "Picture", "picture": tmp + "/out/p.png", "caption": "A picture"},
    {"layout": "closing", "title": "Next", "points": ["Decide"]},
]
code, out = run({"source": deck(every, footer="Test"), "name": "sub/a.pptx"})
assert code == 0 and out["path"] == "/out/sub/a.pptx" and out["slides"] == len(every), out
made = Presentation(tmp + "/out/sub/a.pptx")
assert made.slides[2].notes_slide.notes_text_frame.text == "Say it slowly."
assert [s for s in made.slides[4].shapes if s.has_chart] and [s for s in made.slides[5].shapes if s.has_table]
# What stands on a slide is on it, and no placeholder is left to fill.
for slide in made.slides:
    for s in slide.shapes:
        assert s.left >= -1 and s.top >= -1 and s.left + s.width <= made.slide_width + 1 and s.top + s.height <= made.slide_height + 1, (s.name, s.left, s.top)
        assert not s.is_placeholder or s.text_frame.text.strip(), s.name

# The template's own size and layouts are kept, its slides are not.
house = Presentation()
house.slide_width, house.slide_height = Inches(12), Inches(6.75)
house.slides.add_slide(house.slide_layouts[0]).shapes.title.text = "An old deck"
house.save(tmp + "/work/master.pptx")
code, out = run({"source": deck(every[:3]), "template": tmp + "/work/master.pptx"})
assert code == 0, out
made = Presentation(tmp + "/out/d.pptx")
assert made.slide_width == Inches(12) and len(made.slides) == 3 and made.slides[0].shapes.title.text == "A deck", made.slide_width
# What the master says of its authors and of the slides it had goes to no one; its layouts are taken by their role; bright brand colours are darkened for text.
house.core_properties.author, house.core_properties.title = "Someone", "Offer to another client"
house.slide_layouts[5]._element.cSld.set("name", "Content")
theme = [r.target_part for r in house.slide_masters[0].part.rels.values() if r.reltype.endswith("/theme")][0]
theme._blob = theme.blob.replace(b"4F81BD", b"28C6FF")
house.save(tmp + "/work/master.pptx")
code, out = run({"source": deck([{"layout": "points", "title": "One", "points": ["a"]}, {"layout": "figures", "title": "A longer title that takes more room than the first", "figures": [{"value": "61", "label": "x"}]}]), "template": tmp + "/work/master.pptx"})
assert code == 0, out
with zipfile.ZipFile(tmp + "/out/d.pptx") as z:
    text = {n: z.read(n).decode("utf-8", "replace") for n in z.namelist() if n.endswith(".xml")}
    assert not any("Someone" in t or "another client" in t for t in text.values()) and "docProps/app.xml" not in text, sorted(text)
    assert "28C6FF" not in text["ppt/slides/slide2.xml"].split("<a:t>61</a:t>")[0].rsplit("<a:rPr", 1)[1]
made = Presentation(tmp + "/out/d.pptx")
assert [s.slide_layout.name for s in made.slides] == ["Content", "Content"] and len({s.shapes.title.text_frame.paragraphs[0].runs[0].font.size for s in made.slides}) == 1

# Texts side by side are read together: one size for the words of the cards, one for the points of both columns.
code, out = run({"source": deck([
    {"layout": "figures", "title": "Cards", "figures": [{"value": "1", "label": "Short"}, {"value": "2", "label": "A label with many more words than the other", "detail": "and a sentence under it that needs a smaller size"}, {"value": "3", "label": "x"}, {"value": "4", "label": "y"}]},
    {"layout": "compare", "title": "Columns", "left": {"title": "Now", "points": ["one"]}, "right": {"title": "Then", "points": ["a", "b", "c", "d", "e"]}}])})
assert code == 0, out
made = Presentation(tmp + "/out/d.pptx")
size_of = lambda slide, words: {s.text_frame.paragraphs[0].runs[0].font.size for s in slide.shapes if s.has_text_frame and s.text_frame.text.split("\n")[0] in words}
assert len(size_of(made.slides[0], ("Short", "A label with many more words than the other", "x", "y"))) == 1 and len(size_of(made.slides[1], ("one", "a", "b", "c", "d", "e"))) == 1

# The foot of a master is one line: a longer footer is said, with what it holds.
foot = [p for p in house.slide_layouts[5].placeholders if "FOOTER" in str(p.placeholder_format.type)][0]
foot._element.nvSpPr.nvPr.ph.set("type", "body")
foot.left, foot.top, foot.width, foot.height = Inches(4), Inches(6.2), Inches(2), Inches(0.3)
house.save(tmp + "/work/master.pptx")
one = [{"layout": "points", "title": "One", "points": ["a"]}]
code, out = run({"source": deck(one, footer="Subject"), "template": tmp + "/work/master.pptx"})
assert code == 0 and any(s.is_placeholder and s.text_frame.text == "Subject" for s in Presentation(tmp + "/out/d.pptx").slides[0].shapes), out
code, out = run({"source": deck(one * 2, footer="A subject told at length, with its month and its year"), "template": tmp + "/work/master.pptx"})
assert code == 2 and out["error"].count("footer:") == 1, out

# A text that does not fit is said, with the slide, and nothing is written.
long = "far too many words for one small box " * 90
code, out = run({"source": deck([{"layout": "figures", "title": "F", "figures": [{"value": "1", "label": long}]}, {"layout": "diagram", "title": "D", "columns": [{"nodes": [{"id": "a", "label": "A"}]}, {"nodes": [{"id": "b", "label": "B"}]}], "links": [{"from": "a", "to": "c"}]}, {"layout": "odd", "title": "x"}], "bad"), "name": "bad.pptx"})
assert code == 2 and list(out) == ["error"] and all(x in out["error"] for x in ("slide 1", "characters", "slide 2", "slide 3")), out
code, out = run({"source": deck([{"layout": "cover", "title": "عرض تجريبي"}, {"layout": "points", "title": "النقاط", "points": ["الأولى", "الثانية"]}], "ar")})
assert code == 0, out

# Bare slides hold the drawing alone, for a picture in a document.
code, out = run({"source": deck([{"layout": "diagram", "columns": [{"nodes": [{"id": "a", "label": "A"}]}, {"nodes": [{"id": "b", "label": "B"}]}]}], "bare", bare=True)})
assert code == 0 and {s.text_frame.text for s in Presentation(tmp + "/out/bare.pptx").slides[0].shapes if s.has_text_frame} == {"", "A", "B"}, out

for payload in [{"source": "/etc/passwd"}, {"source": tmp + "/out/none.json"}, {"source": tmp + "/out/d.json", "name": "../x.pptx"}, {"source": tmp + "/out/d.json", "name": "a.pdf"}, {"source": tmp + "/out/d.json", "template": tmp + "/out/p.png"}, {}, "not json"]:
    code, out = run(payload)
    assert code == 2 and "error" in out, (payload, out)
print("deck.build: ok")
CHECKS
