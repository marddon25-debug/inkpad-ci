// Pure UniPool / UniBook maths for the pages (no I/O): pool keys and ids, price <-> sqrtPriceX96, full-range
// liquidity for an amount pair, book shape presets, and the best split of one trade between the book and the pool.
import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { arcCandidateSqrtPriceAtTick } from "../arcCandidatePreparation";

export const UNIPOOL_DYNAMIC_FEE = 0x800000;
export const UNIPOOL_TICK_SPACING = 60;
export const FULL_RANGE_TICK = 887220; // TickMath.maxUsableTick(60)
const Q96 = 1n << 96n;

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

/** The UniPool key for token/quote (tick spacing 60, dynamic fee: the hook sets it per swap). */
export function unipoolKey(hook: Address, token: Address, quote: Address, tickSpacing = UNIPOOL_TICK_SPACING): { key: PoolKey; tokenIsC0: boolean } {
  const [t, q] = [getAddress(token), getAddress(quote)];
  const tokenIsC0 = BigInt(t) < BigInt(q);
  return { key: { currency0: tokenIsC0 ? t : q, currency1: tokenIsC0 ? q : t, fee: UNIPOOL_DYNAMIC_FEE, tickSpacing, hooks: getAddress(hook) }, tokenIsC0 };
}

/** PoolId = keccak256(abi.encode(PoolKey)); a UniBook's id is the same number. */
export function poolIdOf(k: PoolKey): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
  ));
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) >> 1n;
  while (y < x) { x = y; y = (x + n / x) >> 1n; }
  return x;
}

/** A decimal price string ("0.001") as a rational num/den, exactly (no float). */
function rational(price: string): [bigint, bigint] {
  if (!/^\d+(\.\d+)?$/.test(price.trim())) throw new Error("Enter a positive price.");
  const [i, f = ""] = price.trim().split(".");
  const num = BigInt(i + f);
  if (num === 0n) throw new Error("Enter a positive price.");
  return [num, 10n ** BigInt(f.length)];
}

/** sqrtPriceX96 for a price in quote per whole token (e.g. "0.001" USDC). */
export function sqrtPriceForPrice(price: string, tokenDecimals: number, quoteDecimals: number, tokenIsC0: boolean): bigint {
  const [n, d] = rational(price);
  // quote raw per token raw = n/d * 10^quoteDec / 10^tokenDec
  const num = n * 10n ** BigInt(quoteDecimals);
  const den = d * 10n ** BigInt(tokenDecimals);
  // currency1 per currency0: the token is c0 -> quote per token; else its inverse
  return tokenIsC0 ? isqrt((num << 192n) / den) : isqrt((den << 192n) / num);
}

/** Quote per whole token at a sqrtPriceX96 (display). */
export function priceFromSqrt(sqrtX96: bigint, tokenDecimals: number, quoteDecimals: number, tokenIsC0: boolean): number {
  const p = (Number(sqrtX96) / 2 ** 96) ** 2; // currency1 per currency0, raw
  const quotePerTokenRaw = tokenIsC0 ? p : p === 0 ? 0 : 1 / p;
  return quotePerTokenRaw * 10 ** (tokenDecimals - quoteDecimals);
}

/** Liquidity a full-range position gets for at most (amount0, amount1) at sqrtP (the smaller side binds). */
export function fullRangeLiquidity(sqrtP: bigint, amount0: bigint, amount1: bigint): bigint {
  const sa = arcCandidateSqrtPriceAtTick(-FULL_RANGE_TICK);
  const sb = arcCandidateSqrtPriceAtTick(FULL_RANGE_TICK);
  if (sqrtP <= sa || sqrtP >= sb) throw new Error("price outside the range");
  const l0 = (amount0 * ((sqrtP * sb) / Q96)) / (sb - sqrtP);
  const l1 = (amount1 * Q96) / (sqrtP - sa);
  return l0 < l1 ? l0 : l1;
}

export interface BookSide { levels: number; firstBps: number; stepBps: number; curve: 0 | 1 | 2; deployBps: number }

