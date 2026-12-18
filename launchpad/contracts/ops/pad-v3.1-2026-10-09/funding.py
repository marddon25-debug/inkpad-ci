#!/usr/bin/env python3
"""Can the deployer afford pad v3.1 on each chain RIGHT NOW, and what does it still need? Read-only
(eth_chainId, eth_gasPrice, eth_getBalance, two fee-oracle eth_calls); never needs the key.

    python3 funding.py --report [<chain> ...]     the funding report: balance, need, shortfall (+ USD)
    python3 funding.py [--json] <chain> [...]     one line per chain for watch-step.zsh:
                                                  `ready <chain> have=… need=…` or `wait <chain> … <why>`

`need` is what the whole deploy on that chain costs at the current gas price with margin (1.5x the
fork's gas), and at least what its biggest transaction must be able to reserve (gas limit x about
2x the base fee + tip), so a funded run does not stop half way. Per chain:
  - Monad charges the gas LIMIT, so its need is the sum of limits, not the gas used.
  - OP Mainnet, Base, Ink, Unichain, World Chain, X Layer and Mantle add the L1 data fee
    (GasPriceOracle.getL1FeeUpperBound on the deploy's bytes);
    Arbitrum and Robinhood add ArbGasInfo's per-L1-calldata-byte price x those bytes. Each x2.
  - Polygon pays a 30 gwei tip on top (deploy.sh EXTRA_FORGE).
  - HyperEVM prices at the big-block gas price, and is not ready until the deployer is a HyperCore
    user (big blocks can only be switched on for one; hyperevm-big-blocks.mjs).
The gas tables come from the rehearsals (2026-10-09 for the first ten, 2026-10-15 for the eight;
rehearsal-only/fork-gas.py --write merges a run's chains into them). Mantle's node prices plain EVM gas
since Arsia (Launchpad CREATE estimates 8.51M on the real chain vs 8.44M on anvil: real-gas-probe.sh).
RPCs come from deploy.sh (REAL, then ALT), so this reads what the deploy will use.
FUNDING_SIM=<file.json> replaces every network read, for tests: {"<chain>": {"balance": wei,
"gasPrice": wei, "role": "user"}}.
"""
import json, os, re, ssl, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from floors import PRICES  # base symbol and 2026-10-09 USD price, for the report's USD column

EOA = "0xa6274c9b22C127143B201294EDdc51C344444444"
CID = {"robinhood": 4663, "bsc-mainnet": 56, "monad-mainnet": 143, "base-mainnet": 8453, "arbitrum-one": 42161,
       "op-mainnet": 10, "polygon-mainnet": 137, "avalanche-mainnet": 43114, "plasma-mainnet": 9745,
       "hyperevm-mainnet": 999,
       # 2026-10-12: eight more (chains-research-8.md)
       "ink-mainnet": 57073, "unichain-mainnet": 130, "worldchain-mainnet": 480, "xlayer-mainnet": 196,
       "mantle-mainnet": 5000, "berachain-mainnet": 80094, "flare-mainnet": 14, "sei-mainnet": 1329}
NATIVE = {"robinhood": "ETH", "bsc-mainnet": "BNB", "monad-mainnet": "MON", "base-mainnet": "ETH", "arbitrum-one": "ETH",
          "op-mainnet": "ETH", "polygon-mainnet": "POL", "avalanche-mainnet": "AVAX", "plasma-mainnet": "XPL",
          "hyperevm-mainnet": "HYPE", "ink-mainnet": "ETH", "unichain-mainnet": "ETH", "worldchain-mainnet": "ETH",
          "xlayer-mainnet": "OKB", "mantle-mainnet": "MNT", "berachain-mainnet": "BERA", "flare-mainnet": "FLR",
          "sei-mainnet": "SEI"}
