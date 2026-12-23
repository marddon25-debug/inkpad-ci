"use client";
import { useEffect, useState } from "react";
import { readContract, readContracts } from "wagmi/actions";
import { parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { lpAfterLock, type LpAfterLock } from "@/lib/lpPolicy";
import { graduatorLocksForPlatform } from "@/lib/client/padCustody";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { INK_LIMITS, type InkLaunchLimits } from "@/lib/inkpad/launch";
import { inkChain } from "./inkChain";

/** What the Ink pad itself says, read from the chain in the visitor's browser. A field that did not read is null and
 *  prints as "-": nothing here is a default dressed up as a reading. */
export interface InkPadFacts {
  tradeFeeBps: number | null;
  /** the platform fee stamped into each new token (it rides the token's own transfers, so it is what a trade pays
   *  the platform after graduation, on any venue) */
  tokenFeeBps: number | null;
  creationFee: bigint | null;
  minVirtualBase: bigint | null;
  gradTarget: bigint | null;
  taxCapBps: number | null;
  /** a CURVE launch's anti-snipe tax: its cap and its longest window (pad v3.2: 99.9% over at most 10 minutes) */
  launchTaxCapBps: number | null;
  launchTaxMaxSec: number | null;
  minLockSec: number | null;
  /** the platform's share of every creator tax as the locker holds it now (its owner can change it, at most 5000, and can name
   *  another receiver for a token's whole tax) */
  creatorTaxPlatformBps: number | null;
  /** the share of every new token's supply the pad hands the platform at launch (PlatformSupply.platformSupplyBps) */
  platformSupplyBps: number | null;
  /** who can withdraw the LP after the lock, from the graduator's own code; null = not read */
  lpAfter: LpAfterLock | null;
  /** is the pad's router its Uniswap v4 venue (it answers LOCK_DURATION and LP_FEE)? null = not read */
  v4Venue: boolean | null;
  /** the graduated pool's own fee, in Uniswap's units (1_000_000 = 100%), read from the venue; null = not read */
  poolFeePpm: number | null;
}
export const INK_FACTS_UNREAD: InkPadFacts = Object.freeze({
  tradeFeeBps: null, tokenFeeBps: null, creationFee: null, minVirtualBase: null, gradTarget: null, taxCapBps: null,
  launchTaxCapBps: null, launchTaxMaxSec: null, minLockSec: null, platformSupplyBps: null, creatorTaxPlatformBps: null, lpAfter: null, v4Venue: null, poolFeePpm: null,
});

const FIELDS = ["tradeFeeBps", "creationFee", "MIN_CURVE_VIRTUAL_BASE", "GRAD_BASE_TARGET", "MEME_TAX_CAP", "MAX_CURVE_LAUNCH_TAX", "MAX_CURVE_LAUNCH_TAX_DURATION", "MIN_LOCK", "tokenFeeBps", "platformSupply", "locker"] as const;
const SUPPLY_ABI = parseAbi(["function platformSupplyBps() view returns (uint16)"]);
const LOCKER_ABI = parseAbi(["function platformShareBps() view returns (uint16)"]);
const VENUE_ABI = parseAbi(["function LOCK_DURATION() view returns (uint64)", "function LP_FEE() view returns (uint24)"]);

/** The pad's router read as a v4 venue: { v4: true, ppm } when it answers both views with a 90-day lock, { v4: false }
 *  when the chain answered and it is not one, { v4: null } when the read itself failed. */
async function readVenue(chainId: number, router: string | undefined): Promise<{ v4: boolean | null; ppm: number | null }> {
  if (!router || !/^0x[0-9a-fA-F]{40}$/.test(router)) return { v4: false, ppm: null };
  const r = await readContracts(wagmiConfig, { allowFailure: true, contracts: [
    { chainId, address: router as Address, abi: VENUE_ABI, functionName: "LOCK_DURATION" },
    { chainId, address: router as Address, abi: VENUE_ABI, functionName: "LP_FEE" },
  ] as never }).catch(() => null) as readonly { status: string; result?: unknown; error?: unknown }[] | null;
  if (!r) return { v4: null, ppm: null };
  const lock = r[0]?.status === "success" ? Number(r[0].result) : null;
  const fee = r[1]?.status === "success" ? Number(r[1].result) : null;
  if (lock === 90 * 86_400 && fee !== null) return { v4: true, ppm: fee };
  // "Not a v4 venue" is the chain's own answer (another lock, or no such view). A node that did not answer said nothing.
  const no = lock === null ? chainSaidNo(r[0]?.error) : lock !== 90 * 86_400 || chainSaidNo(r[1]?.error);
  return { v4: no ? false : null, ppm: null };
}

/** A bps value the pad could really hold (0..10000), else null. */
const bps = (v: unknown): number | null => (typeof v === "bigint" || typeof v === "number") && Number(v) >= 0 && Number(v) <= 10_000 ? Number(v) : null;
const big = (v: unknown): bigint | null => (typeof v === "bigint" && v >= 0n ? v : null);
// (viem hands back a number for uint32 and smaller, a bigint above: both are taken)
const secs = (v: unknown): number | null => ((typeof v === "bigint" || typeof v === "number") && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1e10 ? Number(v) : null);
const addr = (v: unknown): Address | null => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v) ? (v as Address) : null);

