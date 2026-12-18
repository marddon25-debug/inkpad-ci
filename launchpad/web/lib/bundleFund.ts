// FUNDING THE BUNDLE WALLETS (pure math; the money path is lib/client/arcWalletBundle.ts fundViaHub/fundCrossChain).
// Owner rule 2026-10-29: funding the bundle wallets costs 0.5% from the same chain and 1% from another chain, on top of
// the bridge provider's own fees and gas (and separate from the 3% bundle TRADING fee).
//
// Cheapest fan-out: ONE deposit lands in ONE bundle wallet (the hub: the same-chain transfer, or the single bridge), and
// the hub pays every other wallet with its own key - the user signs once, however many wallets there are, and no bridge
// is paid N times. Same chain: the hub also forwards the 0.5% to the fee wallet. Cross chain: the 1% is taken inside the
// bridge route itself (Relay's appFees), so nothing more is forwarded.

/** Same-chain funding fee, bps of the USDC funded. */
export const BUNDLE_FUND_FEE_BPS = 50; // 0.5%
/** Cross-chain funding fee, bps of what the bridge carries (taken inside the route). */
export const BUNDLE_XFUND_FEE_BPS = 100; // 1%
/** Gas the hub budgets per transfer it sends (Arc: ~45k gas at ~25 gwei ≈ 0.0011 USDC; doubled for headroom). 6-dp. */
export const HUB_GAS_PER_TRANSFER = 2_500n;

export const feeAt = (amount: bigint, bps: number): bigint => (amount > 0n ? (amount * BigInt(bps)) / 10_000n : 0n);

export interface SameChainPlan {
  /** What each wallet ends up with (its amount + gas reserve), in wallet order; [0] is the hub. */
  credit: bigint[];
  /** The 0.5% platform fee, on the total credited. */
  fee: bigint;
  /** The hub's own gas for the fee transfer and the N-1 payouts. */
  hubGas: bigint;
  /** The one transfer the user signs: everything above, into the hub. */
  total: bigint;
}

/** Same chain: the user sends `total` to wallet [0]; the hub keeps its credit, pays the fee and every other credit. */
export function planSameChain(amounts: readonly bigint[], gasEach: bigint, feeBps: number = BUNDLE_FUND_FEE_BPS): SameChainPlan {
  const credit = amounts.map((a) => (a > 0n ? a + gasEach : 0n));
  const funded = credit.reduce((a, b) => a + b, 0n);
  const fee = feeAt(funded, feeBps); // 0 for Fund & buy: the buys pay the 3% bundle fee instead
  const sends = credit.slice(1).filter((c) => c > 0n).length + (fee > 0n ? 1 : 0);
  const hubGas = HUB_GAS_PER_TRANSFER * BigInt(sends);
  return { credit, fee, hubGas, total: funded + fee + hubGas };
}

/** Cross chain: what to ask the bridge to DELIVER into the hub so every wallet gets its credit (the 1% and the provider
 *  fees come off the input side, inside the route), plus the hub's payout gas. */
export function crossChainNeed(amounts: readonly bigint[], gasEach: bigint): { credit: bigint[]; hubGas: bigint; deliver: bigint } {
  const credit = amounts.map((a) => (a > 0n ? a + gasEach : 0n));
  const hubGas = HUB_GAS_PER_TRANSFER * BigInt(credit.slice(1).filter((c) => c > 0n).length);
  return { credit, hubGas, deliver: credit.reduce((a, b) => a + b, 0n) + hubGas };
}

/** The bridge delivered `arrived` (it can differ a little from the quote): split it pro rata over the credits after the
 *  hub's gas, so the shortfall or surplus is shared and the hub never pays out more than it holds. [0] is the hub's own. */
export function splitArrival(arrived: bigint, credit: readonly bigint[], hubGas: bigint): bigint[] {
  const want = credit.reduce((a, b) => a + b, 0n);
  const pot = arrived > hubGas ? arrived - hubGas : 0n;
  if (want <= 0n || pot <= 0n) return credit.map(() => 0n);
  if (pot >= want) return credit.slice(); // a surplus stays in the hub (it is the user's own wallet)
  const out = credit.map((c) => (c * pot) / want);
  return out;
}

/** The input to quote so the bridge delivers about `need`: scale a probe's measured rate, with a small margin. */
export function inputFor(need: bigint, probeIn: bigint, probeOut: bigint, marginBps = 60): bigint {
  if (probeIn <= 0n || probeOut <= 0n) return 0n;
  return (need * probeIn * BigInt(10_000 + marginBps)) / (probeOut * 10_000n) + 1n;
}

/** The disclosure line on the Fund panel, itemised. USD figures are display only. */
export function fundFeeLine(p: { crossChain: boolean; platformUsd: number; providerUsd: number | null; gasUsd: number }): string {
  const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;
  const rate = p.crossChain ? "1%" : "0.5%";
  return `Platform fee ${rate} (${usd(p.platformUsd)})${p.crossChain ? ` · bridge provider ${p.providerUsd == null ? "-" : usd(p.providerUsd)}` : ""} · gas ${usd(p.gasUsd)}`;
}
