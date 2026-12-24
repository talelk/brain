"""Lays out a deck. The caller says what a slide holds; sizes, places and colours are decided here, and a text that does not fit is refused
with the number of characters to take out, never shrunk until nobody can read it."""
import copy, json, os, re, sys, zipfile
from lxml import etree
from PIL import ImageFont
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.oxml.ns import qn
from pptx.util import Emu, Inches, Pt

IN = 914400
problems = []


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    asked = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(asked, dict):
    fail("the input must be a JSON object")
WORK, OUT = (os.path.realpath(os.environ.get(k, d)) for k, d in (("DECK_BUILD_WORK", "/work"), ("DECK_BUILD_OUT", "/out")))


def inside(path, what, ends):
    if not isinstance(path, str) or not path or "\x00" in path:
        fail(what + " must be a path under /work or /out")
    real = os.path.realpath(path)
    if not any((real + "/").startswith(r + "/") for r in (WORK, OUT)):
        fail(what + " must be under /work or /out: " + path[:120])
    if not os.path.isfile(real) or not real.lower().endswith(ends):
        fail(what + " must be an existing file that ends with " + " or ".join(ends) + ": " + path[:120])
    return real


source = inside(asked.get("source"), "source", (".json",))
name = asked.get("name") or os.path.splitext(os.path.basename(source))[0] + ".pptx"
if not isinstance(name, str) or "\x00" in name or name.startswith("/") or ".." in name.split("/") or len(name) > 200 or not name.lower().endswith(".pptx"):
    fail("name must be a relative path inside /out that ends with .pptx, without ..")
template = inside(asked["template"], "template", (".pptx", ".potx")) if asked.get("template") else None
try:
    spec = json.load(open(source, encoding="utf-8"))
except ValueError as e:
    fail("the source is not valid JSON: " + str(e)[:200])
slides = spec.get("slides") if isinstance(spec, dict) else None
if not isinstance(slides, list) or not 1 <= len(slides) <= 80 or not all(isinstance(s, dict) for s in slides):
    fail('the source must be {"title", "slides": [1 to 80 objects]}')
# Bare slides are pictures for a document: no title, no footer, the whole slide for what is drawn.
BARE = spec.get("bare") is True
RTL = len(re.findall(r"[֐-ࣿ]", json.dumps(spec, ensure_ascii=False))) > len(re.findall(r"[A-Za-zÀ-ÿ]", " ".join(str(s.get("title", "")) for s in slides)))

# The look: the template's own colours and fonts when there is one, else a plain light one. The source's `theme` has the last word.
look = {"ink": "1F2A33", "muted": "566573", "accent": "0F5C75", "second": "D9731A", "wash": "EFF4F7", "line": "C9D5DC", "font": "Calibri", "head": "Calibri"}
if template:
    with zipfile.ZipFile(template) as z:
        themes = sorted(n for n in z.namelist() if n.startswith("ppt/theme/theme"))
        tree = etree.fromstring(z.read(themes[0])) if themes else None
    if tree is not None:
        a = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
        def colour(tag):
            node = tree.find(f".//{a}clrScheme/{a}{tag}")
            return None if node is None or len(node) == 0 else node[0].get("lastClr") or node[0].get("val")
        for key, tag in (("ink", "dk1"), ("accent", "accent1"), ("second", "accent2")):
            if re.fullmatch(r"[0-9A-Fa-f]{6}", colour(tag) or ""):
                look[key] = colour(tag)
        for key, tag in (("head", "majorFont"), ("font", "minorFont")):
            node = tree.find(f".//{a}{tag}/{a}latin")
            if node is not None and node.get("typeface"):
                look[key] = node.get("typeface")
for key, value in (spec.get("theme") or {}).items():
    if key in look and isinstance(value, str):
        value = value.lstrip("#")
        if key in ("font", "head") or re.fullmatch(r"[0-9A-Fa-f]{6}", value):
            look[key] = value
rgb = lambda key: RGBColor.from_string(look.get(key, key).upper())


def contrast(one, other):
    """How well one colour is read on another, from 1 to 21 (WCAG)."""
    def light(hexa):
        parts = [int(hexa[i:i + 2], 16) / 255 for i in (0, 2, 4)]
        return sum(k * (c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4) for k, c in zip((0.2126, 0.7152, 0.0722), parts))
    a, b = sorted((light(look.get(one, one)), light(look.get(other, other))), reverse=True)
    return (a + 0.05) / (b + 0.05)


def readable(tone):
    """A brand's bright colour, darkened as far as a text in it asks for on a light ground."""
    hexa = look.get(tone, tone)
    while contrast(hexa, "wash") < 4.5:
        hexa = "".join(f"{int(int(hexa[i:i + 2], 16) * 0.92):02X}" for i in (0, 2, 4))
    return hexa


# Text in the accent colours, and text on a ground filled with them.
look["accent text"], look["second text"] = readable("accent"), readable("second")
on = lambda ground: "FFFFFF" if contrast("FFFFFF", ground) >= 3 else "ink"
PALETTE = [look["accent"], look["second"], "4C8C6B", "8A6BB0", "C24D52", "5B8DB8", "B09A3E", "6B7680"]

