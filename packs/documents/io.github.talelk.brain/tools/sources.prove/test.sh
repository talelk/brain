#!/usr/bin/env bash
set -euo pipefail
# Proves prove.py with a stub curl: no network. Pages that need a browser are left out here.

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/out"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
for url; do :; done
case "$url" in
  https://a.example/*) printf '<html><style>x{}</style><p>La banque a <b>ouvert</b> un assistant &agrave; ses clients, le 3&nbsp;mars 2026.</p>\n200' ;;
  https://b.example/*) printf 'not found\n404' ;;
  *) exit 7 ;;
esac
STUB
chmod +x "$tmp/bin/curl"

PATH="$tmp/bin:$PATH" SOURCES_PROVE_OUT="$tmp/out" WEB_RENDER_BROWSER=/none python3 - "$here/run.sh" "$tmp/out" <<'CHECKS'
import json, subprocess, sys

script, out = sys.argv[1], sys.argv[2]

def run(sources, report, payload=None):
    json.dump(sources, open(out + "/sources.json", "w"))
    open(out + "/report.md", "w").write(report)
    r = subprocess.run(["bash", script], input=json.dumps(payload or {}), capture_output=True, text=True)
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

good = {"id": 1, "url": "https://a.example/x", "quote": "La banque a ouvert un assistant à ses clients"}
code, res = run([good], "# Report\n\nA bank opened an assistant [1].\n")
assert code == 0 and res == {"clean": True, "sources": 1, "cited": 1, "problems": []}, res

code, res = run([good, {**good, "id": 2, "quote": "La banque a fermé son assistant hier soir"}, {**good, "id": 3, "url": "https://b.example/"},
                 {**good, "id": 4, "url": "https://news.google.com/rss/articles/x"}, {**good, "id": 5, "quote": "court"}], "Seen [1, 2] and [3][4] and [9].")
assert code == 0 and res["clean"] is False and res["cited"] == 4, res
for words in ["source 2: its page does not say", "source 3: the page does not open", "source 4: the url is a search engine's", "source 5: quote is", "cites [9]", "source 5 is cited nowhere"]:
    assert any(words in p for p in res["problems"]), (words, res)

for sources, payload in [([], None), ({}, None), ([good], {"report": "/etc/passwd"})]:
    code, res = run(sources, "x", payload)
    assert code == 2 and "error" in res, res
print("sources.prove: ok")
CHECKS
