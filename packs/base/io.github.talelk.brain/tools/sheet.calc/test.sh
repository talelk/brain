#!/usr/bin/env bash
set -euo pipefail
# Proves calc.py on temporary folders: no network and nothing outside them. It needs soffice with Calc and openpyxl; where one is absent the
# check is skipped with a message (the sandbox image has both).

here="$(cd "$(dirname "$0")" && pwd)"
command -v soffice >/dev/null || { echo "sheet.calc: skipped (soffice is not installed here)"; exit 0; }
python3 -c 'import openpyxl, lxml' 2>/dev/null || { echo "sheet.calc: skipped (openpyxl is not installed here)"; exit 0; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/out"

SHEET_CALC_OUT="$tmp/out" python3 - "$here/run.sh" "$tmp" <<'CHECKS'
import json, subprocess, sys
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font

script, tmp = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

book = Workbook()
bill, days = book.active, book.create_sheet("Jours é")
bill.title = "Facture"
for at, n in enumerate((1, 0, 1, 1), 1):
    days.cell(at, 1, n)
bill["A1"], bill["A2"], bill["A3"], bill["A4"], bill["A5"] = "='Jours é'!A5", 450, "=A1*A2", "=ROUND(A3*0.19,3)", '=IF(A3>1000,"grand","petit")'
days["A5"] = "=SUM(A1:A4)"
bill["A3"].font, bill["A3"].number_format, bill.column_dimensions["A"].width = Font(bold=True), "#,##0.000", 31
book.save(tmp + "/out/f.xlsx")
code, out = run({"path": tmp + "/out/f.xlsx"})
assert code == 0 and out["formulas"] == 5 and out["clean"] is True and out["errors"] == [], out
assert out["values"]["Facture!A3"] == 1350 and out["values"]["Facture!A4"] == 256.5 and out["values"]["Facture!A5"] == "grand", out
seen, kept = load_workbook(tmp + "/out/f.xlsx", data_only=True)["Facture"], load_workbook(tmp + "/out/f.xlsx")["Facture"]
assert seen["A3"].value == 1350 and kept["A3"].value == "=A1*A2" and kept["A3"].font.bold and kept.column_dimensions["A"].width == 31

# Changed and worked out again: the results are the new ones; an error is named with its cell.
book = load_workbook(tmp + "/out/f.xlsx")
book["Facture"]["A2"], book["Facture"]["B1"] = 500, "=1/0"
book.save(tmp + "/out/f.xlsx")
code, out = run({"path": tmp + "/out/f.xlsx"})
assert code == 0 and out["values"]["Facture!A3"] == 1500 and out["errors"] == [{"cell": "Facture!B1", "value": "#DIV/0!"}], out

open(tmp + "/out/x.xlsx", "w").write("no workbook")
for payload in [{"path": "/etc/passwd"}, {"path": tmp + "/out/none.xlsx"}, {"path": tmp + "/out/x.xlsx"}, {}, "not json"]:
    code, out = run(payload)
    assert code == 2 and "error" in out, (payload, out)
print("sheet.calc: ok")
CHECKS
