#!/usr/bin/env python3
"""Point the web config at what deploy.sh deployed (pad v3.1 on up to eighteen chains).

    python3 rewire.py <manifest.env> [--dry] [--only a,b] [--web <dir>] [--keep-from-block]

  --dry              change nothing; print every change and the unified diff it would make
  --only a,b         rewire only these chains (publish.sh passes the chains whose deploy FINISHED)
  --web <dir>        a web tree to rewire instead of the real one (it needs lib/chains.ts,
                     lib/generated/robinhood.json and lib/generated/capUnits.json) - how the
                     rewire is proven against a scratch COPY
  --keep-from-block  leave fromBlock alone on the four chains that keep a legacy pad (see below)

Per chain in the manifest:
  - The four chains live since 2026-09-26 (robinhood in lib/generated/robinhood.json; bsc-mainnet,
    monad-mainnet, base-mainnet inline in lib/chains.ts): the CURRENT `launchpad` moves to the front
    of `legacyLaunchpads` (existing entries kept, never duplicated), and the new pad, locker, router,
    presale vault, bundler, curve graduator + its V2LpLocker and fromBlock replace the old ones. Their
    swap layer (quoter / swapRouter / cappedSwapRouter) is not redeployed, so it is left alone unless
    the manifest has one. Their cap units are not rewritten: they must already equal the env's.
  - The six new chains (`launchpad: ""` today, hidden): every address and fromBlock is filled, and
    their cap units are written to lib/generated/capUnits.json, as rewire-six.py did.
  - The eight added 2026-10-12 (ink, unichain, worldchain, xlayer, mantle, berachain, flare, sei;
    facts in chains-research-8/): exactly like the six. Their capUnits rows come from
    chains-research-8/<chain>.json (the six's from ../pad-v3-2026-09-26/chains-research/).
  - EVERY chain gets `curveCustom: { minVirtualBase: "<wei>" }` (top-level, next to `quotes`): the
    new pad's MIN_CURVE_VIRTUAL_BASE, from the deploy plan, checked against padv3-<chain>.env.
fromBlock caveat: the web's per-token log sweeps start at max(token deploy block, fromBlock), so on a
chain that keeps a legacy pad, moving fromBlock forward hides that pad's earlier CurveTrade / Swap
history from the token pages. It is moved because the deploy plan asks for it; --keep-from-block
keeps the older value instead.

Every replacement asserts it found exactly one target: a config that drifted from what this
expects stops the rewire instead of half-applying it. Chains absent from the manifest, or left out
of `--only`, are untouched. EIP-55 everywhere (viem refuses a mis-cased address).
"""
import difflib, io, json, os, re, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
LIVE4 = ["robinhood", "bsc-mainnet", "monad-mainnet", "base-mainnet"]
NEW6 = ["arbitrum-one", "op-mainnet", "polygon-mainnet", "avalanche-mainnet", "plasma-mainnet", "hyperevm-mainnet"]
NEW8 = ["ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "xlayer-mainnet", "mantle-mainnet",
        "berachain-mainnet", "flare-mainnet", "sei-mainnet"]
CHAINS = LIVE4 + NEW6 + NEW8
RESEARCH = os.path.join(HERE, "..", "pad-v3-2026-09-26", "chains-research")
RESEARCH8 = os.path.join(HERE, "chains-research-8")


def arg(name):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else None


dry = "--dry" in sys.argv
keep_from = "--keep-from-block" in sys.argv
WEB = arg("--web") or "/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web"
only = set(arg("--only").split(",")) if arg("--only") else None
if only and only - set(CHAINS):
    raise SystemExit(f"--only names unknown chains: {sorted(only - set(CHAINS))}")
man = {}
for line in io.open(sys.argv[1], encoding="utf-8"):
    line = line.strip()
    if "=" in line and not line.startswith("#"):
        k, v = line.split("=", 1)
        man[k] = v  # the last value wins (deploy.sh records fromBlock twice: plan, then receipt)


def cs(a):
    return subprocess.check_output(["cast", "to-check-sum-address", a], text=True).strip()


def need(k):
    if not man.get(k):
        raise SystemExit(f"manifest has no {k}")
    return cs(man[k])


