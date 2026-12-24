"""pandoc turns the Markdown into Word; the look (tables, numbers of pages, contents) is set here, from the template's own colours when there
is one. A PDF is that Word file converted by LibreOffice, so it has no LaTeX dependency. DOC_BUILD_WORK and DOC_BUILD_OUT are for test.sh."""
import json, os, re, shutil, subprocess, sys, tempfile, unicodedata


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(v, dict):
    fail("the input must be a JSON object")
work, out = (os.path.realpath(os.environ.get(k, d)) for k, d in (("DOC_BUILD_WORK", "/work"), ("DOC_BUILD_OUT", "/out")))


def inside(path, what):
    if not isinstance(path, str) or not path or "\x00" in path:
        fail(what + " must be text")
    real = os.path.realpath(path)
    if not any((real + "/").startswith(r + "/") for r in (work, out)):
        fail(f"the {what} must be under /work or /out")
    if not os.path.isfile(real):
        fail(f"no such file: the {what}")
    return real


fmt, name, title = v.get("format"), v.get("name"), v.get("title")
if fmt not in ("docx", "pdf", "html"):
    fail("format must be docx, pdf or html; a slide deck is made with deck.build")
real = inside(v.get("source"), "source")
if os.path.getsize(real) > 5_000_000:
    fail("the source is larger than 5 MB")
template = inside(v["template"], "template") if v.get("template") else None
if template and not template.lower().endswith((".docx", ".dotx")):
    fail("the template must be a .docx or .dotx file")
if name is None:
    name = os.path.splitext(os.path.basename(real))[0] + "." + fmt
if not isinstance(name, str) or not name or "\x00" in name or name.startswith("/") or ".." in name.split("/") or len(name) > 200:
    fail("name must be a relative path inside /out, without ..")
if not name.lower().endswith("." + fmt):
    fail("name must end with ." + fmt)
if title is not None and (not isinstance(title, str) or len(title) > 300):
    fail("title must be text of at most 300 characters")
target = os.path.join(out, name)
os.makedirs(os.path.dirname(target), exist_ok=True)
if not (os.path.realpath(os.path.dirname(target)) + "/").startswith(out + "/"):
    fail("name must stay inside /out")

text = open(real, encoding="utf-8", errors="replace").read()
drawn = re.search(r"^\s*(?:```|~~~)\s*\{?\.?(mermaid|plantuml|dot|graphviz)", text, re.M | re.I)
if drawn:
    fail(f"the source holds a {drawn.group(1)} block, which a reader would see as code: draw it with deck.build (a diagram, with bare), make its picture with doc.pages, and place the picture")
for picture in re.findall(r"!\[[^\]]*\]\(<?([^)>\s]+)", text):
    if not re.match(r"[a-z]+:", picture) and not any(os.path.isfile(os.path.join(root, picture.lstrip("/") if root in (work, out) and not picture.startswith(("/work/", "/out/")) else picture)) for root in (os.path.dirname(real), work, out)) and not os.path.isfile(picture.replace("/out", out, 1).replace("/work", work, 1)):
        fail("a picture is not there: " + picture[:200])
rtl = len(re.findall(r"[֐-ࣿ]", text)) > len(re.findall(r"[A-Za-z]", text))
tmp = tempfile.mkdtemp()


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


def to_pdf(path):
    run(["soffice", "--headless", "--norestore", "-env:UserInstallation=file://" + tmp + "/lo", "--convert-to", "pdf", "--outdir", tmp, path], "LibreOffice")
    made = os.path.join(tmp, os.path.splitext(os.path.basename(path))[0] + ".pdf")
    if not os.path.isfile(made):
        fail("LibreOffice produced no PDF")
    return made


# A cell that holds an amount, with its sign and its unit, or a range of two: 1 234 567, -12,5 %, 9 000 TND, 18–22.
AMOUNT = re.compile(r"[~≈<>±+−–-]?\s?\d[\d\s.,–]*(?:%|€|\$|£|[^\W\d]{1,5})?$")