# Measured on each chain's fork by the 2026-10-15 rehearsal of all 18 (fixed LaunchBundler + receiver powers): pad v3.1 + pairing assets + bundler (+ the
# swap layer on the six new chains). rehearsal-only/fork-gas.py --write rewrites these four lines.
TOTAL_GAS = {"robinhood": 28357210, "bsc-mainnet": 27381666, "monad-mainnet": 27182494, "base-mainnet": 27182202, "arbitrum-one": 29135295, "op-mainnet": 29059664, "polygon-mainnet": 29045544, "avalanche-mainnet": 29078586, "plasma-mainnet": 25772233, "hyperevm-mainnet": 25823970, "ink-mainnet": 28995441, "unichain-mainnet": 29012619, "worldchain-mainnet": 28804468, "xlayer-mainnet": 28975782, "mantle-mainnet": 28998875, "berachain-mainnet": 28908730, "flare-mainnet": 28835005, "sei-mainnet": 28795285}
TOTAL_LIMIT = {"robinhood": 35681798, "bsc-mainnet": 35697315, "monad-mainnet": 35087451, "base-mainnet": 35492461, "arbitrum-one": 37593582, "op-mainnet": 37947388, "polygon-mainnet": 37938748, "avalanche-mainnet": 37974141, "plasma-mainnet": 33726583, "hyperevm-mainnet": 33778245, "ink-mainnet": 37889180, "unichain-mainnet": 37910901, "worldchain-mainnet": 37671982, "xlayer-mainnet": 37875175, "mantle-mainnet": 37454369, "berachain-mainnet": 37815465, "flare-mainnet": 37729551, "sei-mainnet": 34806373}
BIGGEST_LIMIT = {"robinhood": 12637467, "bsc-mainnet": 12631052, "monad-mainnet": 12632627, "base-mainnet": 12626794, "arbitrum-one": 12643033, "op-mainnet": 12626794, "polygon-mainnet": 12624561, "avalanche-mainnet": 12627232, "plasma-mainnet": 12627312, "hyperevm-mainnet": 12627030, "ink-mainnet": 12624268, "unichain-mainnet": 12624019, "worldchain-mainnet": 12626794, "xlayer-mainnet": 12627296, "mantle-mainnet": 12630096, "berachain-mainnet": 12629730, "flare-mainnet": 12627509, "sei-mainnet": 11655776}
DATA_BYTES = {"robinhood": 115464, "bsc-mainnet": 125840, "monad-mainnet": 125452, "base-mainnet": 125520, "arbitrum-one": 134470, "op-mainnet": 134470, "polygon-mainnet": 134406, "avalanche-mainnet": 134470, "plasma-mainnet": 118982, "hyperevm-mainnet": 118918, "ink-mainnet": 134406, "unichain-mainnet": 134342, "worldchain-mainnet": 134082, "xlayer-mainnet": 134342, "mantle-mainnet": 134406, "berachain-mainnet": 134278, "flare-mainnet": 134150, "sei-mainnet": 134086}
TIP = {"polygon-mainnet": 30 * 10**9}
CHARGE_LIMIT = {"monad-mainnet"}
# GasPriceOracle 0x42..0F getL1FeeUpperBound answers on all of these (measured 2026-10-15; X Layer's
# answers 0 - OKB gas, no separate L1 fee - and Mantle's is in MNT wei via its tokenRatio).
OP_STACK = {"op-mainnet", "base-mainnet", "ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "xlayer-mainnet",
            "mantle-mainnet"}
ARB_STACK = {"arbitrum-one", "robinhood"}
L1_FALLBACK = 3 * 10**14  # if the oracle cannot be read: an allowance, not a quote
MARGIN_NUM, MARGIN_DEN = 3, 2


