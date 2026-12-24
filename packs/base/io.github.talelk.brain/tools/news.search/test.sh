#!/usr/bin/env bash
set -euo pipefail
# Proves search.py with a stub curl that answers as the two feeds do: no network.

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
for url; do :; done
printf '%s\n' "$url" >>"$ASKED"
[ "${DOWN:-}" = "all" ] && exit 28
case "$url" in
  https://news.google.com/*) cat <<'XML'
<rss><channel><item><title>Une banque ouvre un assistant - Le Journal</title><link>https://news.google.com/rss/articles/AAA</link><pubDate>Tue, 08 Dec 2026 08:00:00 GMT</pubDate><source url="https://journal.example">Le Journal</source></item>
<item><title>Un article seul - La Revue</title><link>https://news.google.com/rss/articles/BBB</link><pubDate>Mon, 05 Jan 2015 08:00:00 GMT</pubDate><source>La Revue</source></item></channel></rss>
XML
  ;;
  *first=1) cat <<'XML'
<rss xmlns:News="https://x"><channel><item><title>Une banque ouvre un assistant</title><link>http://www.bing.com/news/apiclick.aspx?ref=F&amp;url=https%3a%2f%2fjournal.example%2fa&amp;c=1</link><description>Elle l&amp;#39;ouvre &lt;b&gt;demain&lt;/b&gt;.</description><pubDate>Tue, 08 Dec 2026 09:00:00 GMT</pubDate><News:Source>Journal</News:Source></item></channel></rss>
XML
  ;;
  *) exit 28 ;;
esac
STUB
chmod +x "$tmp/bin/curl"

ASKED="$tmp/asked" PATH="$tmp/bin:$PATH" python3 - "$here/run.sh" "$tmp/asked" <<'CHECKS'
import json, os, subprocess, sys

script, asked = sys.argv[1], sys.argv[2]

def run(payload, **env):
    r = subprocess.run(["bash", script], input=payload if isinstance(payload, str) else json.dumps(payload), capture_output=True, text=True, env={**os.environ, **env})
    assert r.stdout, r.stderr
    return r.returncode, json.loads(r.stdout)

code, res = run({"query": "assistant banque", "language": "fr", "country": "TN"})
assert code == 0 and [r["title"] for r in res["results"]] == ["Une banque ouvre un assistant", "Un article seul"], res
# Found by both, it is kept once with the link that leads to its page.
first, second = res["results"]
assert first == {"title": "Une banque ouvre un assistant", "source": "Journal", "date": "2026-12-08", "snippet": "Elle l'ouvre demain .", "url": "https://journal.example/a", "open_with": "web.fetch"}, first
assert second["open_with"].startswith("web.render") and second["source"] == "La Revue", second
assert res["unanswered"] == ["Bing News"] and "gl=TN" in open(asked).read(), res
assert len(run({"query": "assistant banque", "max": 1})[1]["results"]) == 1

for payload, env in [({"query": ""}, {}), ({"query": "x y", "language": "french"}, {}), ({"query": "x y", "days": 0}, {}), ({"query": "x y", "max": 100}, {}), ("nope", {}), ({"query": "x y"}, {"DOWN": "all"})]:
    code, res = run(payload, **env)
    assert code == 2 and "error" in res, (payload, res)
print("news.search: ok")
CHECKS
