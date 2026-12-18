// Post-launch WALLET BUNDLE on Arc (v4 dyn-launcher tokens): the deployer funds N burner wallets
// with USDC, each burner BUYS the token itself through the fee router, and later the same wallets
// are managed (buy more / sell) from one page. Unlike the launch-time bundle (lib/arcBundle.ts,
// which buys once and distributes tokens), each wallet here holds its own USDC + tokens, so it can
// trade on its own afterwards.
//
// On Arc the native (gas) balance and the 0x3600 USDC ERC-20 are ONE balance, 1e12 apart
// (lib/chains.ts): sending a burner USDC funds both its gas AND what it spends, so one transfer
// per wallet is enough. This module is the PURE math (fees, funding, validation); the signing and
// RPC live in lib/client/arcWalletBundle.ts.
import { parseAbi, isAddress, type Address } from "viem";

export const BUNDLE_ERC20_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address a) view returns (uint256)",
]);

// USDC on Arc is 6-dp; the platform bundle fee lands here (the owner wallet ending 4444).
export const USDC_DECIMALS = 6;
export const BUNDLE_FEE_WALLET: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";

/** The platform bundle fee: a flat 3% on the bundle's BUYS and SELLS, however many wallets (owner rule
 *  2026-11-02, "fee for the bundle is 3% not 20%"; was 3% per 10 wallets capped at 20%). */
export const BUNDLE_FEE_BPS_PER_TRANCHE = 300; // 3%
export const BUNDLE_FEE_MAX_BPS = 2_000; // ArcBundleTradeRouter / ArcBundleSwapRouter MAX_FEE_BPS
export const BUNDLE_WALLETS_PER_TRANCHE = 10;
export const BUNDLE_MAX_WALLETS = 300; // owner 2026-10-29: "up to 200 wallets, even 300"

export function bundleFeeBps(walletCount: number): number {
  if (!Number.isFinite(walletCount) || walletCount <= 0) return 0;
  return Math.min(BUNDLE_FEE_MAX_BPS, BUNDLE_FEE_BPS_PER_TRANCHE);
}

/** The fee owed on a USDC amount for a bundle of `walletCount` wallets (floor division, like the
 *  on-chain fee math). Never negative. */
export function bundleFeeOf(amountUsdc: bigint, walletCount: number): bigint {
  if (amountUsdc <= 0n) return 0n;
  return (amountUsdc * BigInt(bundleFeeBps(walletCount))) / 10_000n;
}

/** Gas headroom left in each burner after its buy, in 6-dp USDC. Arc gas is a fraction of a cent;
 *  The amount is set just below. */
// Gas every bundle wallet keeps (Arc gas is USDC): funded with its buy, never spent by a buy or a sweep, so
// the wallet can always sell. 0.05 covers a buy (~0.012) and then a sell (needs ~0.014 up front) with margin.
export const GAS_BUFFER_USDC = 50_000n; // 0.05 USDC

/** What the deployer must send a burner so it can buy `buyUsdc` and still pay its own gas. Native
 *  and ERC-20 USDC are the same pot on Arc, so this single amount covers both. */
export function fundingPerWallet(buyUsdc: bigint): bigint {
  return buyUsdc > 0n ? buyUsdc + GAS_BUFFER_USDC : 0n;
}

export const bundleBuyTotal = (buys: readonly bigint[]): bigint => buys.reduce((a, b) => a + (b > 0n ? b : 0n), 0n);
export const bundleFundingTotal = (buys: readonly bigint[]): bigint => buys.reduce((a, b) => a + fundingPerWallet(b), 0n);

/** Everything the deployer spends to open a bundle: every wallet's funding (buy + gas) plus the
 *  platform fee on the total bought. This is the "You pay" figure. */
export function bundleOpenCost(buys: readonly bigint[]): { funding: bigint; fee: bigint; total: bigint } {
  const live = buys.filter((b) => b > 0n);
  const funding = bundleFundingTotal(live);
  const fee = bundleFeeOf(bundleBuyTotal(live), live.length);
  return { funding, fee, total: funding + fee };
}

export interface BundleLeg { address: Address; secret: `0x${string}`; buyUsdc: bigint }

/** Reject a bundle that cannot be sent, with a plain reason. `balance` is the deployer's USDC. */
export function bundleBuyError(legs: readonly BundleLeg[], balance: bigint | null): string | null {
  const live = legs.filter((l) => l.buyUsdc > 0n);
  if (live.length === 0) return "Add at least one wallet with an amount.";
  if (live.length > BUNDLE_MAX_WALLETS) return `Up to ${BUNDLE_MAX_WALLETS} wallets per bundle.`;
  for (const l of live) {
    if (!isAddress(l.address)) return "A wallet address is invalid.";
    if (!/^0x[0-9a-fA-F]{64}$/.test(l.secret)) return "A wallet key is missing - regenerate the wallets.";
  }
  const { total } = bundleOpenCost(live.map((l) => l.buyUsdc));
  if (balance !== null && balance < total) return "Not enough USDC for every wallet's buy plus gas and the bundle fee.";
  return null;
}
