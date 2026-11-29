#!/usr/bin/env bash
set -euo pipefail
# github.issue-comment: see tool.toml. Reads one JSON object on stdin, writes one on stdout.
# A refused input or a failed call prints {"error": "..."} and exits 2.
# The GitHub secret arrives as BRAIN_SECRET_GITHUB and is never put in an argument or an output.

exec python3 -I -c '

import json, os, re, subprocess, sys, tempfile

def fail(why, unsure=False):
    print(json.dumps({"error": why, **({"unknown": True} if unsure else {})}))
    sys.exit(2)

try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
if not isinstance(v, dict):
    fail("the input must be a JSON object")
repo = v.get("repo")
if not isinstance(repo, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}", repo):
    fail("repo must be owner/name")
if any(part.strip(".") == "" for part in repo.split("/")):
    fail("repo must be owner/name")
number = v.get("number")
if isinstance(number, bool) or not isinstance(number, int) or number < 1:
    fail("number must be a whole number from 1")
token = os.environ.get("BRAIN_SECRET_GITHUB", "")
if not token:
    fail("the github secret is not available to this tool")

def api(method, path, body=None):
    """One call to the GitHub API; returns (status, parsed JSON or None). The token never appears in an argument."""
    with tempfile.TemporaryDirectory() as tmp:
        header = os.path.join(tmp, "header")
        with open(header, "w") as handle:
            handle.write("Authorization: Bearer " + token + "\n")
        out = os.path.join(tmp, "body")
        cmd = ["curl", "-q", "--silent", "--show-error", "--proto", "=https", "--max-time", "20", "--max-filesize", "5000000",
               "--user-agent", "brain-github-tool/1", "--request", method,
               "--header", "@" + header, "--header", "Accept: application/vnd.github+json", "--header", "X-GitHub-Api-Version: 2022-11-28",
               "--output", out, "--write-out", "%{http_code}"]
        data = None
        if body is not None:
            cmd += ["--header", "Content-Type: application/json", "--data-binary", "@-"]
            data = json.dumps(body)
        cmd += ["--", "https://api.github.com/repos/" + repo + path]
        r = subprocess.run(cmd, input=data, capture_output=True, text=True)
        # Exit codes 5 to 7: the name did not resolve or nothing answered, so nothing was sent. A change sent with no answer back may have been made.
        if r.returncode != 0:
            fail("the request failed (curl exit %d): %s" % (r.returncode, r.stderr[:200].replace("\n", " ").strip() or "no detail"), method != "GET" and r.returncode not in (5, 6, 7))
        status = int(r.stdout.strip() or 0)
        try:
            with open(out) as handle:
                parsed = json.loads(handle.read() or "null")
        except ValueError:
            parsed = None
        return status, parsed

def need(status, parsed, ok=(200, 201), changes=False):
    if status not in ok:
        message = parsed.get("message") if isinstance(parsed, dict) else None
        fail("GitHub answered %d%s" % (status, ": " + str(message)[:200] if message else ""), changes and (status == 408 or status >= 500))
    return parsed

def cut(text, n=8000):
    text = text or ""
    return text if len(text) <= n else text[:n] + "[cut: %d more characters]" % (len(text) - n)

def who(user):
    return (user or {}).get("login", "")

text = v.get("body")
if not isinstance(text, str) or not text.strip() or len(text) > 20000:
    fail("body must be text of 1 to 20000 characters")
c = need(*api("POST", "/issues/%d/comments" % number, {"body": text}), changes=True)
print(json.dumps({"id": c["id"], "url": c["html_url"]}))
'
