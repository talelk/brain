#!/usr/bin/env bash
set -euo pipefail
# Proves run.sh on workbooks made here, in a temporary folder: no network.

here="$(cd "$(dirname "$0")" && pwd)"
if ! python3 -c "import openpyxl" 2>/dev/null; then
  echo "register.prove: skipped (needs openpyxl, which the tool sandbox image has)"
  exit 0
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

REGISTER_PROVE_OUT="$tmp" python3 - "$here/run.sh" "$tmp" <<'CHECKS'
import json, subprocess, sys
import openpyxl

script, tmp = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

def register(rows):
    wb = openpyxl.Workbook()
    for row in [["Ref", "Exigence", "Obligatoire", "Statut", "Réponse", "Où"], *rows]:
        wb.active.append(row)
    wb.save(tmp + "/r.xlsx")

asked = [{"ref": "REQ-DATA-001 à REQ-DATA-003", "text": "x"}, {"ref": "Art. 12, p. 4", "text": "y"}, {"ref": "SEC-01..02", "text": "z"}]
full = [["REQ-DATA-001", "a", "oui", "couvert", "Oui", "2.1"], ["REQ-DATA-002", "a", "oui", "à compléter", "[À COMPLÉTER : le nom]", "2.1"], ["REQ-DATA-003", "a", "oui", "couvert", "Oui", "2.1"],
        ["art. 12,  p. 4", "b", "non", "couvert", "Oui", "3"], ["Art. 12, p. 4", "c", "non", "couvert", "Oui", "3"], ["SEC-01", "", "oui", "couvert", "Oui", "4"], ["SEC-02", "", "oui", "couvert", "Oui", "4"]]
register(full)
code, res = run({"requirements": asked, "register": "/out/r.xlsx"})
assert code == 0 and res == {"clean": True, "expected": 6, "rows": 7, "to_complete": 1, "problems": []}, res
# As text, which is how an earlier step's result may arrive.
assert run({"requirements": json.dumps(asked), "register": "/out/r.xlsx"})[1]["clean"] is True

# A code is one requirement wherever the analysis or the register says it stands; a reference without one is found by its words.
register([["FON-001", "a", "oui", "couvert", "Oui", "3.1"], ["§4, TEC-002", "b", "oui", "couvert", "Oui", "3.2"], ["§5, Équipe", "c", "oui", "couvert", "Oui", "5"]])
assert run({"requirements": [{"ref": "§3, FON-001"}, {"ref": "TEC-002"}, {"ref": "§5, équipe"}], "register": "/out/r.xlsx"})[1]["clean"] is True
code, res = run({"requirements": [{"ref": "§3, FON-002"}, {"ref": "§5"}], "register": "/out/r.xlsx"})
assert res["problems"] == ["no row for fon-002", "no row for §5"], res

register([full[0], full[0], ["REQ-DATA-002", "a", "oui", "couvert", None, "2"], *full[3:]])
code, res = run({"requirements": asked, "register": "/out/r.xlsx"})
assert code == 0 and res["clean"] is False and res["problems"] == ["no row for req-data-003", "req-data-001 has several rows", "REQ-DATA-002: column E, the answer, is empty"], res

for payload in [{}, {"requirements": asked, "register": "/etc/hostname"}, {"requirements": "x", "register": "/out/r.xlsx"}, "no"]:
    code, res = run(payload)
    assert code == 2 and "error" in res, (payload, res)
print("register.prove: ok")
CHECKS
