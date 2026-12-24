#!/usr/bin/env bash
set -euo pipefail
# doc.build: a Markdown file of /work or /out becomes a Word, PDF or HTML document in /out (build.py). A slide deck is deck.build's.
#   stdin:  {"source": "/out/offer.md", "format": "docx|pdf|html", "name": "offer.docx", "title": "...", "template": "/work/.../letterhead.docx", "toc": true}
#   stdout: {"path", "format", "bytes"}, or {"error"}
exec python3 -I "$(dirname "$0")/build.py"
