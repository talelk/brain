#!/usr/bin/env bash
set -euo pipefail
# sources.prove: opens again each source a report cites, looks for the quoted words in its page, and matches the marks [1] of the report.
#   stdin:  {"sources": "/out/sources.json", "report": "/out/report.md"}
#   stdout: {"clean", "sources": n, "cited": n, "problems": [...]}, or {"error"}. SOURCES_PROVE_OUT is for test.sh only.
export HOME=/tmp XDG_CONFIG_HOME=/tmp XDG_CACHE_HOME=/tmp
exec python3 -I "$(dirname "$0")/prove.py"
