// Creator-set split of the Arc creator tax (contracts/src/arc/v2/ArcV4LauncherSplit.sol + ArcSplitVault.sol).
// EVERYTHING here is behind NEXT_PUBLIC_ARC_TAX_SPLIT=1 (off by default): with the flag unset no caller renders
// or sends any of it, and the create page / token page behave exactly as before.
// With the flag ON, NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET must name an ArcV4LauncherSplit deployment.
// Pure module (relative imports only) so the fork rehearsal drives the same code the app ships.
import { getAddress, isAddress, parseEventLogs, type Address, type Log } from "viem";
import { arcV4LauncherSplitAbi } from "./generated/arcV4LauncherSplit.abi";
import { arcSplitVaultAbi } from "./generated/arcSplitVault.abi";

/** Literal reference so Next inlines it at build time (off unless exactly "1"). */
export const ARC_TAX_SPLIT_ON = process.env.NEXT_PUBLIC_ARC_TAX_SPLIT === "1";

export { arcV4LauncherSplitAbi, arcSplitVaultAbi };

export interface ArcTaxSplit {
  holdersPct: number; // whole or fractional percent, 2 dp max
  creatorPct: number;
  marketingPct: number;
  marketing: string; // required when marketingPct > 0
}

export interface ArcTaxSplitBps {
  holdersBps: number;
  creatorBps: number;
  marketingBps: number;
  marketing: Address;
}

export const ARC_TAX_SPLIT_DEFAULT: ArcTaxSplit = { holdersPct: 0, creatorPct: 100, marketingPct: 0, marketing: "" };
const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";

const toBps = (pct: number) => Math.round(pct * 100);

/** Validate the split the way the launcher will; null = OK. `plumbing` = addresses refused as the marketing wallet. */
export function arcTaxSplitError(s: ArcTaxSplit, plumbing: string[] = []): string | null {
  for (const [k, v] of [["Holders", s.holdersPct], ["Creator", s.creatorPct], ["Marketing", s.marketingPct]] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 100 || Math.abs(v * 100 - Math.round(v * 100)) > 1e-9) return `${k} % must be 0-100 with at most 2 decimals.`;
  }
  if (toBps(s.holdersPct) + toBps(s.creatorPct) + toBps(s.marketingPct) !== 10_000) return "Holders %, creator % and marketing % must add up to 100%.";
  const m = s.marketing.trim();
  if (toBps(s.marketingPct) > 0 && !m) return "Add the marketing wallet.";
  if (m) {
    if (!isAddress(m)) return "Marketing wallet must be a 0x address.";
    const lower = m.toLowerCase();
    if (lower === ZERO || lower === DEAD || plumbing.some((p) => p.toLowerCase() === lower)) return "Marketing wallet must be an ordinary wallet.";
  }
  return null;
}

export function arcTaxSplitBps(s: ArcTaxSplit): ArcTaxSplitBps {
  const why = arcTaxSplitError(s);
  if (why) throw new Error(why);
  const m = s.marketing.trim();
  return {
    holdersBps: toBps(s.holdersPct),
    creatorBps: toBps(s.creatorPct),
    marketingBps: toBps(s.marketingPct),
    marketing: (m ? getAddress(m) : ZERO) as Address,
  };
}

/** ArcV4LauncherSplit.LaunchParams from the v4 params (lib/client/arcV4Launch.ts arcV4Params) + the split. */
export function arcSplitLaunchParams(
  base: { name: string; symbol: string; metadataURI: string; taxBps: number; openMarketCapUsdc: bigint },
  s: ArcTaxSplit,
) {
  return { ...base, ...arcTaxSplitBps(s) };
}

/** The launch's token + vault from its receipt (ArcLaunched + TaxSplitSet from the launcher). */
export function parseArcSplitLaunch(launcher: Address, logs: Log[]) {
  const mine = logs.filter((l) => l.address.toLowerCase() === launcher.toLowerCase());
  const launched = parseEventLogs({ abi: arcV4LauncherSplitAbi, eventName: "ArcLaunched", logs: mine });
  const split = parseEventLogs({ abi: arcV4LauncherSplitAbi, eventName: "TaxSplitSet", logs: mine });
  if (launched.length !== 1 || split.length !== 1 || launched[0].args.token !== split[0].args.token) {
    throw new Error("The launch landed without its tax split; check it on the explorer.");
  }
  return { launched: launched[0].args, split: split[0].args };
}

export const ARC_SPLIT_ZERO = ZERO as Address;
