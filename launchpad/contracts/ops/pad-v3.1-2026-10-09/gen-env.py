#!/usr/bin/env python3
"""Write padv3-<chain>.env for the six NEW chains (never deployed before pad v3.1) from the research in
../pad-v3-2026-09-26/chains-research/*.json (factories, wrapped natives and pairing assets were
each verified on chain there), and for the EIGHT added 2026-10-12 (ink, unichain, worldchain, xlayer,
mantle, berachain, flare, sei) from chains-research-8/*.json (same shape; chains-research-8.md). Opening-cap units follow web/scripts/cap-units.mjs exactly: the
smallest {1,2,5}x10^k raw units that is >= 0.95 x raw-per-dollar; one whole token is written "0".

The four chains already live since 2026-09-26 (robinhood, bsc-mainnet, monad-mainnet,
base-mainnet) have no research file: their padv3-<chain>.env are the 09-26 files plus the venue and
floor lines, kept by hand. MIN_CURVE_VIRTUAL_BASE (the custom-curve floor, immutable on the pad)
comes from floors.py for all ten.

  python3 gen-env.py                    write all fourteen files next to this script (the six come out
                                        byte-identical to what is there: checked 2026-10-12)
  python3 gen-env.py <chain> [...]      only these
  python3 gen-env.py --print [...]      show them, write nothing
"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from floors import FLOORS
HERE = os.path.dirname(os.path.abspath(__file__))
RESEARCH = os.path.join(HERE, "..", "pad-v3-2026-09-26", "chains-research")
RESEARCH8 = os.path.join(HERE, "chains-research-8")
EOA = "0xa6274c9b22C127143B201294EDdc51C344444444"

# Per chain: the curve's graduation venue (None = curves graduate into the v3 pool) and the one
# USDT-like asset the pad allow-lists as `USDT`. Everything else comes from the research files.
CHAINS = {
    "arbitrum-one":      {"file": "arbitrum-one.json", "v2": "research", "usdt": "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9"},
    "op-mainnet":        {"file": "op-mainnet.json", "v2": "research", "usdt": "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58"},
    # Uniswap's own v2 on Polygon (46,706 pairs, canonical init hash), like every other chain here:
    # QuickSwap v2 is deeper (135,917 pairs) but the app's venue ids and types are Uniswap/Pancake/
    # Stable only, and labelling a QuickSwap pair "uniswap-v2" would misinform aggregators.
    "polygon-mainnet":   {"file": "polygon-mainnet.json", "v2": "research", "usdt": "0xc2132D05D31c914a87C6611C10748AEb04B58e8F"},
    "avalanche-mainnet": {"file": "avalanche-mainnet.json", "v2": "research", "usdt": "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7"},
    # Plasma's only v2 (DYORSwap) is an unreviewed Pancake-derived fork: curves graduate into v3.
    "plasma-mainnet":    {"file": "plasma-mainnet.json", "v2": None, "usdt": "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb"},
    # HyperEVM: Project X v3 (standard Uniswap callbacks). Its v2 has 69 pairs: curves graduate into v3.
    "hyperevm-mainnet":  {"file": "hyperevm-mainnet.json", "v2": None, "usdt": "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb",
                          "drop": {"0x27eC642013bcB3D80CA3706599D3cdA04F6f4452"}},  # UPUMP: a memecoin is not a pairing asset
}
# The eight 2026-10-12 chains (chains-research-8/<key>.json; floors at that day's live price). Same
# knobs as above, plus `usdc` where the chain's USDC is not literally symbol "USDC".
CHAINS8 = {
    # Uniswap Labs v3 + v2 (canonical init hashes). v2 is nearly empty: curves graduate into fresh pairs.
    "unichain-mainnet":   {"v2": "research", "usdt": "0x9151434b16b9763660705744891fA906F660EcC5"},  # USD₮0
    # Uniswap Labs v3 + v2. NO real USDT on World Chain (the "USDT"/"USDT0" tokens are spam): USDC only.
    "worldchain-mainnet": {"v2": "research", "usdt": None},
    # Uniswap v3 + v2 (Protofire deploy adopted by Uniswap Labs, canonical init hashes). Both thin: Ink's
    # depth sits on Uniswap v4 and Velodrome Slipstream, neither of which the pad can use.
    "ink-mainnet":        {"v2": "research", "usdt": "0x0200C29006150606B650577BBE7B6248F58470c1"},  # USD₮0
    # Uniswap Labs v3 + v2 (deployments/json/196.json). X Layer is OP Stack now (OKB gas).
    "xlayer-mainnet":     {"v2": "research", "usdt": "0x779Ded0c9e1022225f8E0630b35a9b54bE713736"},  # USD₮0
    # Oku's canonical Uniswap v3 (Agni / FusionX / Butter use renamed callbacks); curves graduate
    # into Merchant Moe v2 (Uniswap-v2 ABI, 0.30%).
    "mantle-mainnet":     {"v2": "research", "usdt": "0x779Ded0c9e1022225f8E0630b35a9b54bE713736"},  # USDT0
    # Kodiak v3 + Kodiak v2. USDC here is Stargate's USDC.e.
    "berachain-mainnet":  {"v2": "research", "usdt": "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
                           "usdc": "0x549943e04f40284185054145c6E4e9568C1D3241"},
    # SparkDEX v3.1 (Enosys v3 uses renamed callbacks); curves graduate into SparkDEX v2 (BlazeSwap,
    # deeper, has no fee-on-transfer swap on its router).
    "flare-mainnet":      {"v2": "research", "usdt": "0xe7cd86e13AC4309349F30B3435a9d337750fC82D", "clampUnit": True,
                           "usdc": "0xFbDa5F676cB37624f28265A144A48B0d6e87d3b6"},
    # Oku's canonical Uniswap v3 (DragonSwap v2 uses dragonswapV2MintCallback); curves graduate into
    # DragonSwap v1 (v2 ABI). 12.5M block gas limit.
    "sei-mainnet":        {"v2": "research", "usdt": "0x9151434b16b9763660705744891fA906F660EcC5"},
}
for _k, _c in CHAINS8.items():
    _c.setdefault("file", f"{_k}.json")
    _c["dir"] = RESEARCH8
    _c["date"] = "2026-10-15"
STABLE_HINTS = ("USD", "DAI", "GHO")  # priced at $1 for the unit (a coarse number must not flip on a basis point)
MAX_UNIT = 10**27 // 10_000_000      # Launchpad: TOTAL_SUPPLY / MAX_OPEN_MCAP

def unit_for(decimals: int, price: float, clamp: bool = False) -> int:
    whole = 10**decimals
    p = int(round(price * 1e9))
    target = (whole * 95 * 10**9) // (100 * p)
    pow_ = 1
    while True:
        for m in (1, 2, 5):
            u = m * pow_
            if u >= target and u > 0:
                if u > MAX_UNIT:
                    if not clamp: raise SystemExit(f"unit {u} above the pad's cap {MAX_UNIT}")
                    # A base worth < $0.0095 (WFLR at $0.0067): one dollar of it is more than the
                    # pad's largest unit (TOTAL_SUPPLY / MAX_OPEN_MCAP = 100 whole tokens), so the
                    # unit is that ceiling: worth ~$0.67, inside the $0.50-$5 band cap-units.test.mjs
                    # asserts. The cap's floor/default/ceiling read $67 / $3.4k / $6.7M there.
                    return MAX_UNIT
                return 0 if u == whole else u
        pow_ *= 10

def eip55(a: str) -> str:
    """EIP-55 via cast (the research files carry some lower-case addresses). The six older files are
    written exactly as before, so this only runs for the 2026-10-12 chains."""
    import subprocess
    return subprocess.check_output(["cast", "to-check-sum-address", a], text=True).strip()


def tier_of(v3: dict) -> int:
    """The tier Launchpad's constructor will pick: 0.3% where the factory enables it (spacing 60),
    else a PancakeSwap-family 0.25% (spacing 50). Anything else cannot host the pad."""
    if v3.get("tickSpacing3000") == 60:
        return 3000
    if v3.get("tickSpacing2500") == 50:
        return 2500
    raise SystemExit(f"{v3.get('factory')}: neither the 0.3% nor the 0.25% tier - the pad can open no pool there")


def build(key: str, cfg: dict) -> str:
    d = json.load(open(os.path.join(cfg.get("dir", RESEARCH), cfg["file"])))
    assert d["key"] == key, (d["key"], key)
    v3, w = d["v3"], d["weth"]
    tier = tier_of(v3)
    assert int(w["decimals"]) == 18, "curve launches need an 18-dp base"
    quotes = [q for q in d["quotes"] if q["address"] not in cfg.get("drop", set())]
    base = [q for q in quotes if q["address"].lower() == w["address"].lower()]
    rest = [q for q in quotes if q["address"].lower() != w["address"].lower()]
    ordered = base + rest
    assert base, "the base asset must be the first pairing asset"
    units = []
    for q in ordered:
        sym = q["symbol"]
        stable = any(h in sym.upper() for h in STABLE_HINTS) and abs(float(q["priceUsd"]) - 1) < 0.05
        units.append(unit_for(int(q["decimals"]), 1.0 if stable else float(q["priceUsd"]), cfg.get("clampUnit", False)))
    usdc = next(q for q in ordered if (q["address"].lower() == cfg["usdc"].lower() if cfg.get("usdc") else q["symbol"] == "USDC"))
    usdt = next(q for q in ordered if q["address"].lower() == cfg["usdt"].lower()) if cfg["usdt"] else None
    v2f = (d.get("v2") or {}).get("factory") if cfg["v2"] == "research" else cfg["v2"]
    v2r = (d.get("v2") or {}).get("router") if cfg["v2"] == "research" else cfg.get("v2Router")
    if cfg.get("dir") == RESEARCH8:
        for q in ordered:
            q["address"] = eip55(q["address"])
        v3 = {**v3, "factory": eip55(v3["factory"])}
        w = {**w, "address": eip55(w["address"])}
        v2f = eip55(v2f) if v2f else v2f
        v2r = eip55(v2r) if v2r else v2r
    lines = [
        f"# {d['label']} (chain {d['chainId']}) - generated by gen-env.py from {'chains-research-8' if cfg.get('dir') == RESEARCH8 else 'chains-research'}/{cfg['file']}",
        f"export EXPECT_CHAIN_ID={d['chainId']}",
        f"export EXPECT_FEE_TIER={tier}",
        f"export CHAIN_KEY={key}",
        f"export V3_FACTORY={v3['factory']}",
        f"export BASE_ASSET={w['address']}",
        f"export BASE_SYMBOL={w['symbol']}",
        f"export PAD_FEE_RECIPIENT={EOA}",
        f"export USDC={usdc['address']}",
        f"export USDC_DECIMALS={usdc['decimals']}",
        *([f"export USDT={usdt['address']}", f"export USDT_DECIMALS={usdt['decimals']}"] if usdt else
          ["# no USDT: the chain has no real one (chains-research-8.md); DeployMainnet treats it as optional"]),
        f"export V2_FACTORY_FOR_CURVE={v2f or ''}",
        f"export V2_ROUTER_FOR_CURVE={v2r or ''}",
        f"export CFG_QUOTES={','.join(q['address'] for q in ordered)}",
        f"export CFG_UNITS={','.join(str(u) for u in units)}",
        f"# custom-curve floor, ~$1,000 of {w['symbol']} on {cfg.get('date', '2026-10-09')} (floors.py); immutable on the pad",
        f"export MIN_CURVE_VIRTUAL_BASE={FLOORS[key]}",
        "# pairing assets: " + ", ".join(f"{q['symbol']}@${float(q['priceUsd']):g}" for q in ordered),
    ]
    return "\n".join(lines) + "\n"

if __name__ == "__main__":
    ALLC = {**CHAINS, **CHAINS8}
    pick = [a for a in sys.argv[1:] if not a.startswith("--")]
    unknown = [a for a in pick if a not in ALLC]
    if unknown:
        raise SystemExit(f"unknown chains: {unknown}")
    for key, cfg in ALLC.items():
        if pick and key not in pick:
            continue
        text = build(key, cfg)
        if "--print" in sys.argv: print(text)
        else:
            open(os.path.join(HERE, f"padv3-{key}.env"), "w").write(text)
            print("wrote", f"padv3-{key}.env")
