#!/usr/bin/env python3
"""The site's switch to a pad deployed beside the live one: reads the deploy's manifest and prints the JSON that
lib/padNext.ts takes (build variable NEXT_PUBLIC_EVM_PAD_NEXT). New launches go to the new pad; the live pad becomes a
legacy pad, so every token on it keeps its own pool, router and page. Unset the variable to go back.

  python3 inkpad-overlay/deploy/pad-next.py <manifest.env of the new pad> [live manifest.env]

Prints the JSON only. Changes nothing."""
import json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

def read(p):
    out = {}
    for line in Path(p).read_text().splitlines():
        m = re.match(r"^([A-Za-z0-9_]+)=(.*)$", line.strip())
        if m:
            out[m[1]] = m[2]  # the last value wins, as in the kit
    return out

def switch(new, live):
    U = "INK_MAINNET"
    def need(k):
        v = new.get(k, "")
        if not re.fullmatch(r"0x[0-9a-fA-F]{40}", v) or int(v, 16) == 0:
            sys.exit(f"the manifest has no {k}")
        return v
    # one fee router for both pads: the site names a single one, and each venue takes sells only from its own
    if need(f"PAD_{U}_padFeeRouter").lower() != live[f"PAD_{U}_padFeeRouter"].lower():
        sys.exit("the new pad is not bound to the live fee router: sells of its tokens would fail on the site")
    if need(f"PAD_{U}_launchpad").lower() == live[f"PAD_{U}_launchpad"].lower():
        sys.exit("this is the live pad's own manifest")
    return {"ink-mainnet": {
        "launchpad": need(f"PAD_{U}_launchpad"),
        "replaces": live[f"PAD_{U}_launchpad"],
        "router": need(f"V4VENUE_{U}"),  # on a v4 chain the pad's router and graduator are its venue
        "locker": need(f"PAD_{U}_locker"),
        "presaleVault": need(f"PAD_{U}_presaleVault"),
        "bundler": need(f"BUNDLER_{U}"),
        "platformSupply": need(f"PAD_{U}_platformSupply"),
        "minVirtualBase": new[f"PAD_{U}_minCurveVirtualBase"],
    }}

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    live = read(sys.argv[2]) if len(sys.argv) > 2 else read(HERE.parent / "ci/live-manifest.env")
    print(json.dumps(switch(read(sys.argv[1]), live), separators=(",", ":")))