deck = Presentation(template) if template else Presentation()
if template:
    ids = deck.slides._sldIdLst
    for one in list(ids):
        deck.part.drop_rel(one.rId)
        ids.remove(one)
    for holder in (deck.part.package, deck.part):
        for rel in list(holder._rels.values()):
            if rel.is_external or rel.reltype.rsplit("/", 1)[-1] in ("extended-properties", "custom-properties", "thumbnail", "customXml", "authors", "commentAuthors", "tags"):
                holder.drop_rel(rel.rId)
    known = deck.core_properties
    known.author = known.last_modified_by = known.title = known.subject = known.keywords = known.comments = known.category = ""
    for old in deck.part._element.findall(qn("p:extLst")):
        deck.part._element.remove(old)
else:
    deck.slide_width, deck.slide_height = Inches(13.333), Inches(7.5)
W, H = deck.slide_width / IN, deck.slide_height / IN


kind_of = lambda holder: str(holder.placeholder_format.type).split(" ")[0]
IS_TITLE, IS_FOOT = ("TITLE", "CENTER_TITLE"), ("DATE", "FOOTER", "SLIDE_NUMBER")


def layouts_of():
    """The template's layout for each role: by its name (Cover, Section, Content, or words like them), else the one that asks for the least beside a title."""
    every = [(l, [kind_of(p) for p in l.placeholders]) for l in deck.slide_layouts]
    titled = [(l, kinds) for l, kinds in every if any(k in IS_TITLE for k in kinds)] or every

    def asks(one):
        """What stands in the way of the content: a title that is not a wide band at the top, places to fill, decoration."""
        title = next((p for p in one[0].placeholders if kind_of(p) in IS_TITLE and p.width is not None and p.top is not None), None)
        band = title is not None and title.width / IN > 0.6 * W and (title.top + title.height) / IN < 0.3 * H
        return (not band, sum(k not in IS_TITLE + IS_FOOT for k in one[1]), len(one[0].shapes))

    named = lambda *patterns: next((l for pattern in patterns for l, _ in titled if re.search(pattern, l.name, re.I)), None)
    cover = named(r"^cover$", r"cover|title.?slide|couverture|diapositive de titre") or next((l for l, kinds in titled if "CENTER_TITLE" in kinds), titled[0][0])
    content = named(r"^content$", r"^title.only$|^titre seul$") or min(titled, key=asks)[0]
    return {"cover": cover, "section": named(r"^section$", r"section") or cover, "content": content}


ROLES = layouts_of()


FACES = {}
def face(size, bold):
    """The face a text is measured with: Carlito has the widths of Calibri; for a font this image does not have, a wide one, so that it fits in the real one."""
    key = (round(size * 4), bold)
    if key not in FACES:
        dejavu, carlito = "dejavu/DejaVuSans" + ("-Bold" if bold else "") + ".ttf", "crosextra/Carlito-" + ("Bold" if bold else "Regular") + ".ttf"
        for path in (carlito, dejavu) if look["font"] in ("Calibri", "Carlito") else (dejavu, carlito):
            try:
                FACES[key] = ImageFont.truetype("/usr/share/fonts/truetype/" + path, round(size * 4))
                break
            except OSError:
                continue
        else:
            FACES[key] = ImageFont.load_default()
    return FACES[key]


def lines_of(text, size, bold, width):
    """How many lines a text takes in a width given in inches, and whether one word alone is wider than it."""
    f, room, count, wide = face(size, bold), width * 72 * 4, 0, False
    for part in str(text).split("\n"):
        line = ""
        for word in part.split(" "):
            longer = (line + " " + word).strip()
            if f.getlength(longer) <= room:
                line = longer
                continue
            count += 1 if line else 0
            line = word
            wide = wide or f.getlength(word) > room
        count += 1
    return count, wide


def fit(text, sizes, bold, w, h, what):
    """The largest of the sizes at which the text fits its box; when none does, the box is reported with how much to take out."""
    text = str(text)
    for size in sizes:
        count, wide = lines_of(text, size, bold, w)
        if count * size * 1.2 / 72 <= h and not wide:
            return size
    size = sizes[-1]
    count, wide = lines_of(text, size, bold, w)
    rows = max(1, int(h * 72 / (size * 1.2)))
    keep = max(8, int(len(text) * rows / max(count, 1) * 0.95))
    problems.append(f"{what}: a word is too long for its box ({text[:40]})" if wide and count <= rows else f"{what}: the text has {len(text)} characters and at most about {keep} fit")
    return size


def write(slide, x, y, w, h, runs, sizes=(16,), bold=False, colour="ink", align="start", anchor="top", what="", font="font"):
    """A text box. `runs` is one text, or paragraphs each of (text, bold, colour)."""
    paragraphs = [(runs, bold, colour)] if isinstance(runs, str) else runs
    whole = "\n".join(p[0] for p in paragraphs)
    size = fit(whole, sizes, any(p[1] for p in paragraphs), w, h, what)
    place_text(slide, x, y, w, h, paragraphs, size, align, anchor, font)
    return size


def place_text(slide, x, y, w, h, paragraphs, size, align="start", anchor="top", font="font"):
    fill_text(slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)).text_frame, paragraphs, size, align, anchor, font)


