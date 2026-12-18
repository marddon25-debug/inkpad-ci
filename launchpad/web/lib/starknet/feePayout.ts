// What one collect pays on a STARKPad v7 launch, shown before anyone presses "Pay out fees": the exact integer split
// of cairo/starkpad/src/buyback_locker.cairo `split` (q128 fee fractions, rounded down the same way, the same dust
// rules), plus the calls that pay it: collect(id), then claim_marketing(id) when the launch's fixed marketing wallet
// will be owed something (the locker keeps that share owed rather than sending it, audit D-1; claim_marketing pays only
// that wallet and reverts on nothing, which would undo the whole multicall). Pure: no RPC, no wallet.
import type { SnCall } from "./encode";

const Q128 = 1n << 128n;
const hx = (v: bigint) => "0x" + v.toString(16);
/** A bps share as a q128 fee fraction (the locker's q128_of). */
export const q128Of = (bps: number | bigint) => (BigInt(bps) * Q128) / 10000n;

export interface V7Split {
  qPlatform: bigint; qTax: bigint; qHolders: bigint; qBuyback: bigint; qMarketing: bigint; qCreator: bigint;
  tPlatform: bigint; tTax: bigint; tTaxBurn: bigint; tBurn: bigint; tMarketing: bigint; tCreator: bigint;
}

/** The locker's split of `quote` / `token` fees (raw units) for a pool fee `poolFee` (q128). Quote side: platform and
 *  tax off the pool fee, then the base by holders / buyback / marketing / creator (creator implied), the dust to the
 *  buyback (to the holders when the launch has no buyback share). Token side: marketing and creator rounded down, the
 *  rest burned, plus the tax's burned share. null where the locker itself would refuse (bad shares, zero fee). */
export function collectSplitV7(quote: bigint, token: bigint, poolFee: bigint, platBps: number, taxBps: number, burnBps: number, holdersBps: number, buybackBps: number, marketingBps: number): V7Split | null {
  if (poolFee <= 0n || quote < 0n || token < 0n) return null;
  const creatorBps = 10000n - BigInt(holdersBps) - BigInt(buybackBps) - BigInt(marketingBps);
  if (creatorBps < 0n) return null;
  const pq = q128Of(platBps), xq = q128Of(taxBps);
  const qPlatform = (quote * pq) / poolFee, tPlatform = (token * pq) / poolFee;
  const qTax = (quote * xq) / poolFee, tTax = (token * xq) / poolFee;
  if (qPlatform + qTax > quote || tPlatform + tTax > token) return null;
  const tTaxBurn = (tTax * BigInt(burnBps)) / 10000n;
  const qb = quote - qPlatform - qTax;
  const qMarketing = (qb * BigInt(marketingBps)) / 10000n;
  const qCreator = (qb * creatorBps) / 10000n;
  const qHolders = buybackBps > 0 ? (qb * BigInt(holdersBps)) / 10000n : qb - qMarketing - qCreator;
  const qBuyback = buybackBps > 0 ? qb - qHolders - qMarketing - qCreator : 0n;
  const tb = token - tPlatform - tTax;
  const tMarketing = (tb * BigInt(marketingBps)) / 10000n;
  const tCreator = (tb * creatorBps) / 10000n;
  const tBurn = tb - tMarketing - tCreator;
  return { qPlatform, qTax, qHolders, qBuyback, qMarketing, qCreator, tPlatform, tTax, tTaxBurn, tBurn, tMarketing, tCreator };
}

/** "Pay out fees": collect, then claim_marketing only when the marketing wallet will be owed after the collect
 *  (owed already, or this collect's marketing share is above zero). */
export function payoutCalls(locker: string, id: bigint, s: V7Split | null, marketingBps: number, owed: { quote: bigint; token: bigint }): SnCall[] {
  const to = hx(BigInt(locker));
  const collect: SnCall = { contract_address: to, entry_point: "collect", calldata: [hx(id)] };
  const willOwe = owed.quote + owed.token + (s ? s.qMarketing + s.tMarketing : 0n) > 0n;
  return marketingBps > 0 && willOwe ? [collect, { contract_address: to, entry_point: "claim_marketing", calldata: [hx(id)] }] : [collect];
}

/** The burned share of the supply in percent (for display: a float, so a burn far below 0.01% stays above zero), or
 *  null when the supply is unknown. */
export function burnPct(burned: bigint, supply: bigint): number | null {
  if (supply <= 0n || burned < 0n) return null;
  return (Number(burned) / Number(supply)) * 100;
}
/** "12.34%", "<0.01%" for a burn too small to show, "-" when unknown. */
export const fmtBurnPct = (p: number | null) => (p == null ? "-" : p > 0 && p < 0.01 ? "<0.01%" : `${p.toFixed(2)}%`);
