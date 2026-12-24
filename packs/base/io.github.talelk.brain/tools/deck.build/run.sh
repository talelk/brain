#!/usr/bin/env bash
set -euo pipefail
# deck.build: a JSON file that says what each slide holds becomes a PowerPoint deck in /out, laid out by build.py.
#   stdin:  {"source": "/out/deck.json", "name": "deck.pptx", "template": "/work/.workspace/skills/house-style/assets/master.pptx"}
#   stdout: {"path", "slides", "bytes"}, or {"error"}
exec python3 -I "$(dirname "$0")/build.py"
