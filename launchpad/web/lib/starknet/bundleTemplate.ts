// The bundle desk's own swap calls for a pool-token run (2026-12-12, owner: "needs to be working instantly"). Every wallet
// of a run trades the SAME pool on the SAME side, so instead of planning each wallet through the venue aggregator (a full
// quote + server dry run per wallet: 100 wallets took longer than the 60 s quote window on the live server), the desk
// builds each wallet's calls exactly as the swap planner's direct-pool route does (lib/server/starknet/swap.ts
// `ekuboCalls`: the app swap fee as a share of the input, then Ekubo's router swap of the rest to the wallet, its minimum,
// and the refund clear), with the pool and fee from POST /api/starknet/swap/pool-quotes. Each wallet's whole transaction
// is still dry-run (the bulk estimate) and checked by the signing guard before it is signed. Pinned against the planner's
// builder in scripts/starknet-bundle-template.test.mjs.
import { swapCalls, type PoolKey } from "./ekubo";
import { hexFelt, u256, type SnCall } from "./encode";

export type RunPool = { key: PoolKey; fee: { bps: number; to: string } };

/** The app swap fee on `amountIn` (the planner's `feeOf`: a floor of amount x bps / 10,000). */
export const appFeeOf = (amountIn: bigint, bps: number): bigint => (amountIn * BigInt(Math.max(0, Math.round(bps)))) / 10_000n;

/** One wallet's swap of `amountIn` of `sell` for `buy` on the run's pool, at least `minOut` to `taker`. */
export function templateSwapCalls(p: { pool: RunPool; sell: string; buy: string; amountIn: bigint; minOut: bigint; taker: string }): SnCall[] {
  const fee = p.pool.fee.bps > 0 && p.pool.fee.to ? appFeeOf(p.amountIn, p.pool.fee.bps) : 0n;
  return [
    ...(fee > 0n ? [{ contract_address: p.sell, entry_point: "transfer", calldata: [hexFelt(BigInt(p.pool.fee.to)), ...u256(fee)] }] : []),
    ...swapCalls({ key: p.pool.key, tokenIn: p.sell, tokenOut: p.buy, amountIn: p.amountIn - fee, minOut: p.minOut, recipient: p.taker, refundIn: true }),
  ];
}

/** The review's spread for one wallet of the run: what it gets landing FIRST (nothing of the run ahead of it: its solo
 *  quote) and LAST (the whole rest of the run ahead: Q(total) - Q(total - its amount)), and whether the last rate is
 *  under half the first (the review then warns in bold). */
export function runSpread(amountIn: bigint, firstOut: bigint, lastOut: bigint): { amountIn: bigint; firstOut: bigint; lastOut: bigint; halfOrWorse: boolean } {
  return { amountIn, firstOut, lastOut, halfOrWorse: firstOut > 0n && lastOut * 2n < firstOut };
}

/** A run the pool cannot fill: the pool takes less of the run's total than was asked (its liquidity on the paying side
 *  runs out first), so the last wallets would revert and pay gas for nothing. */
export const poolShort = (asked: bigint, used: bigint | null): boolean => used === null || used < asked;
