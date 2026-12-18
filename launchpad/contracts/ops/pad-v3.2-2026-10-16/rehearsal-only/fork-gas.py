#!/usr/bin/env python3
"""What each chain's deploy used on its fork, from a rehearsal run directory (deploy.sh MODE=rehearse).

    python3 rehearsal-only/fork-gas.py <run dir> [--write]

Sums the forge broadcasts deploy.sh keeps (padv3-, bundler- and, where the chain gets one, swap-<chain>.json)
and the pairing-assets transaction (quotes-<chain>.tx.json / .rcpt.json). Prints the four tables
funding.py takes:
  TOTAL_GAS      gas used by the whole deploy
  TOTAL_LIMIT    the sum of the gas LIMITS it asked for (Monad charges the limit, not the use)
  BIGGEST_LIMIT  the largest single gas limit (what one transaction must be able to reserve)
  DATA_BYTES     calldata + init code bytes (the L1 data fee on OP-stack and Arbitrum chains)
--write updates those four lines in funding.py: the chains this run measured get the new numbers, every
other chain keeps the value it already has there (so rehearsing the eight 2026-10-12 chains leaves the
ten 2026-10-09 rows untouched). A chain whose rehearsal is incomplete is never written.
"""
import json, os, re, sys

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHAINS = ["robinhood", "bsc-mainnet", "monad-mainnet", "base-mainnet", "arbitrum-one", "op-mainnet",
          "polygon-mainnet", "avalanche-mainnet", "plasma-mainnet", "hyperevm-mainnet",
          # 2026-10-12: eight more (chains-research-8.md); each gets the swap layer
          "ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "xlayer-mainnet", "mantle-mainnet",
          "berachain-mainnet", "flare-mainnet", "sei-mainnet"]
NO_SWAP = {"robinhood", "bsc-mainnet", "monad-mainnet", "base-mainnet"}  # they keep their swap layer

run = sys.argv[1]
total, limit, biggest, data = {}, {}, {}, {}
for k in CHAINS:
    # pad v3.2: Plasma first deploys the canonical Uniswap v2 factory + Router02 (canonv2-<chain>.json)
    steps = (["canonv2"] if k == "plasma-mainnet" else []) + ["padv3", "bundler"] + ([] if k in NO_SWAP else ["swap"])
    # pad v3.2 on a Uniswap-v4 chain: the venue + hook deploy (DeployV4Venue)
    if os.path.exists(os.path.join(run, f"v4venue-{k}.json")):
        steps.append("v4venue")
    t = lim = big = nbytes = 0
    missing = []
    for step in steps:
        p = os.path.join(run, f"{step}-{k}.json")
        if not os.path.exists(p):
            missing.append(step)
            continue
        d = json.load(open(p))
        for r in d.get("receipts", []):
            t += int(r["gasUsed"], 16)
        for tx in d.get("transactions", []):
            gl = int(tx["transaction"].get("gas") or "0x0", 16)
            lim += gl
            big = max(big, gl)
            nbytes += (len((tx["transaction"].get("input") or "0x")) - 2) // 2
    qt, qr = os.path.join(run, f"quotes-{k}.tx.json"), os.path.join(run, f"quotes-{k}.rcpt.json")
    if not (os.path.exists(qt) and os.path.exists(qr)):
        missing.append("quotes")
    else:
        tx, rc = json.load(open(qt)), json.load(open(qr))
        t += int(rc["gasUsed"], 16)
        gl = int(tx["gas"], 16)
        lim += gl
        big = max(big, gl)
        nbytes += (len(tx.get("input") or "0x") - 2) // 2
    if missing:
        print(f"# {k}: incomplete rehearsal (missing {', '.join(missing)})", file=sys.stderr)
        continue
    total[k], limit[k], biggest[k], data[k] = t, lim, big, nbytes

if "--write" in sys.argv:
    if not total:
        raise SystemExit("not writing: no chain in this run has a complete rehearsal")
    p = os.path.join(HERE, "funding.py")
    s = open(p).read()
    for name, measured in (("TOTAL_GAS", total), ("TOTAL_LIMIT", limit), ("BIGGEST_LIMIT", biggest), ("DATA_BYTES", data)):
        m = re.findall(rf"^{name} = (.*)$", s, flags=re.M)
        if len(m) != 1:
            raise SystemExit(f"funding.py has {len(m)} '{name} =' lines")
        have = json.loads(m[0])
        merged = {k: measured.get(k, have.get(k)) for k in CHAINS if k in measured or k in have}
        s = re.sub(rf"^{name} = .*$", lambda _: f"{name} = " + json.dumps(merged), s, flags=re.M)
        print(f"{name} = " + json.dumps(merged))
    open(p, "w").write(s)
    print(f"wrote {', '.join(total)} into {p} (other chains kept)")
else:
    for name, d in (("TOTAL_GAS", total), ("TOTAL_LIMIT", limit), ("BIGGEST_LIMIT", biggest), ("DATA_BYTES", data)):
        print(f"{name} = " + json.dumps(d))
