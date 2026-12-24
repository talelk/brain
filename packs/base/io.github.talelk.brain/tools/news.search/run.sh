#!/usr/bin/env bash
set -euo pipefail
# news.search: articles about something, newest first or best first, from the public news feeds of Bing and Google.
#   stdin:  {"query": "...", "language": "fr", "country": "TN", "days": 365, "max": 25, "sort": "relevance"}
#   stdout: {"query", "results": [{"title", "source", "date", "snippet", "url", "open_with"}], "unanswered": [...]}, or {"error"}
# GET only, no account. The feeds say where an article is; what it says is read with web.fetch or web.render.
exec python3 -I "$(dirname "$0")/search.py"
