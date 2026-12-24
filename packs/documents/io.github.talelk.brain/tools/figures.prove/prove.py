"""A figure is proven when the script gives it again from the data and the report says that figure. FIGURES_PROVE_OUT is for test.sh only."""
import json, math, os, re, shutil, subprocess, sys, tempfile


def fail(why):
    print(json.dumps({"error": why}, ensure_ascii=False))
    sys.exit(2)


try:
    v = json.load(sys.stdin)
except ValueError:
    fail("the input is not JSON")
out = os.path.realpath(os.environ.get("FIGURES_PROVE_OUT", "/out"))


def inside(key, default):
    path = (v.get(key) if isinstance(v, dict) else None) or default
    if not isinstance(path, str) or "\x00" in path:
        fail(key + " must be text")
    real = os.path.realpath(path if not path.startswith("/out/") else out + path[4:])
    if not (real + "/").startswith(out + "/") or not os.path.isfile(real):
        fail(f"{key} must be an existing file under /out: {path[:120]}")
    return real


script, figures, report = inside("script", "/out/analysis.py"), inside("figures", "/out/figures.json"), inside("report", "/out/report.md")
try:
    was = json.load(open(figures, encoding="utf-8"))
except ValueError as e:
    fail("figures is not valid JSON: " + str(e)[:160])


def flat(value, at=""):
    if isinstance(value, dict):
        for k, w in value.items():
            yield from flat(w, f"{at}.{k}" if at else str(k))
    elif isinstance(value, list):
        for i, w in enumerate(value):
            yield from flat(w, f"{at}[{i}]")
    else:
        yield at, value


# Run again where the figures it gave are not there to be copied. What the script writes stays in the copy.
tmp = tempfile.mkdtemp()
kept = os.path.join(tmp, "kept")
shutil.copytree(out, kept)
try:
    os.remove(figures)
    try:
        ran = subprocess.run([sys.executable, script], cwd=out, capture_output=True, timeout=150, env={**os.environ, "HOME": tmp, "MPLBACKEND": "Agg", "MPLCONFIGDIR": tmp})
        said = (ran.stderr or ran.stdout).decode("utf-8", "replace").strip()[-500:]
        why = f"the script failed (exit {ran.returncode}): {said}" if ran.returncode else None if os.path.isfile(figures) else "the script did not write " + os.path.basename(figures)
    except subprocess.TimeoutExpired:
        why = "the script ran longer than 150 seconds"
    now = None
    if why is None:
        try:
            now = json.load(open(figures, encoding="utf-8"))
        except ValueError:
            why = "the script wrote figures that are not valid JSON"
finally:
    # /out is given back as it was, whatever the script did there.
    for entry in os.listdir(out):
        path = os.path.join(out, entry)
        shutil.rmtree(path) if os.path.isdir(path) and not os.path.islink(path) else os.remove(path)
    shutil.copytree(kept, out, dirs_exist_ok=True)
    shutil.rmtree(tmp, ignore_errors=True)
if why:
    fail(why)
before, after = dict(flat(was)), dict(flat(now))
same = lambda a, b: a == b or (all(isinstance(q, (int, float)) and not isinstance(q, bool) for q in (a, b)) and math.isclose(a, b, rel_tol=1e-6, abs_tol=1e-6))
changed = [{"figure": k, "was": before.get(k), "now": after.get(k)} for k in [*before, *(k for k in after if k not in before)] if k not in after or k not in before or not same(before[k], after[k])]

known = {abs(float(w)) for w in after.values() if isinstance(w, (int, float)) and not isinstance(w, bool)}
known |= {float(len(w)) for w in [now, *(now.values() if isinstance(now, dict) else [])] if isinstance(w, (list, dict))}
words = " ".join(str(w) for w in [*after, *after.values()] if isinstance(w, str))
text = open(report, encoding="utf-8", errors="replace").read()
text = re.sub(r"```.*?```|`[^`\n]*`|!?\[[^\]]*\]\([^)]*\)|<!--.*?-->|https?://\S+", " ", text, flags=re.S)
unproven, count = [], 0
number = re.compile(r"(?<![\w.,/-])(\d{1,3}(?:[   ' ,.]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(\s?(?:%|k\b|K\b|M\b|Md\b|millions?\b|milliards?\b|billions?\b))?(?![\w/-])")
SCALE = {"k": 1e3, "m": 1e6, "million": 1e6, "millions": 1e6, "md": 1e9, "milliard": 1e9, "milliards": 1e9, "billion": 1e9, "billions": 1e9}
for line_at, line in enumerate(text.split("\n"), 1):
    line = re.sub(r"^\s*(?:#+\s*)?\d+(?:\.\d+)*[.)]?\s+(?=\S)", " ", line) if re.match(r"^\s*(?:#+\s*)?\d+(?:\.\d+)*[.)]\s|^\s*#", line) else line
    for m in number.finditer(line):
        raw, unit = m.group(1), (m.group(2) or "").strip().lower()
        # 1,234 and 1.234 can be read two ways: either reading may be the proven one.
        bare = re.sub(r"[   ']", "", raw)
        read = set()
        if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", bare):
            read.add(float(re.sub(r"[.,]", "", bare)))
        if len(re.findall(r"[.,]", bare)) <= 1:
            read.add(float(bare.replace(",", ".")))
        else:
            whole, _, end = re.sub(r"[.,](?=\d{3}(?:\D|$))", "", bare).replace(",", ".").partition(".")
            read.add(float(whole + ("." + end if end else "")))
        places = len(re.split(r"[.,]", bare)[-1]) if re.search(r"[.,]\d+$", bare) and not re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", bare) else 0
        # Small counts, years and dates are words more than figures.
        if not unit and all(n <= 10 and n == int(n) for n in read) or any(1990 <= n <= 2100 for n in read) and not unit and places == 0 or raw in words.split():
            continue
        count += 1
        times = SCALE.get(unit, 1)
        near = lambda n, k: abs(n - k) <= 0.5000001 * 10 ** -places or (k > 1000 and places == 0 and bare.endswith("00") and abs(n - k) <= 0.5000001 * 10 ** (len(bare) - len(bare.rstrip("0"))))
        if not any(near(n, k / times) or (unit == "%" and near(n, k * 100)) for n in read for k in known):
            unproven.append({"line": line_at, "number": (raw + " " + unit).strip(), "in": line.strip()[max(0, m.start() - 40):m.end() + 30]})
print(json.dumps({"clean": not changed and not unproven, "figures": len(after), "numbers": count, "changed": changed[:30], "unproven": unproven[:40]}, ensure_ascii=False))
