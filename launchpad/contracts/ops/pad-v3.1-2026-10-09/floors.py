#!/usr/bin/env python3
"""The custom-curve floor per chain: Launchpad's immutable MIN_CURVE_VIRTUAL_BASE, in wei of the
chain's 18-decimal wrapped base.

    python3 floors.py            print the table and check every padv3-<chain>.env against it
    python3 floors.py --md       the same table as Markdown (README)

Sized to about $1,000 of the base at the prices below (2026-10-09 for the first ten chains,
2026-10-15 for the eight added then: PRICE_DATE), rounded UP to a tidy value:
two significant figures, or three where two would overshoot $1,000 by more than 5% (Polygon:
11,000 POL would be $1,088). Every value is a whole number of gwei (Launchpad refuses anything
else: `_customVBase` and the constructor both require it) and inside [1 gwei, 2e26].
"""
import decimal, math, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
D = decimal.Decimal
# chain key -> (base symbol, its price in USD on 2026-10-09)
PRICES = {
    "robinhood": ("WETH", D("2488.64")),
    "bsc-mainnet": ("WBNB", D("739.37")),
    "monad-mainnet": ("WMON", D("0.0247755")),
    "base-mainnet": ("WETH", D("2488.64")),
    "arbitrum-one": ("WETH", D("2488.64")),
    "op-mainnet": ("WETH", D("2488.64")),
    "polygon-mainnet": ("WPOL", D("0.098945")),
    "avalanche-mainnet": ("WAVAX", D("10.18")),
    "plasma-mainnet": ("WXPL", D("0.084")),
    "hyperevm-mainnet": ("WHYPE", D("85.32")),
    # 2026-10-15 19:47 UTC, CoinGecko simple/price (keyless), for the eight chains added 2026-10-12..15
    # (chains-research-8.md). The ten above keep their 2026-10-09 floors: pads not yet deployed
    # there are planned with those, and nothing here moves them.
    "ink-mainnet": ("WETH", D("2453.24")),
    "unichain-mainnet": ("WETH", D("2453.24")),
    "worldchain-mainnet": ("WETH", D("2453.24")),
    "xlayer-mainnet": ("WOKB", D("117.92")),
    "mantle-mainnet": ("WMNT", D("0.529532")),
    "berachain-mainnet": ("WBERA", D("0.232285")),
    "flare-mainnet": ("WFLR", D("0.00671437")),
    "sei-mainnet": ("WSEI", D("0.062925")),
}
# The day each price above was read (the README tables print it).
PRICE_DATE = {k: ("2026-10-15" if k in ("ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "xlayer-mainnet",
                                         "mantle-mainnet", "berachain-mainnet", "flare-mainnet", "sei-mainnet")
                  else "2026-10-09") for k in PRICES}
TARGET_USD = D(1000)
GWEI = 10**9
MAX_VB = 200_000_000 * 10**18


def ceil_sig(x: D, sig: int) -> D:
    """x rounded UP to `sig` significant figures."""
    e = math.floor(math.log10(x)) - sig + 1
    step = D(10) ** e
    return (x / step).to_integral_value(rounding=decimal.ROUND_CEILING) * step


def floor_for(price: D) -> D:
    whole = TARGET_USD / price
    two = ceil_sig(whole, 2)
    return two if two * price <= TARGET_USD * D("1.05") else ceil_sig(whole, 3)


def wei(amount: D) -> int:
    w = int(amount * 10**18)
    assert w == amount * 10**18, amount
    assert w % GWEI == 0 and GWEI <= w <= MAX_VB, (amount, w)
    return w


FLOORS = {k: wei(floor_for(p)) for k, (_, p) in PRICES.items()}


def env_value(chain: str):
    p = os.path.join(HERE, f"padv3-{chain}.env")
    for line in open(p):
        if line.startswith("export MIN_CURVE_VIRTUAL_BASE="):
            return int(line.strip().split("=", 1)[1])
    return None


if __name__ == "__main__":
    md = "--md" in sys.argv
    if md:
        print("| Chain | Base | Price (date) | Floor (whole base) | = USD | `MIN_CURVE_VIRTUAL_BASE` (wei) | Graduates at (4x) |")
        print("|---|---|---|---|---|---|---|")
    bad = 0
    for k, (sym, price) in PRICES.items():
        amt = floor_for(price)
        w = FLOORS[k]
        usd = (amt * price).quantize(D("0.01"))
        grad = (4 * amt).normalize()
        got = env_value(k)
        ok = got == w
        bad += not ok
        if md:
            print(f"| {k} | {sym} | ${price} ({PRICE_DATE[k]}) | {amt.normalize():f} {sym} | ${usd:,} | {w} | {grad:f} {sym} (${(4 * usd):,}) |")
        else:
            print(f"{'ok  ' if ok else 'BAD '} {k:18} {amt.normalize():>10f} {sym:6} ${usd:>9,}  {w}  env={got}")
    if bad and not md:
        print(f"{bad} env file(s) disagree with the table")
        sys.exit(1)
