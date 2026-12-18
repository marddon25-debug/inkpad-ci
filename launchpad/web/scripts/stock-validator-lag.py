#!/usr/bin/env python3
"""Owner 2026-12-15: measure how far behind the bridge validators really run, before anyone argues about the 90 s rule.
Read-only and light: every 20 s it asks each validator's public signature store whether the next message index is
signed (7 small HTTP requests, no RPC, no keys), and appends one line per newly signed index to a JSONL file:
  {"t": unix seconds, "lane": "in"|"out", "v": validator, "i": index}
Summarise with: python3 -I scripts/stock-validator-lag.py --report FILE
Usage: python3 -I scripts/stock-validator-lag.py FILE [hours=24]"""
import json, subprocess, sys, time

LANES = {
  "in": {"need": 3, "start": 16093, "v": {  # stock chain -> Starknet
    "Mitosis": "https://hyperlane-validator-signatures-robinhood.s3.ap-northeast-2.amazonaws.com",
    "Enigma": "https://hyperlane-validator-enigma-signatures-robinhood.s3.eu-central-1.amazonaws.com",
    "Abacus": "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/robinhood",
    "Luganodes": "https://hyperlane-validator-robinhood-signatures.s3.eu-central-1.amazonaws.com"}},
  "out": {"need": 2, "start": 8698, "v": {  # Starknet -> stock chain
    "Abacus": "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/starknet",
    "ZeePrime": "https://zpl-hyperlane-v3-starknet.s3.eu-central-1.amazonaws.com",
    "Staked": "https://can-outrun-imperial-starships-v3-starknet.s3.eu-west-1.amazonaws.com"}},
}

def has(bucket, i):
    """True = signed, False = not yet, None = couldn't read. (curl: the system resolver, like the site itself.)"""
    try:
        code = subprocess.run(["curl", "-s", "-o", "/dev/null", "-I", "-m", "8", "-w", "%{http_code}", f"{bucket}/checkpoint_{i}_with_id.json"],
                              capture_output=True, text=True, timeout=12).stdout.strip()
    except Exception: return None
    return True if code == "200" else False if code in ("403", "404") else None

def report(path):
    first, quorum, per = {}, {}, {}
    every = [json.loads(l) for l in open(path) if l.strip()]
    rows = [r for r in every if "i" in r]
    errs = [r for r in every if "err" in r]
    span = (every[-1]["t"] - every[0]["t"]) / 3600 if every else 0
    print(f"{span:.1f} h logged; reads that failed from this Mac: {len(errs)}" + "".join(f"; {v} {sum(e['v']==v for e in errs)}" for v in sorted({e['v'] for e in errs})))
    for r in rows:
        k = (r["lane"], r["i"]); first.setdefault(k, r["t"]); per.setdefault(k, []).append(r)
    for (lane, i), rs in per.items():
        if first[(lane, i)] == rows[0]["t"]: continue  # already signed when the logger started
        ts = sorted(x["t"] for x in rs); need = LANES[lane]["need"]
        if len(ts) >= need: quorum[(lane, i)] = ts[need - 1] - ts[0]
    for lane in LANES:
        d = sorted(v for (l, _), v in quorum.items() if l == lane)
        if not d: print(lane, "no complete messages yet"); continue
        q = lambda p: d[min(len(d) - 1, int(p * len(d)))]
        print(f"{lane}: {len(d)} messages; first signer to quorum: median {q(.5)} s, 90% {q(.9)} s, worst {d[-1]} s; over 90 s: {sum(x > 90 for x in d)}")
        for v in LANES[lane]["v"]:
            lag = sorted(x["t"] - first[(lane, x["i"])] for x in rows if x["lane"] == lane and x["v"] == v and first[(lane, x["i"])] != rows[0]["t"])
            if lag: print(f"   {v}: signed {len(lag)}, median {lag[len(lag)//2]} s after the first signer, worst {lag[-1]} s")

def main():
    if sys.argv[1] == "--report": return report(sys.argv[2])
    path, hours = sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 24
    nxt = {(l, v): c["start"] for l, c in LANES.items() for v in c["v"]}
    end = time.time() + hours * 3600
    with open(path, "a") as f:
        while time.time() < end:
            for (lane, v), i in list(nxt.items()):
                n = 0
                while n < 40:  # catch up, at most 40 per pass
                    got = has(LANES[lane]["v"][v], i)
                    if got is None: f.write(json.dumps({"t": int(time.time()), "lane": lane, "v": v, "err": 1}) + "\n")  # our own read failed
                    if not got: break
                    f.write(json.dumps({"t": int(time.time()), "lane": lane, "v": v, "i": i}) + "\n"); i += 1; n += 1
                nxt[(lane, v)] = i
            f.flush(); time.sleep(20)

if __name__ == "__main__": main()
