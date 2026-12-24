#!/usr/bin/env bash
set -euo pipefail
# sheet.calc: works out the formulas of a workbook of /out and writes their results in it, so a viewer that does not calculate shows them.
#   stdin:  {"path": "/out/invoice.xlsx"}
#   stdout: {"path", "formulas", "values": {"Sheet!A1": 12.5}, "errors": [{"cell", "value"}]}, or {"error"}
exec python3 -I "$(dirname "$0")/calc.py"