def fill_text(frame, paragraphs, size, align="start", anchor="top", font="font"):
    frame.word_wrap = True
    frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
    if anchor is not None:
        frame.vertical_anchor = {"top": MSO_ANCHOR.TOP, "middle": MSO_ANCHOR.MIDDLE, "bottom": MSO_ANCHOR.BOTTOM}[anchor]
    for at, (text, strong, tone) in enumerate(paragraphs):
        p = frame.paragraphs[0] if at == 0 else frame.add_paragraph()
        arabic = bool(re.search(r"[֐-ࣿ]", text))
        p.alignment = PP_ALIGN.CENTER if align == "center" else PP_ALIGN.RIGHT if (align == "end") != (RTL and align != "center") else PP_ALIGN.LEFT
        if arabic:
            p._p.get_or_add_pPr().set("rtl", "1")
        r = p.add_run()
        r.text, r.font.size, r.font.bold, r.font.name = text, Pt(size), strong, look[font]
        if tone is not None:
            r.font.color.rgb = rgb({"accent": "accent text", "second": "second text"}.get(tone, tone))


def shape(slide, kind, x, y, w, h, fill=None, line=None, weight=1):
    s = slide.shapes.add_shape(kind, Inches(x), Inches(y), Inches(w), Inches(h))
    # No shadow: the shape's own style asks the theme for one.
    for ref in s._element.iter(qn("a:effectRef")):
        ref.set("idx", "0")
    if fill:
        s.fill.solid(); s.fill.fore_color.rgb = rgb(fill)
    else:
        s.fill.background()
    if line:
        s.line.color.rgb = rgb(line); s.line.width = Pt(weight)
    else:
        s.line.fill.background()
    if kind == MSO_SHAPE.ROUNDED_RECTANGLE:
        s.adjustments[0] = min(0.5, 0.08 / max(min(w, h), 0.1))
    return s


def text_of(value, what, required=True):
    if value is None and not required:
        return ""
    if not isinstance(value, (str, int, float)) or isinstance(value, bool) or not str(value).strip():
        problems.append(what + " is missing")
        return "?"
    return str(value).strip()


def items(slide, key, what, least, most):
    got = slide.get(key)
    if not isinstance(got, list) or not least <= len(got) <= most:
        problems.append(f"{what}: `{key}` must be a list of {least} to {most} (it has {len(got) if isinstance(got, list) else 'none'})")
        return []
    return got


MX = 0.6
TOP, BOTTOM = 1.55, H - 0.65
if template and not BARE:
    own = [x for x in ROLES["content"].shapes if x.top is not None and x.left is not None]
    heads = [x.left / IN for x in own if x.is_placeholder and kind_of(x) in IS_TITLE]
    feet = [x.top / IN for x in own if 0.8 * H < x.top / IN < H]
    MX = min(max(heads[0], 0.35), 1.6) if heads else MX
    BOTTOM = min([BOTTOM, *[y - 0.12 for y in feet]])


def order(count):
    """From the reading side: the first column is on the right in Arabic."""
    return list(range(count))[::-1] if RTL else list(range(count))


def points_of(s, what, w, h, key="points", most=6):
    """The points of a slide as (head, text), and the size at which every one of them fits."""
    got = items(s, key, what, 1, most)
    pairs = [(text_of(p.get("head"), what + " point", False), text_of(p.get("text"), what + " point", False)) if isinstance(p, dict) else ("", text_of(p, what + " point")) for p in got or []]
    sizes = (24, 22, 20, 18, 16, 14, 13) if len(pairs) <= 3 else (20, 18, 16, 14, 13)
    return pairs, min((fit(head + ("\n" if head and body else "") + body, sizes, bool(head), w - 0.45, h / len(pairs) - 0.12, f"{what}, point {at + 1}") for at, (head, body) in enumerate(pairs)), default=0)


def points(slide, pairs, size, x, y, w, h):
    if not pairs:
        return
    # Points keep together: a short list does not spread over the whole height.
    each = min(h / len(pairs), max(lines_of(head + ("\n" if head and body else "") + body, size, bool(head), w - 0.45)[0] for head, body in pairs) * size * 1.2 / 72 + (0.55 if len(pairs) <= 3 else 0.38))
    for at, (head, body) in enumerate(pairs):
        top = y + at * each
        shape(slide, MSO_SHAPE.RECTANGLE, (x + w - 0.07) if RTL else x, top + 0.04, 0.07, each - 0.22, fill="accent" if at % 2 == 0 else "second")
        place_text(slide, x if RTL else x + 0.3, top, w - 0.45, each - 0.12, ([(head, True, "ink")] if head else []) + ([(body, False, "muted" if head else "ink")] if body else []), size)


def takeaway(slide, s, what):
    """The one sentence to leave with, at the foot of the slide; returns where the content must stop."""
    said = s.get("takeaway")
    if not said:
        return BOTTOM
    shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, MX, BOTTOM - 0.68, W - 2 * MX, 0.62, fill="wash")
    write(slide, MX + 0.25, BOTTOM - 0.64, W - 2 * MX - 0.5, 0.54, text_of(said, what), (17, 16, 15, 14, 13), True, "accent", anchor="middle", what=what + ", takeaway")
    return BOTTOM - 0.85