/** Owner presets (both sides; editable after). */
export const BOOK_PRESETS: Record<string, { label: string; note: string; ask: BookSide; bid: BookSide }> = {
  maker: { label: "Market maker", note: "Symmetric ladders 0.1% from the price, 8 levels each side.", ask: { levels: 8, firstBps: 10, stepBps: 15, curve: 0, deployBps: 3000 }, bid: { levels: 8, firstBps: 10, stepBps: 15, curve: 0, deployBps: 3000 } },
  wall: { label: "Buy wall", note: "Deep bids that grow away from the price (support); a thin ask side.", ask: { levels: 3, firstBps: 30, stepBps: 30, curve: 0, deployBps: 1000 }, bid: { levels: 10, firstBps: 20, stepBps: 50, curve: 1, deployBps: 6000 } },
  antidump: { label: "Anti-dump", note: "Bids thin out as the price falls; asks normal.", ask: { levels: 6, firstBps: 15, stepBps: 20, curve: 0, deployBps: 3000 }, bid: { levels: 8, firstBps: 25, stepBps: 40, curve: 2, deployBps: 3000 } },
  dca: { label: "DCA accumulator", note: "Buys only: small even bids every 1% down to -10%.", ask: { levels: 0, firstBps: 0, stepBps: 0, curve: 0, deployBps: 0 }, bid: { levels: 10, firstBps: 100, stepBps: 100, curve: 0, deployBps: 5000 } },
};

/** Best split of one input between the book and the pool. `bookOut[i]` / `poolOut[i]` are the outputs for
 *  i/steps of the input; returns the book's share (i) and the total out, pool-only included as i = 0. */
export function bestSplit(bookOut: bigint[], poolOut: bigint[]): { i: number; out: bigint } {
  const steps = bookOut.length - 1;
  if (poolOut.length !== bookOut.length) throw new Error("bad quote arrays");
  let best = { i: 0, out: poolOut[steps] };
  for (let i = 1; i <= steps; i++) {
    const out = bookOut[i] + poolOut[steps - i];
    if (out > best.out) best = { i, out };
  }
  return best;
}

/** The ladder a shape lays out (the contract's own maths, in display units): level prices around `price` and sizes
 *  from `inventory` (tokens for asks, quote for bids). Used to PREVIEW a shape before saving it. */
export function previewLadder(s: BookSide, price: number, inventory: number, isBid: boolean): { price: number; size: number }[] {
  const n = s.levels;
  if (!n || price <= 0 || inventory <= 0) return [];
  const total = s.curve === 0 ? n : (n * (n + 1)) / 2;
  const deploy = (inventory * s.deployBps) / 10_000;
  const out: { price: number; size: number }[] = [];
  for (let i = 0; i < n; i++) {
    const w = s.curve === 1 ? i + 1 : s.curve === 2 ? n - i : 1;
    const off = (s.firstBps + s.stepBps * i) / 10_000;
    out.push({ price: isBid ? price * (1 - off) : price * (1 + off), size: (deploy * w) / total });
  }
  return out;
}

/** What a trade of `usd` pays, by recipient, through a UniPool (LP fee in pips; shares in bps of the output). */
export function feeBreakdown(usd: number, lpFeePips: number, platformBps: number, ownerBps: number) {
  const lp = (usd * lpFeePips) / 1_000_000;
  const rest = usd - lp;
  const platform = (rest * platformBps) / 10_000;
  const owner = (rest * ownerBps) / 10_000;
  return { lp, platform, owner, total: lp + platform + owner, totalPct: ((lp + platform + owner) / usd) * 100 };
}

/** The quote amount that pairs with `tokenAmount` at `price` (quote per token) for a full-range position. */
export function pairedQuote(tokenAmount: number, price: number): number {
  return tokenAmount > 0 && price > 0 ? tokenAmount * price : 0;
}
export function pairedToken(quoteAmount: number, price: number): number {
  return quoteAmount > 0 && price > 0 ? quoteAmount / price : 0;
}
