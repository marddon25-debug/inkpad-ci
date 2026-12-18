// Directional (buy/sell) fees for the Arc launcher (contracts/src/arc/v2/ArcV4LauncherDyn.sol + ArcDynFeeHook.sol).
// EVERYTHING here is behind NEXT_PUBLIC_ARC_DYN_FEE=1 (off by default): with the flag unset no caller renders or
// sends any of it, and the create page / token page behave exactly as before. With the flag ON,
// NEXT_PUBLIC_ARC_V4_LAUNCHER_DYN must name an ArcV4LauncherDyn deployment.
// Pure module (relative imports only) so the fork rehearsal drives the same code the app ships.
import { getAddress, parseEventLogs, type Abi, type Address, type Log } from "viem";
import { arcV4LauncherDynAbi } from "./generated/arcV4LauncherDyn.abi";
import { arcDynFeeHookAbi } from "./generated/arcDynFeeHook.abi";
import {
  arcTaxSplitBps,
  arcTaxSplitError,
  ARC_TAX_SPLIT_DEFAULT,
  type ArcTaxSplit,
} from "./arcTaxSplit";

/** Literal reference so Next inlines it at build time (off unless exactly "1"). */
export const ARC_DYN_FEE_ON = process.env.NEXT_PUBLIC_ARC_DYN_FEE === "1";

export { arcV4LauncherDynAbi, arcDynFeeHookAbi, arcTaxSplitError, ARC_TAX_SPLIT_DEFAULT };
export type { ArcTaxSplit };

/** The 10%/side hard cap, matching ArcV4LauncherDyn.MAX_FEE_BPS_SIDE and ArcDynFeeHook.MAX_TOTAL_FEE_BPS_SIDE. */
export const ARC_MAX_FEE_BPS_SIDE = 1_000;

export interface ArcDirectionalFees {
  creatorBuyBps: number; // creator tax on BUYS, 0..1000
  creatorSellBps: number; // creator tax on SELLS, 0..1000
}

export interface ArcLiveFees {
  platformBuyBps: number;
  creatorBuyBps: number;
  platformSellBps: number;
  creatorSellBps: number;
  totalBuyBps: number;
  totalSellBps: number;
}

/**
 * Validate the creator's per-side tax against the platform defaults the token will be stamped with. Mirrors the
 * launcher's launch-time check: platform + creator <= 1000 bps on EACH side. `null` = OK.
 */
export function arcDirectionalFeesError(f: ArcDirectionalFees, defaultPlatformBuyBps: number, defaultPlatformSellBps: number): string | null {
  for (const [k, v] of [["Buy", f.creatorBuyBps], ["Sell", f.creatorSellBps]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > ARC_MAX_FEE_BPS_SIDE) return `${k} creator tax must be a whole number of bps, 0-${ARC_MAX_FEE_BPS_SIDE}.`;
  }
  if (defaultPlatformBuyBps + f.creatorBuyBps > ARC_MAX_FEE_BPS_SIDE) return `Buy platform fee + creator tax must be <= 10% (${ARC_MAX_FEE_BPS_SIDE} bps).`;
  if (defaultPlatformSellBps + f.creatorSellBps > ARC_MAX_FEE_BPS_SIDE) return `Sell platform fee + creator tax must be <= 10% (${ARC_MAX_FEE_BPS_SIDE} bps).`;
  return null;
}

/** ArcV4LauncherDyn.LaunchParams from the base params + the directional creator tax + the holders/creator/marketing split. */
export function arcDynLaunchParams(
  base: { name: string; symbol: string; metadataURI: string; openMarketCapUsdc: bigint },
  fees: ArcDirectionalFees,
  split: ArcTaxSplit,
) {
  const s = arcTaxSplitBps(split);
  return {
    name: base.name,
    symbol: base.symbol,
    metadataURI: base.metadataURI,
    creatorBuyBps: fees.creatorBuyBps,
    creatorSellBps: fees.creatorSellBps,
    openMarketCapUsdc: base.openMarketCapUsdc,
    holdersBps: s.holdersBps,
    creatorBps: s.creatorBps,
    marketingBps: s.marketingBps,
    marketing: s.marketing,
  };
}

/** The launch's token + vault from its receipt (ArcLaunched + TaxSplitSet from the launcher). */
export function parseArcDynLaunch(launcher: Address, logs: Log[]) {
  const mine = logs.filter((l) => l.address.toLowerCase() === launcher.toLowerCase());
  const launched = parseEventLogs({ abi: arcV4LauncherDynAbi as Abi, eventName: "ArcLaunched", logs: mine });
  const split = parseEventLogs({ abi: arcV4LauncherDynAbi as Abi, eventName: "TaxSplitSet", logs: mine });
  if (launched.length !== 1 || split.length !== 1) throw new Error("The launch landed without its fee config; check it on the explorer.");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { launched: (launched[0] as any).args, split: (split[0] as any).args };
}

/** The per-recipient BundleShare events of a launchAndBundle receipt (one buyer, in-tx pro-rata disperse). */
export function parseArcDynBundle(launcher: Address, logs: Log[]) {
  const mine = logs.filter((l) => l.address.toLowerCase() === launcher.toLowerCase());
  const shares = parseEventLogs({ abi: arcV4LauncherDynAbi as Abi, eventName: "BundleShare", logs: mine });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return shares.map((s) => (s as any).args as { token: Address; recipient: Address; usdcIn: bigint; tokensOut: bigint });
}

/**
 * How the TOKEN PAGE reads the LIVE buy/sell fee: the hook's directional getters (never the launch event, so a later
 * platform-fee lowering is reflected). `read` is any viem publicClient.readContract-shaped reader.
 */
export async function readLiveFees(
  read: (args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) => Promise<unknown>,
  hook: Address,
  token: Address,
): Promise<ArcLiveFees> {
  const [buy, sell] = (await Promise.all([
    read({ address: hook, abi: arcDynFeeHookAbi as Abi, functionName: "buyFeeBps", args: [getAddress(token)] }),
    read({ address: hook, abi: arcDynFeeHookAbi as Abi, functionName: "sellFeeBps", args: [getAddress(token)] }),
  ])) as [[bigint, bigint], [bigint, bigint]];
  const platformBuyBps = Number(buy[0]);
  const creatorBuyBps = Number(buy[1]);
  const platformSellBps = Number(sell[0]);
  const creatorSellBps = Number(sell[1]);
  return {
    platformBuyBps,
    creatorBuyBps,
    platformSellBps,
    creatorSellBps,
    totalBuyBps: platformBuyBps + creatorBuyBps,
    totalSellBps: platformSellBps + creatorSellBps,
  };
}
