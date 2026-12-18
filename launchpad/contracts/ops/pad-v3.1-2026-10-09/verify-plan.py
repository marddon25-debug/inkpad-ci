#!/usr/bin/env python3
"""Emit one `verify` line (verify.sh) per contract a live run created.

    python3 verify-plan.py <run dir> <contracts root> <chain>:<chainId> [...]

Reads <run dir>/{padv3,bundler,swap}-<chain>.json, the broadcast copies deploy.sh keeps. Covers
top-level CREATE and CREATE2 transactions AND the contracts created inside constructors, which forge
records as `additionalContracts` (the Launchpad creates its PoolSnapper and TimelockLocker, the
CurveGraduator its V2LpLocker). Constructor arguments are the init code past the artifact's creation
bytecode (a linked library keeps the length). A contract whose artifact links a library gets the
libraries the broadcast itself records.
"""
import glob, json, os, sys

run, root = sys.argv[1], sys.argv[2]

def artifact(name):
    hits = [p for p in glob.glob(f"{root}/out/**/{name}.json", recursive=True) if "/build-info/" not in p]
    hits = [p for p in hits if os.path.basename(os.path.dirname(p)).endswith(".sol")]
    exact = [p for p in hits if os.path.basename(os.path.dirname(p)) == f"{name}.sol"] or hits
    return json.load(open(exact[0])) if exact else None

def line(cid, name, addr, init, libs):
    a = artifact(name)
    if not a:
        return f"# no artifact for {name} at {addr} on {cid}"
    code = a["bytecode"]["object"].removeprefix("0x")
    init = init.removeprefix("0x")
    if len(init) < len(code):
        return f"# {name} at {addr} on {cid}: init code shorter than the artifact, not this build"
    args = init[len(code):]
    path, cname = next(iter(a["metadata"]["settings"]["compilationTarget"].items()))
    linked = ",".join(libs) if a["bytecode"].get("linkReferences") else ""
    return f'verify {root} {cid} {addr} {path}:{cname} "{("0x" + args) if args else ""}" "{linked}"'

for spec in sys.argv[3:]:
    chain, cid = spec.split(":")
    for step in ("padv3", "bundler", "swap"):
        p = os.path.join(run, f"{step}-{chain}.json")
        if not os.path.exists(p):
            print(f"# {chain}: no {step}-{chain}.json in the run")
            continue
        d = json.load(open(p))
        libs = d.get("libraries") or []
        for t in d["transactions"]:
            kind = t.get("transactionType")
            if kind in ("CREATE", "CREATE2"):
                init = t["transaction"]["input"].removeprefix("0x")
                if kind == "CREATE2":
                    init = init[64:]  # through the CREATE2 deployer: the 32-byte salt comes first
                print(line(cid, t["contractName"], t["contractAddress"], init, libs))
            for extra in t.get("additionalContracts") or []:
                print(line(cid, extra["contractName"], extra["address"], extra["initCode"], libs))
