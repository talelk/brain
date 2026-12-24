"""LibreOffice works out a copy; only the results are written back, in the cells that hold a formula: the styles, widths, pictures and formulas
of the workbook stay the bytes they were. SHEET_CALC_OUT is for test.sh only: it replaces /out."""
import datetime, json, os, posixpath, re, shutil, subprocess, sys, tempfile, zipfile
from lxml import etree
from openpyxl import load_workbook
from openpyxl.utils.datetime import to_excel

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
out = os.path.realpath(os.environ.get("SHEET_CALC_OUT", "/out"))
path = v.get("path") if isinstance(v, dict) else None
if not isinstance(path, str) or not path or "\x00" in path:
    fail("path must be text")
real = os.path.realpath(path)
if not (real + "/").startswith(out + "/") or not os.path.isfile(real) or not real.lower().endswith(".xlsx"):
    fail("path must be an .xlsx file under /out")
if os.path.getsize(real) > 20_000_000:
    fail("the workbook is larger than 20 MB")
tmp = tempfile.mkdtemp()
try:
    try:
        book = load_workbook(real)
    except Exception as e:
        fail("the workbook cannot be read: " + str(e)[:200])
    # Saved again without the results it had, so that every formula is worked out anew.
    book.save(os.path.join(tmp, "in.xlsx"))
    os.mkdir(os.path.join(tmp, "done"))
    try:
        r = subprocess.run(["soffice", "--headless", "--norestore", "-env:UserInstallation=file://" + tmp + "/lo", "--convert-to", "xlsx:Calc MS Excel 2007 XML", "--outdir", tmp + "/done", tmp + "/in.xlsx"], capture_output=True, timeout=100, env={**os.environ, "HOME": tmp})
    except FileNotFoundError:
        fail("soffice is not installed in the tool sandbox")
    except subprocess.TimeoutExpired:
        fail("working out the formulas took too long")
    if not os.path.isfile(tmp + "/done/in.xlsx"):
        fail("LibreOffice could not work out the workbook: " + r.stderr.decode("utf-8", "replace")[:200].strip())
    done = load_workbook(tmp + "/done/in.xlsx", data_only=True)
    values, errors, count = {}, [], 0
    with zipfile.ZipFile(real) as z:
        parts = {i.filename: (i, z.read(i.filename)) for i in z.infolist()}
    names = {s.get(REL): s.get("name") for s in etree.fromstring(parts["xl/workbook.xml"][1]).iter(NS + "sheet")}
    for rel in etree.fromstring(parts["xl/_rels/workbook.xml.rels"][1]):
        sheet = names.get(rel.get("Id"))
        part = posixpath.normpath(posixpath.join("xl", rel.get("Target"))) if not rel.get("Target").startswith("/") else rel.get("Target")[1:]
        if sheet is None or part not in parts or sheet not in done.sheetnames or not hasattr(done[sheet], "cell"):
            continue
        tree = etree.fromstring(parts[part][1])
        for cell in tree.iter(NS + "c"):
            if cell.find(NS + "f") is None:
                continue
            count += 1
            got = done[sheet][cell.get("r")].value
            for old in cell.findall(NS + "v") + cell.findall(NS + "is"):
                cell.remove(old)
            cell.attrib.pop("t", None)
            where = f"{sheet}!{cell.get('r')}"
            if got is None:
                continue
            if isinstance(got, bool):
                cell.set("t", "b"); said = "1" if got else "0"
            elif isinstance(got, (int, float)):
                said = repr(got)
            elif isinstance(got, (datetime.datetime, datetime.date, datetime.time)):
                said = repr(to_excel(got)); got = got.isoformat()
            elif re.fullmatch(r"#[A-Z0-9/]+[!?]?", str(got)):
                cell.set("t", "e"); said = str(got); errors.append({"cell": where, "value": said})
            else:
                cell.set("t", "str"); said = str(got)
            etree.SubElement(cell, NS + "v").text = said
            if len(values) < 300:
                values[where] = got if not isinstance(got, float) else round(got, 6)
        parts[part] = (parts[part][0], etree.tostring(tree, xml_declaration=True, encoding="UTF-8", standalone=True))
    whole = os.path.join(tmp, "out.xlsx")
    with zipfile.ZipFile(whole, "w", zipfile.ZIP_DEFLATED) as z:
        for info, data in parts.values():
            z.writestr(info.filename, data)
    load_workbook(whole)
    shutil.copyfile(whole, real)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print(json.dumps({"path": path, "formulas": count, "clean": not errors, "values": values, "errors": errors[:50]}, ensure_ascii=False))
