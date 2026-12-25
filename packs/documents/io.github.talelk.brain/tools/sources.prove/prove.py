import html, json, os, re, subprocess, sys, unicodedata
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit

FEEDS = ("news.google.com", "www.bing.com", "www.google.com", "duckduckgo.com")


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
out = os.path.realpath(os.environ.get("SOURCES_PROVE_OUT", "/out"))


def text_of(name, default):
    path = (v.get(name) if isinstance(v, dict) else None) or default
    real = os.path.realpath(out + path[4:] if isinstance(path, str) and path.startswith("/out/") else str(path))
    if not real.startswith(out + "/") or not os.path.isfile(real):
        fail(f"{name} must be an existing file under /out")
    return open(real, encoding="utf-8", errors="replace").read()


report = text_of("report", "/out/report.md")
try:
    sources = json.loads(text_of("sources", "/out/sources.json"))
    assert isinstance(sources, list) and all(isinstance(s, dict) for s in sources)
except (ValueError, AssertionError):
    fail("sources is a JSON list of {id, title, publisher, date, url, quote}")
if not 1 <= len(sources) <= 60:
    fail("a report has from 1 to 60 sources")

# Case, accents, spaces and the many forms of quotes and dashes do not make two texts different.
norm = lambda s: re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKD", s).translate(dict.fromkeys(range(0x300, 0x370))).casefold()).strip()


def page_text(raw):
    text = raw.decode("utf-8", "replace")
    text = re.sub(r"(?is)<(script|style|template)\b[^>]*>.*?</\1\s*>|<!--.*?-->", " ", text)
    text = re.sub(r"(?s)</?(?:a|b|i|em|strong|span|sup|sub|u|mark|abbr|font)\b[^>]*>", "", text)
    return html.unescape(re.sub(r"(?s)<[^>]+>", " ", text))


def fetched(url):
    ran = subprocess.run(["curl", "-q", "--silent", "--location", "--max-redirs", "5", "--proto", "=https", "--proto-redir", "=https", "--max-time", "20", "--max-filesize", "8000000",
                          "--user-agent", "brain-web-fetch/1", "--write-out", "\n%{http_code}", "--", url], capture_output=True)
    body, _, status = ran.stdout.rpartition(b"\n")
    if ran.returncode or not status.startswith(b"2"):
        return None
    if body[:5] == b"%PDF-":
        return subprocess.run(["pdftotext", "-", "-"], input=body, capture_output=True).stdout.decode("utf-8", "replace")
    return page_text(body)


def rendered(urls):
    """The pages that say nothing without a browser, one after the other."""
    seen = {}
    if not urls:
        return seen
    try:
        from playwright.sync_api import Error, sync_playwright
    except ImportError:
        return seen
    raw = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    options = {"executable_path": os.environ.get("WEB_RENDER_BROWSER", "/usr/bin/chromium"), "args": ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"]}
    if raw:
        p = urlsplit(raw)
        options["proxy"] = {"server": f"{p.scheme}://{p.hostname}:{p.port}", **({"username": p.username, "password": p.password or ""} if p.username else {})}
    try:
        with sync_playwright() as driver:
            browser = driver.chromium.launch(**options)
            for url in urls[:12]:
                page = browser.new_page()
                try:
                    page.goto(url, wait_until="domcontentloaded", timeout=12000)
                    page.wait_for_timeout(2500)
                    seen[url] = page.evaluate("document.body ? document.body.textContent : ''")
                except Error:
                    pass
                page.close()
            browser.close()
    except Error:
        pass
    return seen


problems, asked = [], {}
for at, s in enumerate(sources, 1):
    name, url, quote = str(s.get("id", at)), s.get("url"), s.get("quote")
    if not isinstance(url, str) or not re.fullmatch(r"https://[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?(?:[/?#][\x21-\x7e]*)?", url):
        problems.append(f"source {name}: the url is not a plain https address")
    elif urlsplit(url).hostname in FEEDS:
        problems.append(f"source {name}: the url is a search engine's, not the article's: give the article's own address")
    elif not isinstance(quote, str) or not 25 <= len(quote.strip()) <= 600:
        problems.append(f"source {name}: quote is 25 to 600 characters copied from the page")
    elif name in asked:
        problems.append(f"source {name}: two sources have this id")
    else:
        asked[name] = (url, norm(quote))
urls = list(dict.fromkeys(url for url, _ in asked.values()))
with ThreadPoolExecutor(6) as pool:
    pages = dict(zip(urls, pool.map(fetched, urls)))
holds = lambda text, quote: text is not None and quote in norm(text)
again = rendered(list(dict.fromkeys(url for url, quote in asked.values() if not holds(pages[url], quote))))
for name, (url, quote) in asked.items():
    if holds(pages[url], quote) or holds(again.get(url), quote):
        continue
    problems.append(f"source {name}: the page does not open: {url[:120]}" if pages[url] is None and not (again.get(url) or "").strip() else f"source {name}: its page does not say the words quoted: {url[:120]}")

plain = re.sub(r"```.*?```|`[^`\n]*`|\]\([^)]*\)", " ", report, flags=re.S)
cited = {one for group in re.findall(r"\[(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)\]", plain) for one in re.split(r"\s*[,;]\s*", group)}
known = {str(s.get("id", at)) for at, s in enumerate(sources, 1)}
problems += [f"the report cites [{one}], which is not among the sources" for one in sorted(cited - known, key=int)] + [f"source {one} is cited nowhere in the report" for one in sorted(known - cited)]
print(json.dumps({"clean": not problems, "sources": len(sources), "cited": len(cited & known), "problems": problems[:40]}, ensure_ascii=False))