def put_picture(slide, path, x, y, w, h, what):
    real = inside(path, what + ": picture", (".png", ".jpg", ".jpeg"))
    pic = slide.shapes.add_picture(real, 0, 0)
    scale = min(w * IN / pic.width, h * IN / pic.height)
    pic.width, pic.height = int(pic.width * scale), int(pic.height * scale)
    pic.left, pic.top = int(x * IN + (w * IN - pic.width) / 2), int(y * IN + (h * IN - pic.height) / 2)


def put_chart(slide, c, x, y, w, h, what):
    kinds = {"bar": XL_CHART_TYPE.COLUMN_CLUSTERED, "stacked": XL_CHART_TYPE.COLUMN_STACKED, "barh": XL_CHART_TYPE.BAR_CLUSTERED, "line": XL_CHART_TYPE.LINE_MARKERS, "pie": XL_CHART_TYPE.DOUGHNUT}
    cats, series = c.get("categories"), c.get("series")
    if c.get("type", "bar") not in kinds or not isinstance(cats, list) or not isinstance(series, list) or not cats or not series or not all(isinstance(q, dict) and isinstance(q.get("values"), list) and len(q["values"]) == len(cats) and all(isinstance(n, (int, float)) and not isinstance(n, bool) for n in q["values"]) for q in series):
        problems.append(f'{what}: `chart` must be {{"type": {"|".join(kinds)}, "categories": [...], "series": [{{"name", "values": [one number a category]}}]}}')
        return
    data = CategoryChartData()
    data.categories = [str(q) for q in cats]
    for q in series:
        data.add_series(str(q.get("name", "")), q["values"])
    kind = c.get("type", "bar")
    chart = slide.shapes.add_chart(kinds[kind], Inches(x), Inches(y), Inches(w), Inches(h), data).chart
    chart.font.size, chart.font.name = Pt(13), look["font"]
    chart.font.color.rgb = rgb("ink")
    chart.has_title = False
    chart.has_legend = len(series) > 1 or kind == "pie"
    if chart.has_legend:
        chart.legend.position, chart.legend.include_in_layout = XL_LEGEND_POSITION.BOTTOM, False
    plot = chart.plots[0]
    plot.has_data_labels = len(cats) * len(series) <= 24
    if plot.has_data_labels:
        plot.data_labels.font.size = Pt(13)
        plot.data_labels.font.bold = True
        whole = all(float(n).is_integer() for q in series for n in q["values"])
        plot.data_labels.number_format, plot.data_labels.number_format_is_linked = str(c.get("format") or ("#,##0" if whole else "#,##0.0")), False
    if kind == "pie":
        for at in range(len(cats)):
            point = plot.series[0].points[at].format.fill
            point.solid(); point.fore_color.rgb = rgb(PALETTE[at % len(PALETTE)])
        return
    if kind in ("bar", "barh", "stacked"):
        plot.gap_width = 60
    marked = c.get("highlight")
    for at, q in enumerate(plot.series):
        line = q.format.line if kind == "line" else None
        if line:
            line.color.rgb, line.width, q.smooth = rgb(PALETTE[at % len(PALETTE)]), Pt(2.75), False
            q.marker.format.fill.solid(); q.marker.format.fill.fore_color.rgb = rgb(PALETTE[at % len(PALETTE)])
        else:
            q.format.fill.solid(); q.format.fill.fore_color.rgb = rgb(PALETTE[at % len(PALETTE)])
            # One bar told apart from the others: the one the slide speaks of.
            if len(series) == 1 and marked in cats:
                point = q.points[cats.index(marked)].format.fill
                point.solid(); point.fore_color.rgb = rgb("second")
    chart.value_axis.has_major_gridlines = not plot.has_data_labels
    chart.value_axis.visible = not plot.has_data_labels
    if chart.value_axis.has_major_gridlines:
        chart.value_axis.major_gridlines.format.line.color.rgb = rgb("line")
    chart.category_axis.format.line.color.rgb = rgb("line")
    if kind == "barh":
        chart.category_axis.reverse_order = True


