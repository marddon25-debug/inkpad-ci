#!/usr/bin/env python3
"""Per-leg gas of the bundle entry points, from the rehearsal's bundle() smoke broadcasts.

    python3 rehearsal-only/bundle-gas.py <runs dir with run-<chain>/smoke-bundle-<chain>.json> ...

The smoke sends (2026-10-15, 200-wallet bundles): launchAndBuy with 1 and 21 fresh legs,
bundleBuyCurveMin with 1 and 21, bundleBuyV3LPMin with 1 and 11 - worst case (2% tax, a 30% launch
tax premium, a holders split, the bundler's first-day max-buy probe on). Per leg = (big - small) /
(legs difference); base = small - per leg. Prints one row per chain and the maximum over chains,
which is what web/lib/bundle/evmCapacity.ts BUNDLE_GAS carries (rounded up).
"""
import glob, json, os, sys


def legs(tx):
    # the recipients array is the 2nd argument of the bundler calls, the 2nd of launchAndBuy too
    args = tx.get("arguments") or []
    for a in args:
        if isinstance(a, str) and a.startswith("[") and "0x" in a:
            return a.count("0x")
    return None


def one(path):
    d = json.load(open(path))
    gas = {r["transactionHash"]: int(r["gasUsed"], 16) for r in d.get("receipts", [])}
    rows = {}
    for t in d.get("transactions", []):
        fn = (t.get("function") or "").split("(")[0]
        if fn not in ("launchAndBuy", "bundleBuyCurveMin", "bundleBuyV3LPMin"):
            continue
        n = legs(t)
        g = gas.get(t.get("hash"))
        if n and g:
            rows.setdefault(fn, {})[n] = g
    out = {}
    for fn, by in rows.items():
        if len(by) < 2:
            continue
        lo, hi = min(by), max(by)
        per = (by[hi] - by[lo]) / (hi - lo)
        out[fn] = {"base": round(by[lo] - per * lo), "perLeg": round(per), "raw": by}
    return out


paths = []
for a in sys.argv[1:]:
    paths += glob.glob(os.path.join(a, "run-*", "smoke-bundle-*.json")) if os.path.isdir(a) else [a]
mx = {}
for p in sorted(paths):
    chain = os.path.basename(p)[len("smoke-bundle-"):-len(".json")]
    r = one(p)
    print(chain, json.dumps({k: {"base": v["base"], "perLeg": v["perLeg"]} for k, v in r.items()}))
    for fn, v in r.items():
        m = mx.setdefault(fn, {"base": 0, "perLeg": 0})
        m["base"] = max(m["base"], v["base"])
        m["perLeg"] = max(m["perLeg"], v["perLeg"])
print("MAX", json.dumps(mx))
