#!/usr/bin/env bash
set -euo pipefail
# register.prove: every requirement of the analysis has its row, answered, in the register workbook.
#   stdin:  {"requirements": [{"ref", "text", "mandatory"}], "register": "/out/registre-exigences.xlsx"}
#   stdout: {"clean", "expected": n, "rows": n, "to_complete": n, "problems": [...]}, or {"error"}. REGISTER_PROVE_OUT is for test.sh only.
exec python3 -I -c "$(cat <<'PY'
import json, os, re, sys


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
    asked = v["requirements"]
    path = v["register"]
    if isinstance(asked, str):
        asked = json.loads(asked)
    asked = [str(one["ref"]) if isinstance(one, dict) else str(one) for one in asked]
except (ValueError, KeyError, TypeError):
    fail("requirements is a list of {ref} and register a path")
out = os.path.realpath(os.environ.get("REGISTER_PROVE_OUT", "/out"))
real = os.path.realpath(out + path[4:] if isinstance(path, str) and path.startswith("/out/") else str(path))
if not real.startswith(out + "/") or not real.endswith(".xlsx") or not os.path.isfile(real):
    fail("register must be an existing .xlsx file under /out")
import openpyxl
try:
    sheet = openpyxl.load_workbook(real, data_only=True).worksheets[0]
except Exception as e:
    fail("the workbook cannot be read: " + str(e)[:160])

CODE = r"[A-Z]{1,8}(?:[-_.][A-Z]{1,8})*[-_.]?"


def norm(ref):
    """What a reference is found by: the code it holds, wherever it says it stands ("§3, FON-001" is FON-001), or else all its words."""
    held = set(re.findall(r"\b[A-Z]{2,8}(?:[-_.][A-Z]{1,8})*[-_.]\d+(?:[-_.]\d+)*\b", str(ref)))
    return re.sub(r"\s+", " ", held.pop() if len(held) == 1 else str(ref)).strip().casefold()


# A range of codes (REQ-DATA-001 to REQ-DATA-018, REQ-DATA-001..018) asks for a row for each of them.
def codes(ref):
    found = []
    for m in re.finditer(rf"({CODE})(\d+)\s*(?:à|au|to|until|إلى|\.\.+|…|–|—|->|→|-)\s*(?:({CODE}))?(\d+)", ref):
        first, last = int(m.group(2)), int(m.group(4))
        if (m.group(3) or m.group(1)) == m.group(1) and first < last <= first + 500:
            found += [m.group(1) + str(n).zfill(len(m.group(2))) for n in range(first, last + 1)]
    return found or [ref]


expected = list(dict.fromkeys(norm(code) for ref in asked for code in codes(ref)))
rows = [[("" if c is None else str(c).strip()) for c in row] for row in sheet.iter_rows(min_row=2, max_col=6, values_only=True)]
rows = [row for row in rows if any(row)]
problems, seen, waiting = [], {}, 0
for row in rows:
    ref, answer = row[0], row[4] if len(row) > 4 else ""
    if not ref:
        problems.append("a row has no reference in column A: " + (row[1] or answer)[:80])
        continue
    seen[norm(ref)] = seen.get(norm(ref), 0) + 1
    if not answer:
        problems.append(f"{ref}: column E, the answer, is empty")
    if re.search(r"\[\s*(?:À COMPL|A COMPL|TO COMPL|يجب)", answer, re.I):
        waiting += 1
missing = [ref for ref in expected if ref not in seen]
# One requirement of the analysis may be split into several rows; a code is one requirement and has one row.
doubled = [ref for ref, n in seen.items() if n > 1 and re.fullmatch(CODE + r"\d+", ref.upper())]
problems = [f"no row for {ref[:80]}" for ref in missing] + [f"{ref} has several rows" for ref in doubled] + problems
print(json.dumps({"clean": not problems, "expected": len(expected), "rows": len(rows), "to_complete": waiting, "problems": problems[:60]}, ensure_ascii=False))
PY
)"