def put_diagram(slide, s, what, y, bottom):
    """Boxes in columns, in reading order, joined by arrows: an architecture, a flow, an organisation."""
    columns = items(s, "columns", what, 2, 6)
    if not columns:
        return
    lanes = [c if isinstance(c, dict) else {} for c in columns]
    head = 0.42 if any(c.get("title") for c in lanes) else 0
    linked = any(isinstance(l, dict) and l.get("label") for l in s.get("links") or [])
    gap = 1.15 if linked and len(lanes) <= 5 else 0.62 if len(lanes) <= 5 else 0.42
    cw = (W - 2 * MX - gap * (len(lanes) - 1)) / len(lanes)
    where = {}
    for place, at in enumerate(order(len(lanes))):
        lane, x = lanes[at], MX + place * (cw + gap)
        nodes = lane.get("nodes")
        if not isinstance(nodes, list) or not 1 <= len(nodes) <= 6 or not all(isinstance(n, dict) for n in nodes):
            problems.append(f'{what}, column {at + 1}: `nodes` must be 1 to 6 objects {{"id", "label", "detail"}}')
            continue
        shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, x - 0.1, y, cw + 0.2, bottom - y, fill="wash")
        if lane.get("title"):
            write(slide, x, y + 0.08, cw, 0.34, text_of(lane["title"], what), (14, 13, 12), True, "accent", "center", "middle", f"{what}, column {at + 1} title")
        room = bottom - y - head - 0.2
        nh = min(1.35, (room - 0.16 * (len(nodes) - 1)) / len(nodes))
        start = y + head + 0.1 + (room - nh * len(nodes) - 0.16 * (len(nodes) - 1)) / 2
        for row, n in enumerate(nodes):
            top = start + row * (nh + 0.16)
            strong = n.get("strong") is True
            s2 = shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, x, top, cw, nh, fill="accent" if strong else "FFFFFF", line="accent", weight=1.25)
            label, detail = text_of(n.get("label"), f"{what}, column {at + 1} box {row + 1}"), text_of(n.get("detail"), what, False)
            size = fit(label + ("\n" + detail if detail else ""), (15, 14, 13, 12, 11), True, cw - 0.2, nh - 0.1, f"{what}, box “{label[:30]}”")
            fill_text(s2.text_frame, [(label, True, on("accent") if strong else "ink")] + ([(detail, False, on("accent") if strong else "muted")] if detail else []), size, "center", "middle")
            s2.text_frame.margin_left = s2.text_frame.margin_right = Inches(0.08)
            where[str(n.get("id") or label)] = (s2, place, x, top, nh)
    for l in s.get("links") or []:
        a, b = (where.get(str(l.get(k))) if isinstance(l, dict) else None for k in ("from", "to"))
        if not a or not b:
            problems.append(f"{what}: a link names a box that is not there ({json.dumps(l, ensure_ascii=False)[:80]}); the boxes are {', '.join(where)[:200]}")
            continue
        ends = (3, 1) if a[1] < b[1] else (1, 3) if a[1] > b[1] else (2, 0) if a[3] < b[3] else (0, 2)
        line = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT if abs((a[3] + a[4] / 2) - (b[3] + b[4] / 2)) < 0.02 or a[1] == b[1] else MSO_CONNECTOR.ELBOW, 0, 0, 0, 0)
        line.begin_connect(a[0], ends[0]); line.end_connect(b[0], ends[1])
        line.line.color.rgb, line.line.width = rgb("second" if l.get("strong") else "muted"), Pt(1.75)
        tail = line.line._get_or_add_ln()
        arrow = etree.SubElement(tail, qn("a:tailEnd")); arrow.set("type", "triangle")
        if l.get("both"):
            arrow = etree.Element(qn("a:headEnd")); arrow.set("type", "triangle"); tail.insert(list(tail).index(tail.find(qn("a:tailEnd"))), arrow)
        if l.get("label") and abs(a[1] - b[1]) == 1:
            left = min(a, b, key=lambda q: q[1])
            mid, said = (a[3] + a[4] / 2 + b[3] + b[4] / 2) / 2, text_of(l["label"], what)
            size = fit(said, (12, 11, 10), False, gap - 0.3, 0.42, f"{what}, link “{said[:24]}”")
            count = lines_of(said, size, False, gap - 0.3)[0]
            wide = min(gap - 0.2, max(face(size, False).getlength(q) for q in said.split("\n")) / 288 + 0.12) if count == 1 else gap - 0.2
            tag = shape(slide, MSO_SHAPE.RECTANGLE, left[2] + cw + gap / 2 - wide / 2, mid - count * size * 0.6 / 72 - 0.02, wide, count * size * 1.2 / 72 + 0.04, fill="FFFFFF")
            fill_text(tag.text_frame, [(said, False, "ink")], size, "center", "middle")


