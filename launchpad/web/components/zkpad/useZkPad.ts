"use client";
import { useEffect, useState } from "react";
import { readContracts } from "wagmi/actions";
import type { Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { lpAfterLock, type LpAfterLock } from "@/lib/lpPolicy";
import { graduatorLocksForPlatform } from "@/lib/client/padCustody";
import { ZK_LIMITS, type ZkLaunchLimits } from "@/lib/zkpad/launch";
import { zkChain } from "./zkChain";

/** What the ZKsync Era pad itself says, read from the chain in the visitor's browser. A field that did not read is
 *  null and prints as "-": nothing here is a default dressed up as a reading. */
export interface ZkPadFacts {
  tradeFeeBps: number | null;
  /** the platform fee stamped into each new token (it rides the token's own transfers, so it is what a trade pays
   *  the platform after graduation, on any venue) */
  tokenFeeBps: number | null;
  creationFee: bigint | null;
  minVirtualBase: bigint | null;
  gradTarget: bigint | null;
  taxCapBps: number | null;
  launchTaxCapBps: number | null;
  launchTaxMaxSec: number | null;
  minLockSec: number | null;
  /** who can withdraw the LP after the lock, from the graduator's own code; null = not read */
  lpAfter: LpAfterLock | null;
}
export const ZK_FACTS_UNREAD: ZkPadFacts = Object.freeze({
  tradeFeeBps: null, tokenFeeBps: null, creationFee: null, minVirtualBase: null, gradTarget: null, taxCapBps: null,
  launchTaxCapBps: null, launchTaxMaxSec: null, minLockSec: null, lpAfter: null,
});

const FIELDS = ["tradeFeeBps", "creationFee", "MIN_CURVE_VIRTUAL_BASE", "GRAD_BASE_TARGET", "MEME_TAX_CAP", "MAX_LAUNCH_TAX", "MAX_LAUNCH_TAX_DURATION", "MIN_LOCK", "tokenFeeBps"] as const;

/** A bps value the pad could really hold (0..10000), else null. */
const bps = (v: unknown): number | null => (typeof v === "bigint" || typeof v === "number") && Number(v) >= 0 && Number(v) <= 10_000 ? Number(v) : null;
const big = (v: unknown): bigint | null => (typeof v === "bigint" && v >= 0n ? v : null);
// (viem hands back a number for uint32 and smaller, a bigint above: both are taken)
const secs = (v: unknown): number | null => ((typeof v === "bigint" || typeof v === "number") && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1e10 ? Number(v) : null);

let cached: Promise<ZkPadFacts> | null = null;
function load(): Promise<ZkPadFacts> {
  const cfg = zkChain();
  if (!cfg) return Promise.resolve(ZK_FACTS_UNREAD);
  const address = cfg.contracts.launchpad as Address;
  const p = (async () => {
    const [reads, platform] = await Promise.all([
      readContracts(wagmiConfig, { allowFailure: true, contracts: FIELDS.map((functionName) => ({ chainId: cfg.chainId, address, abi: launchpadAbi, functionName })) as never }).catch(() => null),
      graduatorLocksForPlatform(cfg).catch(() => null),
    ]);
    const at = (i: number): unknown => {
      const r = (reads as readonly { status: string; result?: unknown }[] | null)?.[i];
      return r && r.status === "success" ? r.result : undefined;
    };
    const facts: ZkPadFacts = {
      tradeFeeBps: bps(at(0)), tokenFeeBps: bps(at(8)), creationFee: big(at(1)), minVirtualBase: big(at(2)), gradTarget: big(at(3)),
      taxCapBps: bps(at(4)), launchTaxCapBps: bps(at(5)), launchTaxMaxSec: secs(at(6)), minLockSec: secs(at(7)),
      lpAfter: platform === null ? null : lpAfterLock({ mode: "CURVE", v2Graduation: !!cfg.contracts.curveGraduator, padPlatformCustody: platform, arcV4: false }),
    };
    // a read that failed is asked again by the next page that needs it
    if (facts.tradeFeeBps === null || facts.minVirtualBase === null || facts.lpAfter === null) cached = null;
    return facts;
  })();
  cached = p;
  return p;
}

/** The pad's facts for this page (one read per session, shared by every ZKPad page). `loaded` turns true when the
 *  read came back, whatever it held. */
export function useZkPadFacts(): { facts: ZkPadFacts; loaded: boolean } {
  const [state, setState] = useState<{ facts: ZkPadFacts; loaded: boolean }>({ facts: ZK_FACTS_UNREAD, loaded: false });
  useEffect(() => {
    let off = false;
    (cached ?? load()).then((facts) => { if (!off) setState({ facts, loaded: true }); }, () => { if (!off) setState({ facts: ZK_FACTS_UNREAD, loaded: true }); });
    return () => { off = true; };
  }, []);
  return state;
}

/** The limits the launch form checks against: the chain's own where they read, the measured ones otherwise. A limit
 *  the chain reports is used as read, even when tighter than the measured value. */
export function zkLimitsFrom(f: ZkPadFacts): ZkLaunchLimits {
  return {
    minVirtualBase: f.minVirtualBase !== null && f.minVirtualBase > 0n ? f.minVirtualBase : ZK_LIMITS.minVirtualBase,
    taxCapBps: f.taxCapBps ?? ZK_LIMITS.taxCapBps,
    launchTaxCapBps: f.launchTaxCapBps ?? ZK_LIMITS.launchTaxCapBps,
    launchTaxMaxSec: f.launchTaxMaxSec ?? ZK_LIMITS.launchTaxMaxSec,
  };
}
