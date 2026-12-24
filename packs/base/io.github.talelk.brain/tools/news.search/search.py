import datetime, email.utils, html, json, re, subprocess, sys, unicodedata
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlencode, urlparse


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(v, dict) or not isinstance(v.get("query"), str) or not 2 <= len(v["query"].strip()) <= 300:
    fail("query must be text of 2 to 300 characters")
query, language, country = v["query"].strip(), v.get("language") or "fr", v.get("country") or ""
days, most, order = v.get("days"), v.get("max") or 25, v.get("sort") or "relevance"
if not re.fullmatch(r"[a-z]{2}", str(language)) or not re.fullmatch(r"(?:[A-Z]{2})?", str(country)):
    fail("language is two small letters (fr) and country two capitals (TN)")
if days is not None and (isinstance(days, bool) or not isinstance(days, int) or not 1 <= days <= 3650):
    fail("days must be a whole number from 1 to 3650")
if isinstance(most, bool) or not isinstance(most, int) or not 1 <= most <= 60:
    fail("max must be a whole number from 1 to 60")
if order not in ("relevance", "date"):
    fail("sort is relevance or date")

region = country or {"fr": "FR", "en": "US", "ar": "EG"}.get(language, language.upper())
feeds = [("Google News", "https://news.google.com/rss/search?" + urlencode({"q": query + (f" when:{days}d" if days else ""), "hl": language, "gl": region, "ceid": f"{region}:{language}"}))]
feeds += [("Bing News", "https://www.bing.com/news/search?" + urlencode({"q": query, "format": "rss", "setlang": language, "first": first})) for first in (1, 11, 21)]


def read(feed):
    ran = subprocess.run(["curl", "-q", "--silent", "--show-error", "--location", "--max-redirs", "3", "--proto", "=https", "--proto-redir", "=https", "--max-time", "20",
                          "--max-filesize", "4000000", "--user-agent", "brain-news-search/1", "--", feed[1]], capture_output=True)
    if ran.returncode or b"<!DOCTYPE" in ran.stdout[:400] or b"<!ENTITY" in ran.stdout:
        return None
    try:
        return ET.fromstring(ran.stdout).findall(".//item")
    except ET.ParseError:
        return None


plain = lambda s: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", html.unescape(s or "")))).strip()
key = lambda s: re.sub(r"\W+", "", unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower() or s)[:60]
with ThreadPoolExecutor(4) as pool:
    answers = list(pool.map(read, feeds))
unanswered = sorted({name for (name, _), items in zip(feeds, answers) if items is None})
if len(unanswered) == 2:
    fail("no news feed answered: try again later, or read a known site with web.fetch")
since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days) if days else None
found, ranks = {}, {}
for (name, _), items in zip(feeds, answers):
    for rank, item in enumerate(items or []):
        title, link, source = plain(item.findtext("title")), (item.findtext("link") or "").strip(), ""
        for child in item:
            if child.tag.split("}")[-1].lower() == "source":
                source = plain(child.text)
        if name == "Google News":
            title = title[: -len(source) - 3] if source and title.endswith(" - " + source) else title
        else:
            link = parse_qs(urlparse(link).query).get("url", [link])[0]
        try:
            when = email.utils.parsedate_to_datetime(item.findtext("pubDate"))
            when = when if when.tzinfo else when.replace(tzinfo=datetime.timezone.utc)
        except (TypeError, ValueError):
            when = None
        if not title or not link.startswith(("https://", "http://")) or (since and when and when < since):
            continue
        k, ranks[key(title)] = key(title), min(rank, ranks.get(key(title), 999))
        # The same article in both feeds is kept once, with the link that leads to its page.
        if k in found and name == "Google News":
            continue
        found[k] = {"title": title[:300], "source": source or urlparse(link).netloc, "date": when.date().isoformat() if when else "", "snippet": "" if name == "Google News" else plain(item.findtext("description"))[:300],
                    "url": re.sub(r"^http://", "https://", link), "open_with": "web.render, with wait_ms 8000" if name == "Google News" else "web.fetch"}
ranked = sorted(found, key=lambda k: ranks[k]) if order == "relevance" else sorted(found, key=lambda k: found[k]["date"], reverse=True)
print(json.dumps({"query": query, "results": [found[k] for k in ranked[:most]], "unanswered": unanswered}, ensure_ascii=False))
