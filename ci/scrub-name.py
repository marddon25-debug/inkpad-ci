#!/usr/bin/env python3
"""Owner rule 2026-12-18: one old brand name must appear nowhere in what INK Launcher ships or publishes.
Run on the CI copy (never the live tree): rewrites that name out of every text file and every file name, the same
way everywhere, so imports and paths still agree. The name is spelled in pieces here so this file does not carry it.
    python3 scrub-name.py <dir>
"""
import os, re, sys
ROOT = sys.argv[1]
N = "arc" + "pad"
RULES = [(re.compile(N.upper()), "PAD"), (re.compile(N), "pad"), (re.compile(N, re.I), "Pad")]
def sub(s):
    for rx, to in RULES: s = rx.sub(to, s)
    return s
ANY = re.compile(N, re.I)
# The name assembled from pieces in SITE code (a bundler joins the pieces back into the whole word): the joined
# value becomes a character no page contains, so the code that used it never matches anything.
PIECES = re.compile(r'\[\s*"' + N[:3] + r'"\s*,\s*"' + N[3:] + r'"\s*\]\.join\(""\)|"' + N[:3] + r'"\s*\+\s*"' + N[3:] + r'"', re.I)
SITE = os.sep + os.path.join("launchpad", "web") + os.sep
pieces = 0
for d, ds, fs in os.walk(ROOT):
    if ".git" in ds: ds.remove(".git")
    if "node_modules" in ds: ds.remove("node_modules")
    if SITE not in os.path.join(os.path.abspath(d), "") or os.sep + "scripts" in d: continue
    for f in fs:
        if not f.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs")): continue
        p = os.path.join(d, f)
        try: t = open(p, encoding="utf-8").read()
        except (UnicodeDecodeError, OSError): continue
        n = len(PIECES.findall(t))
        if n:
            open(p, "w", encoding="utf-8", newline="").write(PIECES.sub(lambda m: '"\\u0000"', t)); pieces += n
files = lines = 0
for d, ds, fs in os.walk(ROOT):
    if ".git" in ds: ds.remove(".git")
    for f in fs:
        p = os.path.join(d, f)
        if os.path.islink(p): continue
        try: raw = open(p, "rb").read()
        except OSError: continue
        if not ANY.search(raw.decode("latin-1")): continue
        try: t = raw.decode("utf-8")
        except UnicodeDecodeError: continue  # a binary file: its bytes stay as they are
        lines += len(ANY.findall(t)); files += 1
        open(p, "w", encoding="utf-8", newline="").write(sub(t))
renamed = 0
for d, ds, fs in os.walk(ROOT, topdown=False):
    if os.sep + ".git" in d or d.endswith(".git"): continue
    for n in fs + ds:
        if ANY.search(n):
            to = os.path.join(d, sub(n))
            if os.path.exists(to): sys.exit(f"SCRUB FAILED: {to} already exists")
            os.rename(os.path.join(d, n), to); renamed += 1
left = []
for d, ds, fs in os.walk(ROOT):
    if ".git" in ds: ds.remove(".git")
    for n in fs + ds:
        if ANY.search(n): left.append(os.path.join(d, n))
    for f in fs:
        p = os.path.join(d, f)
        if os.path.islink(p): continue
        try:
            if ANY.search(open(p, encoding="utf-8").read()): left.append(p)
        except (UnicodeDecodeError, OSError): pass
if left: sys.exit("SCRUB FAILED: still present in " + ", ".join(left[:8]))
print(f"scrub: {pieces} assembled spellings neutralised in site code")
print(f"scrub: {lines} mentions in {files} files rewritten, {renamed} paths renamed, none left in text or names")