def env(key):
    out = {}
    for line in open(os.path.join(HERE, f"padv3-{key}.env")):
        if line.startswith("export "):
            k, v = line[7:].strip().split("=", 1)
            out[k] = v
    return out


P_TS = os.path.join(WEB, "lib/chains.ts")
P_RH = os.path.join(WEB, "lib/generated/robinhood.json")
P_CAP = os.path.join(WEB, "lib/generated/capUnits.json")
orig = {p: io.open(p, encoding="utf-8").read() for p in (P_TS, P_RH, P_CAP)}
s = orig[P_TS]
rh = json.loads(orig[P_RH])
cap = json.loads(orig[P_CAP])
changes = []


def floor_of(key, U):
    v = man.get(f"PAD_{U}_minCurveVirtualBase")
    if not v or not v.isdigit():
        raise SystemExit(f"manifest has no PAD_{U}_minCurveVirtualBase")
    if v != env(key)["MIN_CURVE_VIRTUAL_BASE"]:
        raise SystemExit(f"{key}: the pad's floor {v} is not padv3-{key}.env's {env(key)['MIN_CURVE_VIRTUAL_BASE']}")
    if int(v) % 10**9:
        raise SystemExit(f"{key}: floor {v} is not a whole number of gwei")
    return v


# ── inline chains (lib/chains.ts) ───────────────────────────────────────────────────────────
def bounds(key):
    hits = [m.start() for m in re.finditer(r'\n    key: "%s",\n' % re.escape(key), s)]
    if len(hits) != 1:
        raise SystemExit(f"{key}: {len(hits)} chain entries in chains.ts")
    i = hits[0] + 1
    return i, s.index("\n  },\n", i)


def current(key, field):
    i, j = bounds(key)
    h = re.findall(r'\n\s+' + field + r': "(0x[0-9a-fA-F]{40})"', s[i:j])
    if len(h) > 1:
        raise SystemExit(f"{key}.{field}: {len(h)} matches")
    return h[0] if h else None


def set_field(key, field, value, comment=None):
    """`field: ""` or `field: "0x…"` in the chain's contracts becomes `field: "<value>"`; a trailing
    "// not deployed" goes, any other trailing comment stays. Absent, it is added after `router:`."""
    global s
    i, j = bounds(key)
    blk = s[i:j]
    pat = re.compile(r'(\n\s+' + field + r': ")(0x[0-9a-fA-F]{40})?(",?)([^\n]*)')
    hits = list(pat.finditer(blk))
    if len(hits) > 1:
        raise SystemExit(f"{key}.{field}: {len(hits)} matches")
    if hits:
        h = hits[0]
        if (h.group(2) or "").lower() == value.lower() and h.group(2) == value:
            return
        tail = "" if "not deployed" in h.group(4) else h.group(4)
        blk = blk[: h.start()] + h.group(1) + value + '",' + tail + blk[h.end():]
        changes.append(f"{key}.{field}: {h.group(2) or '(empty)'} -> {value}")
    else:
        a = re.search(r'\n(\s+)router: "[^"]*",[^\n]*', blk)
        if not a:
            raise SystemExit(f"{key}: no router line to anchor {field}")
        ind = a.group(1)
        blk = blk[: a.end()] + (f"\n{ind}// {comment}" if comment else "") + f'\n{ind}{field}: "{value}",' + blk[a.end():]
        changes.append(f"{key}.{field}: (new) {value}")
    s = s[:i] + blk + s[j:]


def clear_field(key, field, why):
    global s
    i, j = bounds(key)
    blk = s[i:j]
    h = list(re.finditer(r'(\n\s+)' + field + r': "0x[0-9a-fA-F]{40}",[^\n]*', blk))
    if len(h) > 1:
        raise SystemExit(f"{key}.{field}: {len(h)} matches to clear")
    if not h:
        return
    blk = blk[: h[0].start()] + h[0].group(1) + f'{field}: "", // {why}' + blk[h[0].end():]
    changes.append(f"{key}.{field}: cleared ({why})")
    s = s[:i] + blk + s[j:]