/** Whether a figure the pages print is still missing. */
const holes = (f: InkPadFacts) => f.tradeFeeBps === null || f.tokenFeeBps === null || f.creationFee === null || f.minVirtualBase === null || f.taxCapBps === null || f.platformSupplyBps === null || f.lpAfter === null;

let cached: Promise<InkPadFacts> | null = null;
function load(): Promise<InkPadFacts> {
  const cfg = inkChain();
  if (!cfg) return Promise.resolve(INK_FACTS_UNREAD);
  const address = cfg.contracts.launchpad as Address;
  const p = (async () => {
    const [reads, platform, venue] = await Promise.all([
      readContracts(wagmiConfig, { allowFailure: true, contracts: FIELDS.map((functionName) => ({ chainId: cfg.chainId, address, abi: launchpadAbi, functionName })) as never }).catch(() => null),
      graduatorLocksForPlatform(cfg).catch(() => null),
      readVenue(cfg.chainId, cfg.contracts.router),
    ]);
    const at = (i: number): unknown => {
      const r = (reads as readonly { status: string; result?: unknown }[] | null)?.[i];
      return r && r.status === "success" ? r.result : undefined;
    };
    const supply = addr(at(9));
    const supplyBps = supply
      ? await readContract(wagmiConfig, { chainId: cfg.chainId, address: supply, abi: SUPPLY_ABI, functionName: "platformSupplyBps" }).then(bps, () => null)
      : null;
    const locker = addr(at(10));
    const shareBps = locker
      ? await readContract(wagmiConfig, { chainId: cfg.chainId, address: locker, abi: LOCKER_ABI, functionName: "platformShareBps" }).then(bps, () => null)
      : null;
    const facts: InkPadFacts = {
      tradeFeeBps: bps(at(0)), tokenFeeBps: bps(at(8)), creationFee: big(at(1)), minVirtualBase: big(at(2)), gradTarget: big(at(3)),
      taxCapBps: bps(at(4)), launchTaxCapBps: bps(at(5)), launchTaxMaxSec: secs(at(6)),
      // the v4 venue has its own lock (LOCK_DURATION, 90 days, checked in readVenue); the pad's MIN_LOCK is the v3 locker's
      minLockSec: venue.v4 === true ? 90 * 86_400 : venue.v4 === false ? secs(at(7)) : null,
      platformSupplyBps: supplyBps, creatorTaxPlatformBps: shareBps,
      // the v4 venue holds every position itself and releases it to the platform after its 90-day lock (its own code)
      lpAfter: venue.v4 === true ? "platform" : venue.v4 === null || platform === null ? null
        : lpAfterLock({ mode: "CURVE", v2Graduation: !!cfg.contracts.curveGraduator, padPlatformCustody: platform, arcV4: false }),
      v4Venue: venue.v4, poolFeePpm: venue.ppm,
    };
    // a read that failed is asked again (useInkPadFacts below), and by the next page that needs it
    if (holes(facts)) cached = null;
    return facts;
  })();
  cached = p;
  return p;
}

/** The pad's facts for this page (one read per session, shared by every INK Launcher page). `loaded` turns true when the
 *  read came back, whatever it held. */
export function useInkPadFacts(): { facts: InkPadFacts; loaded: boolean } {
  const [state, setState] = useState<{ facts: InkPadFacts; loaded: boolean }>({ facts: INK_FACTS_UNREAD, loaded: false });
  useEffect(() => {
    let off = false, tries = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    const ask = () => void (cached ?? load()).catch(() => { cached = null; return INK_FACTS_UNREAD; }).then((facts) => {
      if (off) return;
      setState({ facts, loaded: true });
      if (holes(facts) && ++tries <= 5) later = setTimeout(ask, 3_000 * tries);
    });
    ask();
    return () => { off = true; clearTimeout(later); };
  }, []);
  return state;
}

/** The limits the launch form checks against: the chain's own where they read, the contract's constants otherwise. A
 *  limit the chain reports is used as read, even when tighter than the fallback. */
export function inkLimitsFrom(f: InkPadFacts): InkLaunchLimits {
  return {
    minVirtualBase: f.minVirtualBase !== null && f.minVirtualBase > 0n ? f.minVirtualBase : INK_LIMITS.minVirtualBase,
    taxCapBps: f.taxCapBps ?? INK_LIMITS.taxCapBps,
    launchTaxCapBps: f.launchTaxCapBps ?? INK_LIMITS.launchTaxCapBps,
    launchTaxMaxSec: f.launchTaxMaxSec ?? INK_LIMITS.launchTaxMaxSec,
  };
}
