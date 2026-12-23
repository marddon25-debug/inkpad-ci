// Pad v3.2 (2026-10-16): the platform fee a CURVE trade pays, per launch.
//
// Pad v3/v3.1 charge the pad-level `tradeFeeBps()` on every curve trade. Pad v3.2 charges the
// launch's OWN rate, stamped into its token at birth (`LaunchToken.platformFeeBps()`, 0..6%,
// lower-only) - the same slot the graduated v2 pair levies, so one number covers both stages.
// A v3.2 pad is recognised by its bytecode answering `v3lpOff()` (true OR false: the DAO pad is
// built from the same source with the switch off); a v3.1 pad reverts on it.
import type { Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { chainSaidNo } from "@/lib/server/chainAnswer";
import { ARC_BUNDLE_FEE_BPS } from "@/lib/arcBundle";
import { venueHookOf } from "@/lib/client/v4Venue";
import { ELYSIUM_BUNDLE_FEE_BPS } from "@/lib/bundle/specs/elysium";

const padV32Abi = [
  { type: "function", name: "v3lpOff", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "tradeFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;
const tokenFeeAbi = [
  { type: "function", name: "platformFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

/** Whether `pad` runs pad v3.2 code (per-launch fee, V3LP switch), and whether V3LP is off on it.
 *  Cached per chain + pad: both are fixed for the life of a deployment (the switch is one-way). */
const v32Cache = new Map<string, { v32: boolean; v3lpOff: boolean }>();
export async function padV32(chainId: number, pad: Address): Promise<{ v32: boolean; v3lpOff: boolean }> {
  const key = `${chainId}:${pad.toLowerCase()}`;
  const hit = v32Cache.get(key);
  if (hit) return hit;
  let out: { v32: boolean; v3lpOff: boolean };
  try {
    const off = await readContract(wagmiConfig, { chainId, address: pad, abi: padV32Abi, functionName: "v3lpOff" });
    out = { v32: true, v3lpOff: Boolean(off) };
  } catch (e) {
    if (!chainSaidNo(e)) throw e; // (not read is not "an older pad": kept, it left the site's fee out for the visit)
    out = { v32: false, v3lpOff: false };
  }
  // Only a true answer is cached: a v3.2 pad can still flip the switch ON (never off), so a
  // `v3lpOff: false` reading is re-asked next time; a v3.1 pad never becomes v3.2.
  if (out.v3lpOff || !out.v32) v32Cache.set(key, out);
  return out;
}

/** The platform fee, in bps of the base leg, that a curve trade of `token` on `pad` pays NOW. */
export async function curveFeeBps(chainId: number, pad: Address, token: Address): Promise<bigint> {
  const { v32 } = await padV32(chainId, pad);
  if (v32) {
    return BigInt(await readContract(wagmiConfig, { chainId, address: token, abi: tokenFeeAbi, functionName: "platformFeeBps" }));
  }
  return BigInt(await readContract(wagmiConfig, { chainId, address: pad, abi: padV32Abi, functionName: "tradeFeeBps" }));
}

/** The app's own bundle fee (bps) for a bundle on `pad`: `appBps` (BUNDLE_FEE_BPS = the app's
 *  0.3% swap fee, lib/appFee.ts) on EVERY pad, v3.2 included. Until 2026-10-16 a v3.2 pad got 0
 *  here ("no double charge"); the owner's rule is now 0.3% on every swap the app builds, ON TOP of
 *  the token's on-chain platform fee, and a bundle runs through the bundler (the app's product,
 *  `feeBps` is its argument), not the pad's own curve entry point. The quote UI shows the two
 *  as separate lines. Kept async with the old signature so the callers stay unchanged. */
export async function bundleFeeBpsFor(chainId: number, _pad: Address, appBps: number): Promise<number> {
  // Elysium's bundles move toward Arc's rate (owner 2026-11-03: "fees and everything must be like the arc one"): Arc's
  // launch-bundle rate (lib/arcBundle.ts ARC_BUNDLE_FEE_BPS, 3%), but never above what the pad's LaunchBundler accepts
  // in the transaction - its MAX_FEE_BPS is 100 (1%, owner 2026-10-17) and anything higher reverts "fee>max".
  if (chainId === ELYSIUM_BUNDLE_CHAIN) return elysiumBundleBps();
  return appBps;
}
const ELYSIUM_BUNDLE_CHAIN = 99901;
/** LaunchBundler.MAX_FEE_BPS on the live Elysium bundler (read on chain 2026-11-03). */
export const LAUNCH_BUNDLER_MAX_FEE_BPS = 100;
const elysiumBundleBps = () => Math.min(Number(ARC_BUNDLE_FEE_BPS), LAUNCH_BUNDLER_MAX_FEE_BPS);
/** The launch-bundle fee shown before signing: the same number bundleFeeBpsFor charges. */
export function bundleFeeBpsShown(chainId: number, appBps: number): number {
  return chainId === ELYSIUM_BUNDLE_CHAIN ? elysiumBundleBps() : appBps;
}
/** Elysium's launch-bundle fee in ALL: the Elysium bundle fee (lib/bundle/specs/elysium.ts ELYSIUM_BUNDLE_FEE_BPS, 1%
 *  since owner 2026-11-09 "need to be the cheapest"; it was Arc's 3%, so 2% went after as a transfer). At 1% it is all
 *  taken in the bundler's own transaction: no remainder transfer. */
export function bundleFeeBpsTotal(chainId: number, appBps: number): number {
  return chainId === ELYSIUM_BUNDLE_CHAIN ? Math.max(ELYSIUM_BUNDLE_FEE_BPS, elysiumBundleBps()) : appBps;
}
/** What the bundler could not take in its transactions (its 1% cap), paid after as one native transfer to the pad's fee
 *  recipient, on what the bundle actually bought: Arc's arcBundleFee rule (total minus in-tx, never charged twice). */
export function bundleFeeRemainder(chainId: number, spentWei: bigint): bigint {
  if (chainId !== ELYSIUM_BUNDLE_CHAIN || spentWei <= 0n) return 0n;
  const extra = BigInt(bundleFeeBpsTotal(chainId, 0) - elysiumBundleBps());
  return extra > 0n ? (spentWei * extra) / 10_000n : 0n;
}

const padRateAbi = [
  { type: "function", name: "tokenFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "router", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/** What a launch opened NOW on `pad` will charge, for the create page's disclosure: null on a
 *  pre-v3.2 pad (no per-launch on-chain fee on every route there). */
export async function padLaunchInfo(
  chainId: number,
  pad: Address,
): Promise<{ v32: boolean; v3lpOff: boolean; rateBps: number | null; v4: boolean }> {
  const { v32, v3lpOff } = await padV32(chainId, pad);
  if (!v32) return { v32, v3lpOff, rateBps: null, v4: false };
  const [r, router] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: pad, abi: padRateAbi, functionName: "tokenFeeBps" }),
    readContract(wagmiConfig, { chainId, address: pad, abi: padRateAbi, functionName: "router" }),
  ]);
  // A v3.2 pad whose router is a PadV4Venue opens direct launches (and graduates curves) on Uniswap v4.
  const v4 = (router as string) !== "0x0000000000000000000000000000000000000000" && !!(await venueHookOf(chainId, router as Address));
  return { v32, v3lpOff, rateBps: Number(r), v4 };
}

/** The disclosure line, exact to the basis point. */
export function onchainFeeDisclosure(platformBps: number, creatorBps: number): string {
  const pct = (b: number) => `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;
  return `Every trade of this token pays ${pct(platformBps)} to the platform and ${pct(creatorBps)} to the creator, on any app.`;
}
