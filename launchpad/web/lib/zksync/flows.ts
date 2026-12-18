// The zkSync Era pad's call shapes, as plain data: what a launch signs and how long a trade stays valid.
// Pure and client-safe. Used by the read-only mainnet probe (scripts/zksync-flows-probe.mjs) and its unit
// test (scripts/zksync-flows.test.mjs), so the simulated calldata is the calldata lib/client/exec.ts sends
// (launchOnPad's struct, field for field; the test pins that the two lists stay the same).
import type { Address } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/** The launch struct's fields in ABI order (Launchpad.LaunchParams). */
export const ZK_LAUNCH_FIELDS = [
  "name", "symbol", "metadataURI", "mode", "category", "taxBps", "lpMode", "launchTaxBps", "launchTaxDuration",
  "quote", "lockDuration", "holdersBps", "marketingBps", "marketing",
] as const;

export interface ZkLaunchInput {
  name?: string; symbol?: string; metadataURI?: string;
  /** 0 = V3LP (Uniswap v3 pool at launch), 1 = CURVE (bonding curve, graduates into PancakeSwap v2). */
  mode: 0 | 1;
  category?: 0 | 1; taxBps?: number; lpMode?: 0 | 1; launchTaxBps?: number; launchTaxDuration?: number;
  /** The pairing asset; empty or zero = the pad's base (WETH). */
  quote?: string; lockDuration?: number; holdersBps?: number; marketingBps?: number; marketing?: string;
}

/** The pad's minimum LP lock, in seconds (Locker.MIN_LOCK, verified on chain by lib/zksync/verify.ts). */
export const ZK_MIN_LOCK_S = 90 * 86400;

/** A launch struct exactly as `launchOnPad` builds it: the create form's defaults for everything not given. */
export function zkLaunchArgs(i: ZkLaunchInput) {
  const holdersBps = i.holdersBps ?? 0, marketingBps = i.marketingBps ?? 0;
  if (i.mode !== 0 && i.mode !== 1) throw new Error("mode must be 0 (V3LP) or 1 (CURVE)");
  if (holdersBps < 0 || marketingBps < 0 || holdersBps + marketingBps > 10000) throw new Error("Fee split is out of range (holders + marketing must be at most 100%).");
  const meta = JSON.stringify({ description: "read-only simulation", sector: "meme", utilityUrl: "" });
  return {
    name: i.name ?? "Flow Probe", symbol: i.symbol ?? "PROBE",
    metadataURI: i.metadataURI ?? `data:application/json;utf8,${meta}`,
    mode: i.mode, category: i.category ?? 0,
    taxBps: i.taxBps ?? 0, lpMode: i.lpMode ?? 0, launchTaxBps: i.launchTaxBps ?? 0, launchTaxDuration: i.launchTaxDuration ?? 0,
    quote: ((i.quote && i.quote.trim()) || ZERO) as Address, lockDuration: i.lockDuration ?? ZK_MIN_LOCK_S,
    holdersBps, marketingBps, marketing: ((i.marketing && i.marketing.trim()) || ZERO) as Address,
  };
}

/** A trade's deadline: 10 minutes past the given clock (seconds), as the trade box signs it. In a simulation the
 *  clock is the chain's own latest block time, so a slow local clock can never make the call read as expired. */
export const zkDeadline = (nowS: number): bigint => BigInt(Math.floor(nowS) + 600);

/** The platform fee a pad trade of `amount` pays at `feeBps` (floor, as the contract divides). */
export const zkTradeFee = (amount: bigint, feeBps: number): bigint => (amount * BigInt(feeBps)) / 10_000n;

/** The pretend account the probe simulates from. It holds nothing on chain: its ETH exists only in the node's
 *  per-call state override, so no real wallet is ever named in a simulation. */
export const ZK_PROBE = { wallet: "0x00000000000000000000000000000000000f00D1" as Address } as const;