def put_plan(slide, s, what, y, bottom):
    """Bars over periods, and milestones."""
    periods, rows = items(s, "periods", what, 2, 24), items(s, "rows", what, 1, 12)
    if not periods or not rows:
        return
    lw = 2.9
    pw = (W - 2 * MX - lw) / len(periods)
    marks = [m for m in s.get("milestones") or [] if isinstance(m, dict)]
    rh = min(0.8, (bottom - y - 0.45 - (0.7 if marks else 0)) / len(rows))
    col = lambda p: MX + (len(periods) - p) * pw if RTL else MX + lw + (p - 1) * pw
    for at, p in enumerate(periods, 1):
        write(slide, col(at), y, pw, 0.36, str(p), (13, 12, 11, 10), True, "muted", "center", "middle", f"{what}, period {at}")
        shape(slide, MSO_SHAPE.RECTANGLE, col(at), y + 0.42, 0.01, rh * len(rows), fill="line")
    for at, r in enumerate(rows):
        top = y + 0.42 + at * rh
        r = r if isinstance(r, dict) else {}
        write(slide, W - MX - lw + 0.1 if RTL else MX, top, lw - 0.15, rh, text_of(r.get("label"), f"{what}, row {at + 1}"), (14, 13, 12, 11), True, "ink", anchor="middle", what=f"{what}, row {at + 1}")
        a, b = r.get("from"), r.get("to")
        if not (isinstance(a, int) and isinstance(b, int) and 1 <= a <= b <= len(periods)):
            problems.append(f"{what}, row {at + 1}: `from` and `to` must be period numbers from 1 to {len(periods)}")
            continue
        bar = shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, min(col(a), col(b)) + 0.04, top + rh * 0.14, pw * (b - a + 1) - 0.08, rh * 0.72, fill=PALETTE[at % 2])
        if r.get("text"):
            fill_text(bar.text_frame, [(str(r["text"]), False, on(PALETTE[at % 2]))], fit(str(r["text"]), (13, 12, 11, 10), False, pw * (b - a + 1) - 0.24, rh * 0.72, f"{what}, bar {at + 1}"), "center", "middle")
    base = y + 0.42 + rh * len(rows) + 0.08
    for m in marks:
        if not isinstance(m.get("at"), int) or not 1 <= m["at"] <= len(periods):
            problems.append(f"{what}: a milestone's `at` must be a period number from 1 to {len(periods)}")
            continue
        end = col(m["at"]) + (0 if RTL else pw)
        shape(slide, MSO_SHAPE.DIAMOND, end - 0.11, base, 0.22, 0.22, fill="second")
        # A label past the edge of the slide is set against it instead of under its mark.
        edge = "end" if end + 1.1 > W - MX else "start" if end - 1.1 < MX else "center"
        left = W - MX - 2.2 if edge == "end" else MX if edge == "start" else end - 1.1
        write(slide, left, base + 0.25, 2.2, 0.4, text_of(m.get("label"), what), (13, 12, 11, 10), True, "second", "center" if edge == "center" else edge if not RTL else ("start" if edge == "end" else "end"), what=f"{what}, milestone")


def put_table(slide, s, what, y, bottom):
    heads, rows = items(s, "columns", what, 2, 8), items(s, "rows", what, 1, 14)
    if not heads or not rows:
        return
    if any(not isinstance(r, list) or len(r) != len(heads) for r in rows):
        problems.append(f"{what}: every row must have {len(heads)} cells")
        return
    cells = [[str(c) for c in heads]] + [["" if c is None else str(c) for c in r] for r in rows]
    # A column is as wide as what it holds asks for, between bounds; a table is as high as its lines.
    asks = [max(6, min(46, max(len(r[c]) for r in cells))) for c in range(len(heads))]
    widths = [(W - 2 * MX) * a / sum(asks) for a in asks]
    for size in (18, 17, 16, 15, 14, 13, 12, 11):
        heights = [max(lines_of(t, size, at == 0, widths[c] - 0.2)[0] for c, t in enumerate(r)) * size * 1.2 / 72 + 0.13 for at, r in enumerate(cells)]
        if sum(heights) <= bottom - y:
            break
    else:
        problems.append(f"{what}: the table is {sum(heights):.1f} inches high at the smallest size and {bottom - y:.1f} fit; cut rows or words, or make two slides")
    # A short table breathes: its rows share a part of the height that is left.
    more = min(0.28, (bottom - y - sum(heights)) / len(heights) * 0.6)
    heights = [q + max(0, more) for q in heights]
    table = slide.shapes.add_table(len(cells), len(heads), Inches(MX), Inches(y), Inches(W - 2 * MX), Inches(sum(heights))).table
    table._tbl.tblPr.set("bandRow", "0")
    if RTL:
        table._tbl.tblPr.set("rtl", "1")
    number = re.compile(r"^[-+]?[\d\s.,  ]+\s*(?:%|[A-Za-z€$/]{0,6})$")
    for c, width in enumerate(widths):
        table.columns[c].width = Inches(width)
    for at, r in enumerate(cells):
        table.rows[at].height = Inches(heights[at])
        last = at == len(cells) - 1 and s.get("total") is True
        for c, t in enumerate(r):
            cell = table.cell(at, c)
            cell.fill.solid(); cell.fill.fore_color.rgb = rgb("accent" if at == 0 else "wash" if last or at % 2 == 0 else "FFFFFF")
            fill_text(cell.text_frame, [(t, at == 0 or last, on("accent") if at == 0 else "ink")], size, "end" if c > 0 and at > 0 and number.match(t) else "start", "middle")
            cell.vertical_anchor = MSO_ANCHOR.MIDDLE
            cell.margin_left = cell.margin_right = Inches(0.1)
            cell.margin_top = cell.margin_bottom = Inches(0.04)