def tls():
    """This Mac's python.org Python has no CA bundle of its own ("unable to get local issuer
    certificate" on every HTTPS call, 2026-09-30)."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem") if os.path.exists("/etc/ssl/cert.pem") else ssl.create_default_context()


TLS = tls()


def rpc_lists():
    src = open(os.path.join(HERE, "deploy.sh"), encoding="utf-8").read()
    out = {}
    for name in ("REAL", "ALT"):
        m = re.search(r"\n%s=\(\n(.*?)\n\)" % name, src, re.S)
        if not m:
            raise SystemExit(f"deploy.sh has no {name}=( ... ) block")
        for line in m.group(1).splitlines():
            parts = line.split()
            if len(parts) == 2:
                out.setdefault(parts[0], []).append(parts[1])
    return out


def call(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, body, {"content-type": "application/json", "user-agent": "pad-funding-check"})
    with urllib.request.urlopen(req, timeout=12, context=TLS) as r:
        d = json.load(r)
    if "result" not in d:
        raise RuntimeError(str(d.get("error"))[:120])
    return d["result"]


def l1_fee(chain, url):
    """The L1 data fee for the deploy's bytes, from the chain's own oracle (wei); 0 off L2s."""
    n = DATA_BYTES.get(chain, 0)
    try:
        if chain in OP_STACK:  # GasPriceOracle.getL1FeeUpperBound(uint256 unsignedTxSize)
            r = call(url, "eth_call", [{"to": "0x420000000000000000000000000000000000000F", "data": "0xf1c7a58b" + f"{n:064x}"}, "latest"])
            return int(r, 16)
        if chain in ARB_STACK:  # ArbGasInfo.getPricesInWei()[1] = wei per L1 calldata byte
            r = call(url, "eth_call", [{"to": "0x000000000000000000000000000000000000006C", "data": "0x41b247a8"}, "latest"])
            return int(r[2 + 64: 2 + 128], 16) * n
    except Exception:
        return L1_FALLBACK
    return 0


def read_chain(chain, urls):
    """(balance, gasPrice, l1Fee) from the first endpoint that answers as the right chain."""
    last = "no endpoint"
    for url in urls:
        try:
            if int(call(url, "eth_chainId", []), 16) != CID[chain]:
                last = f"{url} serves another chain"
                continue
            price = int(call(url, "eth_gasPrice", []), 16)
            if chain == "hyperevm-mainnet":  # the deploy lands in big blocks, which have their own price
                price = max(price, int(call(url, "eth_bigBlockGasPrice", []), 16))
            return int(call(url, "eth_getBalance", [EOA, "latest"]), 16), price, l1_fee(chain, url)
        except Exception as e:  # a dead endpoint is not an answer: try the next one
            last = f"{url}: {e}"
    raise RuntimeError(last)


def hypercore_role():
    req = urllib.request.Request("https://api.hyperliquid.xyz/info", json.dumps({"type": "userRole", "user": EOA}).encode(),
                                 {"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=12, context=TLS) as r:
        return json.load(r).get("role")


def need_for(chain, gas_price, l1):
    tip = TIP.get(chain, 0)
    charged = TOTAL_LIMIT[chain] if chain in CHARGE_LIMIT else TOTAL_GAS[chain]
    whole = charged * (gas_price + tip) * MARGIN_NUM // MARGIN_DEN
    biggest = BIGGEST_LIMIT[chain] * (2 * gas_price + tip)
    return max(whole, biggest) + 2 * l1


def rows(chains):
    sim = json.load(open(os.environ["FUNDING_SIM"])) if os.environ.get("FUNDING_SIM") else None
    urls = None if sim is not None else rpc_lists()
    for chain in chains:
        row = {"chain": chain, "ready": False, "balance": None, "need": None, "gasPrice": None, "l1": None, "why": ""}
        try:
            if chain not in CID:
                raise RuntimeError("unknown chain")
            if not TOTAL_GAS.get(chain):
                raise RuntimeError("no measured gas for this chain yet")
            if sim is not None:
                s = sim.get(chain, {})
                balance, gas_price, l1, role = int(s.get("balance", 0)), int(s.get("gasPrice", 10**9)), 0, s.get("role", "user")
            else:
                balance, gas_price, l1 = read_chain(chain, urls[chain])
                role = hypercore_role() if chain == "hyperevm-mainnet" else "user"
            need = need_for(chain, gas_price, l1)
            row.update(balance=str(balance), need=str(need), gasPrice=str(gas_price), l1=str(l1))
            if balance < need:
                row["why"] = "waiting for gas"
            elif role == "missing":
                row["why"] = "funded, but not a HyperCore user yet (big blocks cannot be switched on)"
            else:
                row["ready"] = True
        except Exception as e:
            row["why"] = f"unread: {e}"
        yield row


def report(chains):
    print(f"Deployer {EOA}: what pad v3.1 still needs, at this minute's gas prices (read-only)")
    print(f"{'chain':18} {'gas price':>14} {'balance':>16} {'need':>14} {'still needs':>14} {'~USD':>8}  status")
    short_usd = 0.0
    for r in rows(chains):
        sym = NATIVE.get(r["chain"], "?")
        if r["balance"] is None:
            print(f"{r['chain']:18} {'?':>14} {'?':>16} {'?':>14} {'?':>14} {'?':>8}  {r['why']}")
            continue
        bal, need, gp = int(r["balance"]), int(r["need"]), int(r["gasPrice"])
        short = max(0, need - bal)
        usd = short / 1e18 * float(PRICES[r["chain"]][1])
        short_usd += usd
        status = "READY" if r["ready"] else r["why"]
        print(f"{r['chain']:18} {gp / 1e9:>10.4f} gwei {bal / 1e18:>11.6f} {sym:4} {need / 1e18:>9.6f} {sym:4} "
              f"{short / 1e18:>9.6f} {sym:4} {usd:>8.2f}  {status}")
    print(f"total still needed: about ${short_usd:,.2f} at the 2026-10-09 prices in floors.py "
          "(need = 1.5x the fork's gas at today's price, at least the biggest tx's reservation)")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if "--report" in sys.argv:
        return report(args or list(CID))
    as_json = "--json" in sys.argv
    for row in rows(args):
        if as_json:
            print(json.dumps(row), flush=True)
        else:
            amt = lambda v: "?" if v is None else f"{int(v) / 1e18:.6f}"
            print(f"{'ready' if row['ready'] else 'wait'} {row['chain']} have={amt(row['balance'])} need={amt(row['need'])} {row['why']}".rstrip(), flush=True)


if __name__ == "__main__":
    main()
