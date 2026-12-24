#!/usr/bin/env bash
set -euo pipefail
# Proves prove.py on temporary folders, with python3 alone: no network and nothing outside them.

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/out/data"

FIGURES_PROVE_OUT="$tmp/out" python3 - "$here/run.sh" "$tmp/out" <<'CHECKS'
import json, os, subprocess, sys

script, out = sys.argv[1], sys.argv[2]

def run(payload):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

open(out + "/data/a.csv", "w").write("who,amount\nA,1200.5\nB,34000\nA,800\n")
code = f"""import csv, json
rows = list(csv.DictReader(open("{out}/data/a.csv")))
total = sum(float(r["amount"]) for r in rows)
a = sum(float(r["amount"]) for r in rows if r["who"] == "A")
json.dump({{"rows": len(rows), "total": total, "share_a": a / total, "top": "B"}}, open("{out}/figures.json", "w"))
"""
open(out + "/analysis.py", "w").write(code)
subprocess.run([sys.executable, out + "/analysis.py"], check=True)
open(out + "/report.md", "w", encoding="utf-8").write("# 1. Rapport 2026\n\nLe total est de 36 000,5 DT, soit 36 k ; A en prend 5,6 %.\n\n2. Trois lignes, en 2025.\n")
code_, res = run({})
assert code_ == 0 and res["clean"] is True and res["numbers"] == 3 and res["figures"] == 4, res

# A number nobody worked out is named with its line.
open(out + "/report.md", "a", encoding="utf-8").write("\nB a gagné 47 marchés.\n")
code_, res = run({"script": "/out/analysis.py"})
assert code_ == 0 and res["clean"] is False and [u["number"] for u in res["unproven"]] == ["47"], res

# A figure written by hand is not the one the script gives; what /out held is put back.
json.dump({"rows": 3, "total": 99999, "share_a": 0.055568, "top": "B"}, open(out + "/figures.json", "w"))
code_, res = run({})
assert res["clean"] is False and "total" in [c["figure"] for c in res["changed"]], res
assert json.load(open(out + "/figures.json"))["total"] == 99999 and sorted(os.listdir(out)) == ["analysis.py", "data", "figures.json", "report.md"]

open(out + "/analysis.py", "w").write("raise SystemExit('no data')")
for payload in [{}, {"script": "/etc/passwd"}, {"report": out + "/none.md"}, "not json"]:
    code_, res = run(payload)
    assert code_ == 2 and "error" in res, (payload, res)
print("figures.prove: ok")
CHECKS