def finish(path, toc):
    """The look of a document someone sends: tables with a header and rules, numbered pages, contents with their pages."""
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT, WD_TAB_LEADER
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor
    from docx.text.paragraph import Paragraph
    doc = Document(path)
    # Without a letterhead nothing says the size of the page: A4.
    for section in doc.sections:
        for side, value in (("page_width", 21), ("page_height", 29.7), ("left_margin", 2.5), ("right_margin", 2.5), ("top_margin", 2.5), ("bottom_margin", 2.5)):
            if getattr(section, side) is None:
                setattr(section, side, Cm(value))
    accent, wash, rule = "0F5C75", "EFF4F7", "C9D5DC"
    if template:
        import zipfile
        with zipfile.ZipFile(template) as z:
            theme = next((z.read(n).decode("utf-8", "replace") for n in sorted(z.namelist()) if re.match(r"word/theme/theme\d*\.xml", n)), "")
        said = re.search(r"<a:accent1>\s*<a:srgbClr val=\"([0-9A-Fa-f]{6})\"", theme)
        accent = said.group(1) if said else accent
    else:
        for style in doc.styles:
            if style.type != 1:
                continue
            style.font.name = "Calibri"
            fonts = style.element.get_or_add_rPr().find(qn("w:rFonts"))
            if fonts is not None:
                for key in list(fonts.attrib):
                    if key.endswith("Theme"):
                        del fonts.attrib[key]
            level = re.fullmatch(r"Heading (\d)", style.name)
            if level or style.name in ("Title", "Subtitle"):
                style.font.color.rgb = RGBColor.from_string(accent if style.name != "Subtitle" else "566573")
                style.font.bold = style.name != "Subtitle"
                style.font.size = Pt({"Title": 28, "Subtitle": 15}.get(style.name) or {1: 20, 2: 15, 3: 12.5}.get(int(level.group(1)), 11.5))
                if level:
                    style.paragraph_format.space_before, style.paragraph_format.space_after = Pt(18 if level.group(1) == "1" else 12), Pt(6)
                    style.paragraph_format.keep_with_next = True
            elif style.name in ("Normal", "Body Text", "First Paragraph", "Compact"):
                style.font.size = Pt(10.5)

    # A letterhead lacks the styles pandoc writes with: a paragraph or a table whose style does not exist is drawn wrong.
    known = {style.get(qn("w:styleId")) for style in doc.styles.element.findall(qn("w:style"))}
    for tag, kind in (("w:pStyle", "paragraph"), ("w:tblStyle", "table"), ("w:rStyle", "character")):
        for name_ in {one.get(qn("w:val")) for one in doc.element.iter(qn(tag))} - known:
            style = OxmlElement("w:style")
            style.set(qn("w:type"), kind)
            style.set(qn("w:customStyle"), "1")
            style.set(qn("w:styleId"), name_)
            parts = [("w:name", re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name_))] + ([("w:basedOn", "Normal")] if kind == "paragraph" and "Normal" in known else [])
            for part, value in parts:
                element = OxmlElement(part)
                element.set(qn("w:val"), value)
                style.append(element)
            doc.styles.element.append(style)

    def place(parent, child, *after):
        """Word refuses a file whose properties are out of their order: the child goes before those that must follow it."""
        for old in parent.findall(child.tag):
            parent.remove(old)
        follower = next((one for one in parent if one.tag in {qn("w:" + tag) for tag in after}), None)
        parent.append(child) if follower is None else follower.addprevious(child)

    def shade(cell, fill):
        s = OxmlElement("w:shd")
        for key, value in (("val", "clear"), ("color", "auto"), ("fill", fill)):
            s.set(qn("w:" + key), value)
        place(cell._tc.get_or_add_tcPr(), s, "noWrap", "tcMar", "textDirection", "tcFitText", "vAlign", "hideMark")

    section = doc.sections[0]
    page = int((section.page_width - section.left_margin - section.right_margin) / 635)

    # A number is never cut by the end of a line: 1 234 567, 12,5 %.
    for piece in doc.element.body.iter(qn("w:t")):
        piece.text = re.sub(r"(?<=\d) (?=\d{3}(?!\d)|%)", "\u00a0", piece.text or "")

    def columns(table):
        """Columns as wide as what they hold: a code or an amount stays on one line, the long text takes the rest of the page. Amounts are aligned on their last digit."""
        rows = [[cell.text.strip() for cell in row.cells] for row in table.rows]
        count = len(table._tbl.tblGrid.findall(qn("w:gridCol")))
        if not rows or count < 2 or any(len(row) != count for row in rows):
            return
        # The first column names the row, whatever it holds.
        amounts = [c > 0 and any(AMOUNT.match(row[c]) for row in rows[1:]) and all(AMOUNT.match(row[c]) or row[c] in ("", "-", "–", "—") for row in rows[1:]) for c in range(count)]
        for row in table.rows:
            for cell, amount in zip(row.cells, amounts):
                for p in cell.paragraphs if amount else ():
                    p.alignment = WD_ALIGN_PARAGRAPH.LEFT if rtl else WD_ALIGN_PARAGRAPH.RIGHT
        # Capitals and signs are wider than the other letters.
        word = [max(sum(150 if x.isupper() or x in "+=%@&" else 110 for x in w) for row in rows for w in re.split(r"[ \t\n]+", row[c])) for c in range(count)]
        long = [max(len(row[c]) for row in rows) for c in range(count)]
        least = [min(w + 260, page // 2) for w in word]
        wants = [min(100 * n + 260, page) for n in long]
        spare = page - sum(least)
        if spare < 0:
            got = [page * one // sum(least) for one in least]
        else:
            more = [max(w - l, 0) for w, l in zip(wants, least)]
            share = min(1, spare / sum(more)) if sum(more) else 0
            got = [int(l + m * share) for l, m in zip(least, more)]
            got[max(range(count), key=lambda c: (not amounts[c], long[c]))] += page - sum(got)
        for column, width in zip(table._tbl.tblGrid.findall(qn("w:gridCol")), got):
            column.set(qn("w:w"), str(width))
        for row in table.rows:
            for cell, width in zip(row.cells, got):
                cell.width = width * 635

    for table in doc.tables:
        borders = OxmlElement("w:tblBorders")
        for side in ("top", "bottom", "insideH"):
            line = OxmlElement("w:" + side)
            for key, value in (("val", "single"), ("sz", "4"), ("space", "0"), ("color", rule)):
                line.set(qn("w:" + key), value)
            borders.append(line)
        place(table._tbl.tblPr, borders, "shd", "tblLayout", "tblCellMar", "tblLook", "tblCaption", "tblDescription")
        columns(table)
        after = table._tbl.getnext()
        if after is not None and after.tag == qn("w:p") and not (Paragraph(after, doc).style.name or "").startswith("Heading"):
            Paragraph(after, doc).paragraph_format.space_before = Pt(9)
        for at, row in enumerate(table.rows):
            row_properties = row._tr.get_or_add_trPr()
            # A row is never cut by the end of a page, and the header comes back on the next one.
            row_properties.append(OxmlElement("w:cantSplit"))
            if at == 0:
                head = row_properties.find(qn("w:tblHeader"))
                if head is None:
                    row_properties.append(OxmlElement("w:tblHeader"))
            for cell in row.cells:
                if at == 0:
                    shade(cell, accent)
                elif at % 2 == 0:
                    shade(cell, wash)
                for p in cell.paragraphs:
                    p.paragraph_format.space_before = p.paragraph_format.space_after = Pt(3)
                    for r in p.runs:
                        r.font.size = Pt(9.5)
                        if at == 0:
                            r.font.bold, r.font.color.rgb = True, RGBColor(255, 255, 255)

    def field(paragraph, code):
        for kind, value in (("begin", None), (None, code), ("end", None)):
            r = paragraph.add_run()
            r.font.size = Pt(9)
            if kind:
                mark = OxmlElement("w:fldChar")
                mark.set(qn("w:fldCharType"), kind)
            else:
                mark = OxmlElement("w:instrText")
                mark.set(qn("xml:space"), "preserve")
                mark.text = value
            r._r.append(mark)

    for section in doc.sections:
        foot = section.footer
        # A letterhead keeps its foot; the number of the page goes under it when it has none.
        if not any("PAGE" in (one.text or "") for part in (foot, section.header) for one in part._element.iter(qn("w:instrText"))) and not foot._element.xpath(".//w:fldSimple"):
            if any(p.text.strip() for p in foot.paragraphs):
                p = foot.add_paragraph()
                section.bottom_margin += Pt(18)
            else:
                p = foot.paragraphs[0]
            p.alignment = WD_ALIGN_PARAGRAPH.LEFT if rtl else WD_ALIGN_PARAGRAPH.RIGHT
            field(p, " PAGE ")
    if toc:
        plain = lambda t: re.sub(r"\W+", "", unicodedata.normalize("NFKC", t)).lower()
        heads = [(p, int(p.style.name[-1])) for p in doc.paragraphs if re.fullmatch(r"Heading [123]", p.style.name) and p.text.strip()]
        if heads:
            words = next((w for w in ((r"\b(le|la|les|des|une|est)\b", "Table des matières"),) if len(re.findall(w[0], text, re.I)) > len(re.findall(r"\b(the|and|of|is)\b", text, re.I))), (None, "Contents"))[1]
            label = "المحتويات" if rtl else words
            first = heads[0][0]
            section = doc.sections[0]
            width = section.page_width - section.left_margin - section.right_margin
            rows = []
            caption = first.insert_paragraph_before()
            r = caption.add_run(label)
            r.bold, r.font.size, r.font.color.rgb = True, Pt(16), RGBColor.from_string(accent)
            for head, level in heads:
                row = first.insert_paragraph_before()
                row.paragraph_format.left_indent, row.paragraph_format.space_after = Pt(14 * (level - 1)), Pt(2)
                row.paragraph_format.tab_stops.add_tab_stop(width, WD_TAB_ALIGNMENT.RIGHT, WD_TAB_LEADER.DOTS)
                r = row.add_run(head.text.strip() + "\t00")
                r.bold = level == 1
                rows.append((r, head.text.strip()))
            first.paragraph_format.page_break_before = True
            doc.save(path)
            # The page of each heading is read from the drawn document, after the contents themselves.
            pages = run(["pdftotext", "-layout", to_pdf(path), "-"], "pdftotext").split("\f")
            at = next((i for i, page in enumerate(pages) if plain(heads[0][0].text) in plain(page) and plain(label) not in plain(page)), 0)
            at = max(at, 1)
            for r, head in rows:
                at = next((i for i in range(at, len(pages)) if plain(head) in plain(pages[i])), at)
                r.text = f"{head}\t{at + 1}"
    doc.save(path)


try:
    meta = ["-M", "dir=rtl", "-M", "lang=ar"] if rtl else []
    if title:
        meta += ["-M", "title=" + title]
    base = ["pandoc", "-f", "markdown+smart", "--resource-path", ":".join([os.path.dirname(real), work, out]), *meta]
    if fmt == "html":
        run(base + ["-s", "--embed-resources", "--metadata", "title=" + (title or os.path.splitext(os.path.basename(name))[0]), "-o", target, real], "pandoc")
    else:
        mid = os.path.join(tmp, "mid.docx")
        run(base + (["--reference-doc", template] if template else []) + ["-o", mid, real], "pandoc")
        finish(mid, v.get("toc") is True)
        shutil.copyfile(mid if fmt == "docx" else to_pdf(mid), target)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
if not os.path.isfile(target) or os.path.getsize(target) == 0:
    fail("no file was produced")
print(json.dumps({"path": "/out/" + name, "format": fmt, "bytes": os.path.getsize(target)}))