def put_figures(slide, s, what, y, bottom):
    got = items(s, "figures", what, 1, 6)
    if not got:
        return
    per = len(got) if len(got) <= 4 else 3
    down = (len(got) + per - 1) // per
    gap, cw = 0.3, (W - 2 * MX - 0.3 * (per - 1)) / per
    ch = min(2.9 if down == 1 else 2.3, (bottom - y - gap * (down - 1)) / down)
    start = y + max(0, (bottom - y - ch * down - gap * (down - 1)) / 2 * 0.6)
    cards = []
    for at, f in enumerate(got):
        f, which = f if isinstance(f, dict) else {}, f"{what}, figure {at + 1}"
        cards.append((text_of(f.get("value"), which), [(text_of(f.get("label"), which), True, "ink")] + ([(text_of(f["detail"], what), False, "muted")] if f.get("detail") else []), which))
    # Cards side by side are read together: one size for their figures and one for their words.
    big = min(fit(value, (48, 44, 40, 36, 32, 28, 24), True, cw - 0.5, ch * 0.4, which) for value, _, which in cards)
    small = min(fit("\n".join(p[0] for p in words), (18, 17, 16, 15, 14, 13), True, cw - 0.5, ch * 0.6 - 0.35, which + " words") for _, words, which in cards)
    for at, (value, words, _) in enumerate(cards):
        row, place = at // per, at % per
        place = per - 1 - place if RTL else place
        x, top = MX + place * (cw + gap), start + row * (ch + gap)
        shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, x, top, cw, ch, fill="wash")
        shape(slide, MSO_SHAPE.RECTANGLE, x, top + 0.2, 0.08, ch - 0.4, fill="accent" if at % 2 == 0 else "second")
        place_text(slide, x + 0.3, top + 0.18, cw - 0.5, ch * 0.4, [(value, True, "accent" if at % 2 == 0 else "second")], big, anchor="middle", font="head")
        place_text(slide, x + 0.3, top + 0.2 + ch * 0.4, cw - 0.5, ch * 0.6 - 0.35, words, small)


def title_sizes(w, h):
    """The titles of a deck have one size: the largest at which each of them fits; one that never fits is reported with its slide."""
    said = [str(s.get("title") or "") for s in slides if s.get("layout") not in ("cover", "section")]
    for size in (30, 28, 26, 24, 22, 20):
        if all(count * size * 1.2 / 72 <= h and not wide for count, wide in (lines_of(t, size, True, w) for t in said)):
            return (size,)
    return (20,)