def add_legacy(key, old):
    global s
    i, j = bounds(key)
    blk = s[i:j]
    h = list(re.finditer(r'legacyLaunchpads: \[([^\]]*)\]', blk))
    if len(h) > 1:
        raise SystemExit(f"{key}.legacyLaunchpads: {len(h)} matches")
    if h:
        h = h[0]
        if old.lower() in h.group(1).lower():
            return
        inner = h.group(1).strip()
        blk = blk[: h.start(1)] + f'"{old}"' + (", " + inner if inner else "") + blk[h.end(1):]
    else:
        a = re.search(r'\n(\s+)launchpad: "0x[0-9a-fA-F]{40}",[^\n]*', blk)
        ind = a.group(1)
        blk = blk[: a.end()] + f'\n{ind}// The pad v3 this one replaced. Read-only history: its tokens stay in the feed.\n{ind}legacyLaunchpads: ["{old}"],' + blk[a.end():]
    changes.append(f"{key}.legacyLaunchpads: + {old} (first)")
    s = s[:i] + blk + s[j:]


def note_launchpad(key):
    """One line above `launchpad:` saying what it is now (the older comment describes the old pad)."""
    global s
    i, j = bounds(key)
    blk = s[i:j]
    a = list(re.finditer(r'\n(\s+)launchpad: "0x', blk))
    if len(a) != 1:
        raise SystemExit(f"{key}: {len(a)} launchpad lines")
    ind = a[0].group(1)
    line = f"\n{ind}// PAD v3.1 (A-1 pre-initialized-pool fix + custom curves), deployed by contracts/ops/pad-v3.1-2026-10-09; the pad v3 it replaced is first in legacyLaunchpads."
    if line.strip() not in blk:
        blk = blk[: a[0].start()] + line + blk[a[0].start():]
        s = s[:i] + blk + s[j:]


def set_from_block(key, block):
    global s
    i, j = bounds(key)
    blk = s[i:j]
    h = list(re.finditer(r'\n(\s+)fromBlock: (\d+),[^\n]*', blk))
    if len(h) != 1:
        raise SystemExit(f"{key}.fromBlock: {len(h)} matches")
    if int(h[0].group(2)) == block:
        return
    blk = blk[: h[0].start()] + f"\n{h[0].group(1)}fromBlock: {block}, // the pad v3.1 Launchpad's creation block (receipt), set by pad-v3.1 rewire.py" + blk[h[0].end():]
    changes.append(f"{key}.fromBlock: {h[0].group(2)} -> {block}")
    s = s[:i] + blk + s[j:]


def set_curve_custom(key, wei):
    """`curveCustom: { minVirtualBase: "<wei>" },` at the chain's top level, just above `quotes:`."""
    global s
    i, j = bounds(key)
    blk = s[i:j]
    h = list(re.finditer(r'\n    curveCustom: \{ minVirtualBase: "(\d*)" \},[^\n]*', blk))
    if len(h) > 1:
        raise SystemExit(f"{key}.curveCustom: {len(h)} matches")
    if h:
        if h[0].group(1) == wei:
            return
        blk = blk[: h[0].start()] + f'\n    curveCustom: {{ minVirtualBase: "{wei}" }},' + blk[h[0].end():]
        changes.append(f"{key}.curveCustom.minVirtualBase: {h[0].group(1)} -> {wei}")
    else:
        q = list(re.finditer(r'\n    quotes: \[', blk))
        if len(q) != 1:
            raise SystemExit(f"{key}: {len(q)} top-level quotes lines to anchor curveCustom")
        add = (f"\n    // The pad's MIN_CURVE_VIRTUAL_BASE (wei of base, ~$1,000 on 2026-10-09): the least starting virtual base"
               f"\n    // a creator may pick for a custom curve (launchCurve); it graduates at 4x that. Immutable on the pad."
               f'\n    curveCustom: {{ minVirtualBase: "{wei}" }},')
        # above the comment block that introduces `quotes`, if there is one
        k0 = q[0].start()
        while True:
            prev = blk.rfind("\n", 0, k0)
            if prev >= 0 and blk[prev + 1: k0].lstrip().startswith("//"):
                k0 = prev
            else:
                break
        blk = blk[:k0] + add + blk[k0:]
        changes.append(f"{key}.curveCustom: (new) minVirtualBase {wei}")
    s = s[:i] + blk + s[j:]


