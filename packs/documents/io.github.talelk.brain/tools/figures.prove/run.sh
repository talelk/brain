#!/usr/bin/env bash
set -euo pipefail
# figures.prove: runs an analysis again on a copy of /out and compares; then looks up each number of the report among the figures.
#   stdin:  {"script": "/out/analysis.py", "figures": "/out/figures.json", "report": "/out/report.md"}
#   stdout: {"clean", "figures": n, "numbers": n, "changed": [...], "unproven": [...]}, or {"error"}
exec python3 -I "$(dirname "$0")/prove.py"