LAYOUTS = ("cover", "section", "points", "figures", "chart", "table", "diagram", "plan", "compare", "picture", "closing")
for number, s in enumerate(slides, 1):
    kind = s.get("layout")
    what = f"slide {number}"
    if kind not in LAYOUTS:
        problems.append(f"{what}: `layout` must be one of {', '.join(LAYOUTS)}")
        continue
    layout = ROLES[kind if kind in ("cover", "section") else "content"]
    slide = deck.slides.add_slide(layout)
    title = "" if BARE else text_of(s.get("title"), what + ": title")
    holder = slide.shapes.title
    if kind in ("cover", "section") and not template:
        shape(slide, MSO_SHAPE.RECTANGLE, 0, 0, W, H, fill="accent" if kind == "section" else "wash")
        shape(slide, MSO_SHAPE.RECTANGLE, W - 0.28 if RTL else 0, 0, 0.28, H, fill="second")
    if kind in ("cover", "section") and (not template or holder is None):
        if holder is not None:
            holder._element.getparent().remove(holder._element)
        light = on("accent") if kind == "section" else "ink"
        write(slide, 1.1, 2.1, W - 2.2, 1.7, title, (44, 40, 36, 32, 28), True, light, anchor="bottom", what=what + ", title", font="head")
        below = [text_of(s.get(k), what, False) for k in ("subtitle", "text", "date") if s.get(k)]
        if below:
            write(slide, 1.1, 4.0, W - 2.2, 1.6, [(t, False, light if kind == "section" else "muted") for t in below], (22, 20, 18, 16), what=what + ", subtitle")
    elif BARE:
        if holder is not None:
            holder._element.getparent().remove(holder._element)
            holder = None
    elif holder is None:
        write(slide, MX, 0.42, W - 2 * MX, 0.95, title, title_sizes(W - 2 * MX, 0.95), True, "ink", anchor="middle", what=what + ", title", font="head")
    else:
        opening = kind in ("cover", "section")
        if not template:
            holder.left, holder.top, holder.width, holder.height = Inches(MX), Inches(0.42), Inches(W - 2 * MX), Inches(0.95)
        w, h = holder.width / IN - 0.2, max(holder.height / IN - 0.05, 0.45)
        size = fit(title, (40, 36, 32, 28, 26, 24, 22, 20) if opening else title_sizes(w, h), True, w, h, what + ", title")
        # A cover may be dark: its title keeps the colour and the place the master gives it.
        fill_text(holder.text_frame, [(title, True, None if opening else "ink")], size, anchor=None if opening else "middle", font="head")
        if opening:
            rest = [p for p in slide.placeholders if kind_of(p) in ("SUBTITLE", "BODY", "OBJECT") and p.width / IN > 2 and p.width > p.height and p.top >= holder.top]
            rest.sort(key=lambda p: p.top)
            below = "\n".join(text_of(s.get(k), what, False) for k in ("subtitle", "text", "date") if s.get(k))
            if below and rest:
                rest[0].text_frame.text = below
                fit(below, (20, 18, 16, 14), False, rest[0].width / IN - 0.2, max(rest[0].height / IN, 0.6), what + ", subtitle")
            elif below:
                write(slide, holder.left / IN, (holder.top + holder.height) / IN + 0.15, holder.width / IN, 1.2, below, (20, 18, 16), False, "muted", what=what + ", subtitle")
    if template and not BARE:
        at_foot = [p for p in slide.placeholders if kind_of(p) == "BODY" and p.top / IN > 0.8 * H and not p.text_frame.text.strip()]
        if at_foot and spec.get("footer"):
            at_foot[0].text_frame.text = said = text_of(spec.get("footer"), "footer", False)
            # The foot of a master is one line, often small, narrow and with its letters set apart.
            style = next((r for p in layout.placeholders if p.placeholder_format.idx == at_foot[0].placeholder_format.idx for r in p._element.iter(qn("a:defRPr"))), None)
            size, apart = (int(style.get(k) or usual) / 100 if style is not None else usual / 100 for k, usual in (("sz", 1200), ("spc", 0)))
            long, room = face(size, False).getlength(said) / 4 + apart * len(said), (at_foot[0].width / IN - 0.2) * 72
            if long > room and not any(p.startswith("footer:") for p in problems):
                problems.append(f"footer: {len(said)} characters, and the foot of the template holds about {int(len(said) * room / long)} on its one line")
        # A slide does not take the page number of its layout by itself.
        for p in layout.placeholders:
            if kind_of(p) == "SLIDE_NUMBER" and kind != "cover":
                slide.shapes._spTree.append(copy.deepcopy(p._element))
    # A placeholder nobody filled would show "Click to add text".
    for p in list(slide.placeholders):
        if p.has_text_frame and not p.text_frame.text.strip():
            p._element.getparent().remove(p._element)
    if kind not in ("cover", "section"):
        y = max(TOP, (holder.top + holder.height) / IN + 0.15) if template and holder is not None else TOP
        y = 0.4 if BARE else y
        end = takeaway(slide, s, what)
        if kind in ("points", "closing"):
            side = s.get("picture") or s.get("chart")
            w = (W - 2 * MX) * (0.47 if side else 1)
            points(slide, *points_of(s, what, w, end - y), W - MX - w if RTL else MX, y, w, end - y)
            x2, w2 = (MX if RTL else MX + w + 0.35), W - 2 * MX - w - 0.35
            if s.get("picture"):
                put_picture(slide, s["picture"], x2, y, w2, end - y, what)
            elif isinstance(side, dict):
                put_chart(slide, side, x2, y, w2, end - y, what)
        elif kind == "figures":
            put_figures(slide, s, what, y, end)
        elif kind == "chart":
            put_chart(slide, s.get("chart") if isinstance(s.get("chart"), dict) else {}, MX, y, W - 2 * MX, end - y, what)
        elif kind == "table":
            put_table(slide, s, what, y, end)
        elif kind == "diagram":
            put_diagram(slide, s, what, y, end)
        elif kind == "plan":
            put_plan(slide, s, what, y, end)
        elif kind == "picture":
            under = 0.45 if s.get("caption") else 0
            put_picture(slide, s.get("picture"), MX, y, W - 2 * MX, end - y - under, what)
            if under:
                write(slide, MX, end - under + 0.05, W - 2 * MX, under - 0.05, text_of(s["caption"], what), (14, 13, 12), False, "muted", "center", what=what + ", caption")
        elif kind == "compare":
            w = (W - 2 * MX - 0.4) / 2
            told = {side: points_of(s.get(side) if isinstance(s.get(side), dict) else {}, f"{what}, {side}", w - 0.5, end - y - 0.9) for side in ("left", "right")}
            size = min(one for _, one in told.values())
            for place, side in enumerate(("right", "left") if RTL else ("left", "right")):
                half, x = s.get(side) if isinstance(s.get(side), dict) else {}, MX + place * (w + 0.4)
                shape(slide, MSO_SHAPE.ROUNDED_RECTANGLE, x, y, w, end - y, fill="wash")
                write(slide, x + 0.25, y + 0.12, w - 0.5, 0.45, text_of(half.get("title"), f"{what}, {side} title"), (20, 18, 16), True, "accent" if side == "left" else "second", anchor="middle", what=f"{what}, {side} title")
                points(slide, told[side][0], size, x + 0.25, y + 0.75, w - 0.5, end - y - 0.9)
        if not template and not BARE:
            foot = text_of(spec.get("footer"), "footer", False)
            if foot:
                write(slide, MX, H - 0.42, W - 2 * MX - 1, 0.26, foot, (11, 10), False, "muted", what="footer")
            write(slide, MX if RTL else W - MX - 0.8, H - 0.42, 0.8, 0.26, str(number), (11,), False, "muted", "start" if RTL else "end", what="page number")
    if s.get("notes"):
        slide.notes_slide.notes_text_frame.text = str(s["notes"])

if problems:
    # Brain hands an agent the `error` of a tool that refuses and nothing else, so every correction is in it.
    fail(f"the deck was not made, {len(problems)} to correct in the source: " + "; ".join(problems[:40]))
if isinstance(spec.get("title"), str):
    deck.core_properties.title = spec["title"][:250]
deck.core_properties.author = str(spec.get("author") or "")[:120]
target = os.path.join(OUT, name)
os.makedirs(os.path.dirname(target), exist_ok=True)
if not (os.path.realpath(os.path.dirname(target)) + "/").startswith(OUT + "/"):
    fail("name must stay inside /out")
deck.save(target)
print(json.dumps({"path": "/out/" + name, "slides": len(deck.slides), "bytes": os.path.getsize(target)}))