deployed = []
for key in CHAINS:
    U = key.replace("-", "_").upper()
    if f"PAD_{U}_launchpad" not in man or (only is not None and key not in only):
        continue
    deployed.append(key)
    floor = floor_of(key, U)
    new_pad = need(f"PAD_{U}_launchpad")
    from_block = int(man[f"PAD_{U}_fromBlock"])
    graduator = bool(man.get(f"PAD_{U}_curveGraduator"))
    if not man.get(f"V4VENUE_{U}") and graduator != bool(env(key)["V2_FACTORY_FOR_CURVE"]):
        raise SystemExit(f"{key}: the manifest's graduator does not match padv3-{key}.env's V2_FACTORY_FOR_CURVE")

    if key == "robinhood":
        c = rh["contracts"]
        old_pad = c["launchpad"]
        new = {"launchpad": new_pad, "locker": need(f"PAD_{U}_locker"), "router": need(f"PAD_{U}_router"),
               "presaleVault": need(f"PAD_{U}_presaleVault"),
               # A bundler is bound to ONE pad: without a new one the option is hidden ("").
               "bundler": need(f"BUNDLER_{U}") if man.get(f"BUNDLER_{U}") else ""}
        if man.get(f"QUOTER_{U}"):
            new.update(quoter=need(f"QUOTER_{U}"), swapRouter=need(f"SWAPROUTER_{U}"), cappedSwapRouter=need(f"CAPPED_{U}"))
        # pad v3.2 manifest (../pad-v3.2-2026-10-16/deploy.sh, 2026-10-29): on a Uniswap-v4 chain the pad's
        # router() and graduator() are the PadV4Venue (V4VENUE_<U>); PAD_<U>_router is a LaunchRouter
        # that v3.2 deploys but never wires, so trading against it would revert. The app reads the
        # current pad's router from this config (lib/padWiring.ts), so it must be the venue. Also the
        # PadFeeRouter (app fee in the same tx) and the PlatformSupply vault (1% of supply).
        if man.get(f"V4VENUE_{U}"):
            new["router"] = need(f"V4VENUE_{U}")
        if man.get(f"PAD_{U}_padFeeRouter"):
            new["padFeeRouter"] = need(f"PAD_{U}_padFeeRouter")
        if man.get(f"PAD_{U}_platformSupply"):
            new["platformSupply"] = need(f"PAD_{U}_platformSupply")
        for f, v in new.items():
            if c.get(f) != v:
                changes.append(f"robinhood.{f}: {c.get(f)} -> {v}")
                c[f] = v
        legacy = c.get("legacyLaunchpads", [])
        if old_pad and old_pad.lower() != new_pad.lower() and old_pad.lower() not in [x.lower() for x in legacy]:
            c["legacyLaunchpads"] = [old_pad] + legacy
            changes.append(f"robinhood.legacyLaunchpads: + {old_pad} (first)")
        if not keep_from and rh["fromBlock"] != from_block:
            changes.append(f"robinhood.fromBlock: {rh['fromBlock']} -> {from_block}")
            rh["fromBlock"] = from_block
        cc = {"minVirtualBase": floor}
        if rh.get("curveCustom") != cc:
            changes.append(f"robinhood.curveCustom: {rh.get('curveCustom')} -> {cc}")
            out = {}
            for k2, v2 in rh.items():
                if k2 == "curveCustom":
                    continue
                out[k2] = v2
                if k2 == "quotes":
                    out["curveCustom"] = cc
            if "curveCustom" not in out:
                out["curveCustom"] = cc
            rh = out
    else:
        old_pad = current(key, "launchpad")
        set_field(key, "launchpad", new_pad)
        set_field(key, "locker", need(f"PAD_{U}_locker"))
        # pad v3.2 on a Uniswap-v4 chain: the pad's router() and graduator() are the PadV4Venue (V4VENUE_<U>);
        # PAD_<U>_router is a LaunchRouter that v3.2 deploys but never wires (the Robinhood branch above does the same).
        set_field(key, "router", need(f"V4VENUE_{U}") if man.get(f"V4VENUE_{U}") else need(f"PAD_{U}_router"))
        if man.get(f"PAD_{U}_padFeeRouter"):
            set_field(key, "padFeeRouter", need(f"PAD_{U}_padFeeRouter"), "PadFeeRouter: the app fee taken in the trade's own transaction")
        if man.get(f"PAD_{U}_platformSupply"):
            set_field(key, "platformSupply", need(f"PAD_{U}_platformSupply"), "PlatformSupply: the platform's share of each new token's supply")
        set_field(key, "presaleVault", need(f"PAD_{U}_presaleVault"), "PresaleVault bound to this pad")
        if man.get(f"BUNDLER_{U}"):
            set_field(key, "bundler", need(f"BUNDLER_{U}"), "LaunchBundler (paid multi-wallet opening bundle) bound to this pad")
        else:
            clear_field(key, "bundler", "no bundler for the new pad yet; the old one is bound to the old pad")
        if graduator:
            set_field(key, "curveGraduator", need(f"PAD_{U}_curveGraduator"), "CurveGraduator: curves graduate into the v2 pair of v2Factory")
            set_field(key, "curveV2Locker", need(f"PAD_{U}_curveV2Locker"), "The graduator's V2LpLocker, which holds graduated curve LP.")
        if man.get(f"QUOTER_{U}"):
            set_field(key, "quoter", need(f"QUOTER_{U}"), "MiniQuoterV2 (swap layer)")
            set_field(key, "swapRouter", need(f"SWAPROUTER_{U}"), "ArcSwapRouter (swap layer)")
            set_field(key, "cappedSwapRouter", need(f"CAPPED_{U}"), "CappedSwapRouter: refuses > 5% price impact")
        if old_pad and old_pad.lower() != new_pad.lower():
            add_legacy(key, old_pad)
            note_launchpad(key)
        if not (keep_from and old_pad):
            set_from_block(key, from_block)
        set_curve_custom(key, floor)

    # Opening-cap units: what the deploy's setQuotes wrote.
    e = env(key)
    qs, us = e["CFG_QUOTES"].split(","), e["CFG_UNITS"].split(",")
    assert len(qs) == len(us)
    if key in LIVE4:
        have = cap["chains"].get(key, {})
        bad = [q for q, u in zip(qs, us) if str(have.get(q.lower(), {}).get("unit")) != u]
        if bad or len(have) != len(qs):
            raise SystemExit(f"{key}: capUnits.json disagrees with padv3-{key}.env on {len(bad)} assets; regenerate it first")
    else:
        rdir = RESEARCH8 if key in NEW8 else RESEARCH
        by = {q["address"].lower(): q for q in json.load(open(os.path.join(rdir, f"{key}.json")))["quotes"]}
        rows = {}
        for q, u in zip(qs, us):
            r = by[q.lower()]
            sym = r["symbol"].replace("USD₮0", "USDT0")
            stable = any(h in sym.upper() for h in ("USD", "DAI", "GHO")) and abs(float(r["priceUsd"]) - 1) < 0.05
            rows[q.lower()] = {"symbol": sym, "decimals": int(r["decimals"]), "priceUsd": 1 if stable else float(r["priceUsd"]), "unit": u}
        if cap["chains"].get(key) != rows:
            changes.append(f"capUnits.{key}: {len(rows)} assets{' (replaced)' if key in cap['chains'] else ''}")
            cap["chains"][key] = rows

new_text = {P_TS: s, P_RH: json.dumps(rh, indent=2) + "\n", P_CAP: json.dumps(cap, indent=2) + "\n"}
# A file nothing changed is never rewritten (json.dumps would reformat it).
touched = {p: t for p, t in new_text.items() if (p == P_TS and t != orig[p]) or (p == P_RH and rh != json.loads(orig[p])) or (p == P_CAP and cap != json.loads(orig[p]))}
print("\n".join(changes))
if dry:
    for p, t in touched.items():
        rel = os.path.relpath(p, WEB)
        sys.stdout.writelines(difflib.unified_diff(orig[p].splitlines(True), t.splitlines(True), f"a/{rel}", f"b/{rel}", n=1))
else:
    for p, t in touched.items():
        io.open(p, "w", encoding="utf-8").write(t)
print(f"{len(changes)} changes for {', '.join(deployed) or 'no chain'} in {WEB}{' (dry run, nothing written)' if dry else ''}")
